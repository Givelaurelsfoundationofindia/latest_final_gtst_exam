"""
Repackages gtst-plus-release.apk with:
  1. Updated Hermes bundle  (assets/index.android.bundle  <- test-bundle.hbc)
  2. Patched classes5.dex   (classes5.dex               <- apk_extracted/classes5_patched.dex)
Then zipaligns and signs with the upload keystore.
Output: gtst-plus-fixed.apk
"""

import zipfile
import subprocess
import os
import sys

BASE = r"d:\Downloads\GTST-EXAM-TEST-Aadhaar-DOB (2)\GTST-EXAM-TEST-Aadhaar-DOB\GTST-EXAM-TEST-main"
SRC_APK        = os.path.join(BASE, "gtst-plus-release.apk")
NEW_BUNDLE     = os.path.join(BASE, "test-bundle.hbc")
PATCHED_DEX    = os.path.join(BASE, "apk_extracted", "classes5_patched.dex")
UNSIGNED_APK   = os.path.join(BASE, "gtst-plus-patched-unsigned.apk")
ALIGNED_APK    = os.path.join(BASE, "gtst-plus-patched-aligned.apk")
FIXED_APK      = os.path.join(BASE, "gtst-plus-fixed.apk")
KEYSTORE       = os.path.join(BASE, "mobile-app", "android", "app", "gtst-plus-upload.keystore")
ZIPALIGN       = r"C:\Users\USER1\AppData\Local\Android\Sdk\build-tools\36.1.0\zipalign.exe"
APKSIGNER      = r"C:\Users\USER1\AppData\Local\Android\Sdk\build-tools\36.1.0\apksigner.bat"

GRADLE_PROPS   = os.path.join(BASE, "mobile-app", "android", "gradle.properties")

# Validate inputs
for path, label in [(SRC_APK, "source APK"), (NEW_BUNDLE, "test-bundle.hbc"), (PATCHED_DEX, "classes5_patched.dex"), (KEYSTORE, "keystore")]:
    if not os.path.exists(path):
        print(f"ERROR: missing {label}: {path}")
        sys.exit(1)
    print(f"OK  {label}: {os.path.getsize(path):,} bytes")

# Read keystore password from gradle.properties
key_pass = ""
with open(GRADLE_PROPS, "r") as f:
    for line in f:
        if "GTST_UPLOAD_STORE_PASSWORD=" in line:
            key_pass = line.strip().split("=", 1)[1]
            break
if not key_pass:
    print("ERROR: could not read GTST_UPLOAD_STORE_PASSWORD from gradle.properties")
    sys.exit(1)
print(f"\nKeystorepassword: {'*' * len(key_pass)}")

# Verify new bundle is Hermes bytecode
with open(NEW_BUNDLE, "rb") as f:
    magic = f.read(4)
if magic != b"\xc6\x1f\xbc\x03":
    print(f"WARNING: test-bundle.hbc magic {magic.hex()} does not match expected Hermes magic c61fbc03")

print("\n--- Building unsigned APK ---")
for tmp in [UNSIGNED_APK, ALIGNED_APK]:
    if os.path.exists(tmp):
        os.remove(tmp)

with zipfile.ZipFile(SRC_APK, "r") as zin:
    with zipfile.ZipFile(UNSIGNED_APK, "w", allowZip64=True) as zout:
        for item in zin.infolist():
            # Strip old signature files
            if item.filename.startswith("META-INF/") and (
                item.filename.endswith(".SF") or
                item.filename.endswith(".RSA") or
                item.filename.endswith(".MF") or
                item.filename.endswith(".EC")
            ):
                print(f"  skip  {item.filename}")
                continue

            if item.filename == "assets/index.android.bundle":
                print(f"  REPLACE {item.filename}  ({item.file_size:,} -> {os.path.getsize(NEW_BUNDLE):,} bytes)")
                # Hermes bundle must be STORED (uncompressed) for Android to mmap it
                zout.write(NEW_BUNDLE, item.filename, compress_type=zipfile.ZIP_STORED)
            elif item.filename == "classes5.dex":
                print(f"  REPLACE {item.filename}  ({item.file_size:,} -> {os.path.getsize(PATCHED_DEX):,} bytes)")
                zout.write(PATCHED_DEX, item.filename, compress_type=item.compress_type)
            else:
                data = zin.read(item.filename)
                zout.writestr(item, data)

print(f"\nUnsigned APK: {os.path.getsize(UNSIGNED_APK):,} bytes")

print("\n--- zipalign ---")
res = subprocess.run([ZIPALIGN, "-f", "-p", "4", UNSIGNED_APK, ALIGNED_APK], capture_output=True, text=True)
if res.returncode != 0:
    print("zipalign FAILED:", res.stderr)
    sys.exit(1)
print(f"Aligned APK: {os.path.getsize(ALIGNED_APK):,} bytes")

print("\n--- apksigner ---")
if os.path.exists(FIXED_APK):
    os.remove(FIXED_APK)

sign_cmd = [
    APKSIGNER, "sign",
    "--ks", KEYSTORE,
    "--ks-key-alias", "gtst-upload-key",
    "--ks-pass", f"pass:{key_pass}",
    "--key-pass", f"pass:{key_pass}",
    "--out", FIXED_APK,
    ALIGNED_APK
]
res = subprocess.run(sign_cmd, capture_output=True, text=True)
if res.returncode != 0:
    print("apksigner FAILED:", res.stderr, res.stdout)
    sys.exit(1)
print(f"Signed APK: {os.path.getsize(FIXED_APK):,} bytes  -> {FIXED_APK}")

print("\n--- verify ---")
verify = subprocess.run([APKSIGNER, "verify", "--verbose", FIXED_APK], capture_output=True, text=True)
print(verify.stdout[:800] if verify.stdout else "(no output)")
print("DONE")

