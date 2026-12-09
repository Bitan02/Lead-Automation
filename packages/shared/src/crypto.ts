import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Envelope encryption for integration secrets.
 *
 * Each record gets a random 256-bit data key (DEK). The secret is encrypted with the DEK
 * (AES-256-GCM), and the DEK is encrypted ("wrapped") with the active master key (KEK) from config.
 * Rotating the master key only re-wraps DEKs; `keyVersion` says which KEK wrapped this record.
 *
 * Layout of each ciphertext buffer: 12-byte IV | 16-byte auth tag | ciphertext.
 */

const IV_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;

export interface EncryptedSecret {
  ciphertext: Buffer;
  wrappedDek: Buffer;
  keyVersion: number;
}

export interface KeyRing {
  activeVersion: number;
  keys: Map<number, Buffer>;
}

export function parseKeyRing(spec: string, activeVersion: number): KeyRing {
  const keys = new Map<number, Buffer>();
  for (const part of spec
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    const idx = part.indexOf(":");
    if (idx < 1) throw new Error("ENCRYPTION_KEYS entries must look like `version:base64key`");
    const version = Number(part.slice(0, idx));
    const key = Buffer.from(part.slice(idx + 1), "base64");
    if (!Number.isInteger(version) || version < 1) throw new Error(`Invalid key version in ENCRYPTION_KEYS`);
    if (key.length !== KEY_LEN) throw new Error(`Encryption key v${version} must be ${KEY_LEN} bytes`);
    keys.set(version, key);
  }
  if (!keys.has(activeVersion))
    throw new Error(`Active encryption key v${activeVersion} not in ENCRYPTION_KEYS`);
  return { activeVersion, keys };
}

function seal(key: Buffer, plaintext: Buffer, aad: Buffer): Buffer {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]);
}

function open(key: Buffer, sealed: Buffer, aad: Buffer): Buffer {
  const iv = sealed.subarray(0, IV_LEN);
  const tag = sealed.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const ct = sealed.subarray(IV_LEN + TAG_LEN);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

/**
 * @param context bound into the ciphertext as AAD (e.g. `integration:<id>`), so a ciphertext copied
 *   onto another row fails to decrypt.
 */
export function encryptSecret(ring: KeyRing, plaintext: string, context: string): EncryptedSecret {
  const kek = ring.keys.get(ring.activeVersion)!;
  const dek = randomBytes(KEY_LEN);
  const aad = Buffer.from(context, "utf8");
  try {
    return {
      ciphertext: seal(dek, Buffer.from(plaintext, "utf8"), aad),
      wrappedDek: seal(kek, dek, aad),
      keyVersion: ring.activeVersion,
    };
  } finally {
    dek.fill(0);
  }
}

export function decryptSecret(ring: KeyRing, secret: EncryptedSecret, context: string): string {
  const kek = ring.keys.get(secret.keyVersion);
  if (!kek) throw new Error(`Encryption key v${secret.keyVersion} is not configured`);
  const aad = Buffer.from(context, "utf8");
  const dek = open(kek, secret.wrappedDek, aad);
  try {
    return open(dek, secret.ciphertext, aad).toString("utf8");
  } finally {
    dek.fill(0);
  }
}

/** Re-wrap the DEK under the active master key without touching the secret itself. */
export function rewrapSecret(ring: KeyRing, secret: EncryptedSecret, context: string): EncryptedSecret {
  if (secret.keyVersion === ring.activeVersion) return secret;
  const oldKek = ring.keys.get(secret.keyVersion);
  if (!oldKek) throw new Error(`Encryption key v${secret.keyVersion} is not configured`);
  const aad = Buffer.from(context, "utf8");
  const dek = open(oldKek, secret.wrappedDek, aad);
  try {
    return {
      ...secret,
      wrappedDek: seal(ring.keys.get(ring.activeVersion)!, dek, aad),
      keyVersion: ring.activeVersion,
    };
  } finally {
    dek.fill(0);
  }
}

export function generateKey(): string {
  return randomBytes(KEY_LEN).toString("base64");
}
