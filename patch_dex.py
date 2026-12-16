import os
import struct
import hashlib

dex_path = r"d:\Downloads\GTST-EXAM-TEST-Aadhaar-DOB (2)\GTST-EXAM-TEST-Aadhaar-DOB\GTST-EXAM-TEST-main\apk_extracted\classes5.dex"
out_dex_path = r"d:\Downloads\GTST-EXAM-TEST-Aadhaar-DOB (2)\GTST-EXAM-TEST-Aadhaar-DOB\GTST-EXAM-TEST-main\apk_extracted\classes5_patched.dex"

with open(dex_path, "rb") as f:
    data = bytearray(f.read())

# Patch 1: Remove setWillPauseWhenDucked crash on Android 15 (8 bytes)
offset1 = 0x164d28
expected1 = bytes.fromhex("6e20c50025000c05")
actual1 = bytes(data[offset1:offset1+8])
print(f"Bytes at 0x{offset1:x}: {actual1.hex()} (expected: {expected1.hex()})")
assert actual1 == expected1, f"Mismatch: expected {expected1.hex()}, got {actual1.hex()}"
data[offset1:offset1+8] = b"\x00" * 8

# Patch 2: Remove FLAG_SECURE so MediaProjection captures real screen instead of black frame (10 bytes)
offset2 = 0x164cae
expected2 = bytes.fromhex("130000206e202a020500")
actual2 = bytes(data[offset2:offset2+10])
print(f"Bytes at 0x{offset2:x}: {actual2.hex()} (expected: {expected2.hex()})")
assert actual2 == expected2, f"Mismatch: expected {expected2.hex()}, got {actual2.hex()}"
data[offset2:offset2+10] = b"\x00" * 10

# Recalculate SHA-1 (bytes 32 to end)
sha1 = hashlib.sha1(data[32:]).digest()
data[12:32] = sha1

# Recalculate Adler-32 (bytes 12 to end)
def adler32(buf):
    a = 1
    b = 0
    MOD = 65521
    for byte in buf:
        a = (a + byte) % MOD
        b = (b + a) % MOD
    return ((b << 16) | a) & 0xffffffff

checksum = adler32(data[12:])
data[8:12] = struct.pack("<I", checksum)

with open(out_dex_path, "wb") as f:
    f.write(data)

print(f"Patched dex written successfully to {out_dex_path}")
print(f"New SHA1: {sha1.hex()}")
print(f"New Checksum: 0x{checksum:08x}")

