import zipfile
import subprocess
import os

base_dir = r"d:\Downloads\GTST-EXAM-TEST-Aadhaar-DOB (2)\GTST-EXAM-TEST-Aadhaar-DOB\GTST-EXAM-TEST-main"
src_apk = os.path.join(base_dir, "gtst-plus-release.apk")
patched_dex = os.path.join(base_dir, "apk_extracted", "classes5_patched.dex")
unsigned_apk = os.path.join(base_dir, "gtst-plus-patched-unsigned.apk")
aligned_apk = os.path.join(base_dir, "gtst-plus-patched-aligned.apk")
fixed_apk = os.path.join(base_dir, "gtst-plus-fixed.apk")

keystore_path = os.path.join(base_dir, "mobile-app", "android", "app", "gtst-plus-upload.keystore")
zipalign = r"C:\Users\USER1\AppData\Local\Android\Sdk\build-tools\36.1.0\zipalign.exe"
apksigner = r"C:\Users\USER1\AppData\Local\Android\Sdk\build-tools\36.1.0\apksigner.bat"

# Read password from gradle.properties
gradle_props = os.path.join(base_dir, "mobile-app", "android", "gradle.properties")
key_pass = ""
with open(gradle_props, "r") as f:
    for line in f:
        if "GTST_UPLOAD_STORE_PASSWORD=" in line:
            key_pass = line.strip().split("=", 1)[1]
            break

print(f"Creating {unsigned_apk}...")
with zipfile.ZipFile(src_apk, "r") as zin:
    with zipfile.ZipFile(unsigned_apk, "w") as zout:
        for item in zin.infolist():
            # Skip old signature files
            if item.filename.startswith("META-INF/") and (
                item.filename.endswith(".SF") or
                item.filename.endswith(".RSA") or
                item.filename.endswith(".MF")
            ):
                continue
            
            if item.filename == "classes5.dex":
                print(f"Replacing {item.filename} with patched dex...")
                zout.write(patched_dex, item.filename, compress_type=item.compress_type)
            else:
                zout.writestr(item, zin.read(item.filename))

print(f"Running zipalign...")
if os.path.exists(aligned_apk):
    os.remove(aligned_apk)

res = subprocess.run([zipalign, "-f", "-p", "4", unsigned_apk, aligned_apk], capture_output=True, text=True)
if res.returncode != 0:
    print("Zipalign error:", res.stderr)
    exit(1)
print("Zipalign succeeded.")

print(f"Signing with apksigner...")
if os.path.exists(fixed_apk):
    os.remove(fixed_apk)

sign_cmd = [
    apksigner, "sign",
    "--ks", keystore_path,
    "--ks-key-alias", "gtst-upload-key",
    "--ks-pass", f"pass:{key_pass}",
    "--key-pass", f"pass:{key_pass}",
    "--out", fixed_apk,
    aligned_apk
]

res = subprocess.run(sign_cmd, capture_output=True, text=True)
if res.returncode != 0:
    print("Apksigner error:", res.stderr, res.stdout)
    exit(1)

print(f"Successfully generated: {fixed_apk}")

# Verify signature
verify_res = subprocess.run([apksigner, "verify", "--verbose", fixed_apk], capture_output=True, text=True)
print("Verification:\n", verify_res.stdout)

