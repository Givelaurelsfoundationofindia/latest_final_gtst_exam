/**
 * Envelope Encryption & Integrity Module for GTST+ Exam Recordings.
 *
 * Uses AWS KMS GenerateDataKey / Decrypt when RECORDING_KMS_KEY_ID is configured.
 * Supports explicit HKDF/AES-256-GCM master-key wrapping via RECORDING_MASTER_KEY
 * for local/staging verification without AWS KMS. Never disables encryption in production.
 */
const crypto = require("node:crypto");
const { readFile, writeFile } = require("node:fs/promises");

const ALGO = "AES-256-GCM";

let kmsModule = null;
function getKmsSdk() {
    if (!kmsModule) {
        kmsModule = require("@aws-sdk/client-kms");
    }
    return kmsModule;
}

function getLocalMasterKeyBuffer() {
    const raw = String(process.env.RECORDING_MASTER_KEY || "").trim();
    if (raw) {
        return crypto.createHash("sha256").update(raw, "utf8").digest();
    }
    if (process.env.NODE_ENV === "production") {
        const err = new Error("RECORDING_KMS_KEY_ID or RECORDING_MASTER_KEY is required in production");
        err.code = "RECORDING_CRYPTO_NOT_CONFIGURED";
        throw err;
    }
    // Non-production deterministic staging fallback derived from backend JWT secret
    const seed = process.env.ADMIN_JWT_SECRET || "gtst-dev-recording-staging-master-key";
    return crypto.createHash("sha256").update(`gtst-rec-dev:${seed}`, "utf8").digest();
}

function wrapDekLocally(dekBuffer) {
    const master = getLocalMasterKeyBuffer();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", master, iv);
    const wrapped = Buffer.concat([cipher.update(dekBuffer), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
        kmsKeyId: "local:master-key-v1",
        wrappedDataKey: Buffer.concat([iv, tag, wrapped]).toString("base64")
    };
}

function unwrapDekLocally(wrappedB64) {
    const master = getLocalMasterKeyBuffer();
    const raw = Buffer.from(wrappedB64, "base64");
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const ciphertext = raw.subarray(28);
    const decipher = crypto.createDecipheriv("aes-256-gcm", master, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function resolveConfiguredKmsKeyId() {
    return String(process.env.RECORDING_KMS_KEY_ID || process.env.AWS_KMS_KEY_ID || "").trim();
}

function createKmsClient() {
    const { KMSClient } = getKmsSdk();
    return new KMSClient({ region: process.env.AWS_REGION || "ap-south-1" });
}

async function generateDataKey(kmsClientOverride = null) {
    const kmsKeyId = resolveConfiguredKmsKeyId();
    if (kmsKeyId) {
        const { GenerateDataKeyCommand } = getKmsSdk();
        const client = kmsClientOverride || createKmsClient();
        const res = await client.send(
            new GenerateDataKeyCommand({
                KeyId: kmsKeyId,
                KeySpec: "AES_256"
            })
        );
        return {
            kmsKeyId,
            plaintextDek: Buffer.from(res.Plaintext),
            wrappedDataKey: Buffer.from(res.CiphertextBlob).toString("base64")
        };
    }

    const dek = crypto.randomBytes(32);
    const wrapped = wrapDekLocally(dek);
    return {
        kmsKeyId: wrapped.kmsKeyId,
        plaintextDek: dek,
        wrappedDataKey: wrapped.wrappedDataKey
    };
}

async function resolvePlaintextDek({ kmsKeyId, wrappedDataKey }, kmsClientOverride = null) {
    if (!wrappedDataKey) {
        throw new Error("Missing wrappedDataKey for segment decryption");
    }
    if (kmsKeyId && !String(kmsKeyId).startsWith("local:")) {
        const { DecryptCommand } = getKmsSdk();
        const client = kmsClientOverride || createKmsClient();
        const res = await client.send(
            new DecryptCommand({
                CiphertextBlob: Buffer.from(wrappedDataKey, "base64")
            })
        );
        return Buffer.from(res.Plaintext);
    }
    return unwrapDekLocally(wrappedDataKey);
}

function sha256Hex(buffer) {
    return crypto.createHash("sha256").update(buffer).digest("hex");
}

async function encryptBuffer(plaintextBuffer, opts = {}) {
    const plain = Buffer.isBuffer(plaintextBuffer) ? plaintextBuffer : Buffer.from(plaintextBuffer);
    const plainSha256 = sha256Hex(plain);
    const { kmsKeyId, plaintextDek, wrappedDataKey } = await generateDataKey(opts.kmsClient);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", plaintextDek, iv);
    if (opts.aad) {
        cipher.setAAD(Buffer.from(String(opts.aad), "utf8"));
    }
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
    const authTag = cipher.getAuthTag();
    plaintextDek.fill(0);

    return {
        encryptedBuffer: encrypted,
        metadata: {
            encryptionAlgorithm: ALGO,
            kmsKeyId,
            wrappedDataKey,
            ivB64: iv.toString("base64"),
            authTagB64: authTag.toString("base64"),
            fileSizeBytes: plain.length,
            encryptedSizeBytes: encrypted.length,
            sha256Checksum: plainSha256,
            encryptedSha256Checksum: sha256Hex(encrypted)
        }
    };
}

async function decryptBuffer(encryptedBuffer, meta, opts = {}) {
    const enc = Buffer.isBuffer(encryptedBuffer) ? encryptedBuffer : Buffer.from(encryptedBuffer);
    if (meta.encryptedSha256Checksum) {
        const actualEncHash = sha256Hex(enc);
        if (actualEncHash !== meta.encryptedSha256Checksum) {
            const err = new Error("Encrypted segment checksum mismatch");
            err.code = "INTEGRITY_CHECKSUM_MISMATCH";
            throw err;
        }
    }
    const dek = await resolvePlaintextDek(
        {
            kmsKeyId: meta.kmsKeyId || meta.kms_key_id,
            wrappedDataKey: meta.wrappedDataKey || meta.wrapped_data_key
        },
        opts.kmsClient
    );
    try {
        const decipher = crypto.createDecipheriv(
            "aes-256-gcm",
            dek,
            Buffer.from(meta.ivB64 || meta.iv_b64, "base64")
        );
        if (opts.aad) {
            decipher.setAAD(Buffer.from(String(opts.aad), "utf8"));
        }
        decipher.setAuthTag(Buffer.from(meta.authTagB64 || meta.auth_tag_b64, "base64"));
        const plain = Buffer.concat([decipher.update(enc), decipher.final()]);
        const expectedPlain = meta.sha256Checksum || meta.sha256_checksum;
        if (expectedPlain && sha256Hex(plain) !== expectedPlain) {
            const err = new Error("Plaintext segment SHA-256 verification failed");
            err.code = "INTEGRITY_CHECKSUM_MISMATCH";
            throw err;
        }
        return plain;
    } finally {
        dek.fill(0);
    }
}

async function encryptFileToFile(srcPath, destPath, opts = {}) {
    const plain = await readFile(srcPath);
    const result = await encryptBuffer(plain, opts);
    await writeFile(destPath, result.encryptedBuffer);
    return result.metadata;
}

module.exports = {
    ALGO,
    sha256Hex,
    encryptBuffer,
    decryptBuffer,
    encryptFileToFile,
    resolveConfiguredKmsKeyId
};
