import { describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret, generateKey, parseKeyRing, rewrapSecret } from "../crypto";

const k1 = generateKey();
const k2 = generateKey();

describe("envelope encryption", () => {
  it("round-trips a secret", () => {
    const ring = parseKeyRing(`1:${k1}`, 1);
    const enc = encryptSecret(ring, "sk_live_123", "integration:a");
    expect(enc.ciphertext.toString("utf8")).not.toContain("sk_live_123");
    expect(decryptSecret(ring, enc, "integration:a")).toBe("sk_live_123");
  });

  it("uses a fresh data key per record", () => {
    const ring = parseKeyRing(`1:${k1}`, 1);
    const a = encryptSecret(ring, "same", "ctx");
    const b = encryptSecret(ring, "same", "ctx");
    expect(a.wrappedDek.equals(b.wrappedDek)).toBe(false);
    expect(a.ciphertext.equals(b.ciphertext)).toBe(false);
  });

  it("rejects a ciphertext moved to another record (AAD mismatch)", () => {
    const ring = parseKeyRing(`1:${k1}`, 1);
    const enc = encryptSecret(ring, "secret", "integration:a");
    expect(() => decryptSecret(ring, enc, "integration:b")).toThrow();
  });

  it("detects tampering", () => {
    const ring = parseKeyRing(`1:${k1}`, 1);
    const enc = encryptSecret(ring, "secret", "ctx");
    enc.ciphertext[enc.ciphertext.length - 1]! ^= 0xff;
    expect(() => decryptSecret(ring, enc, "ctx")).toThrow();
  });

  it("rotates the master key by re-wrapping the data key", () => {
    const old = parseKeyRing(`1:${k1}`, 1);
    const enc = encryptSecret(old, "secret", "ctx");
    const rotated = parseKeyRing(`1:${k1},2:${k2}`, 2);
    const rewrapped = rewrapSecret(rotated, enc, "ctx");
    expect(rewrapped.keyVersion).toBe(2);
    expect(rewrapped.ciphertext.equals(enc.ciphertext)).toBe(true);
    expect(decryptSecret(parseKeyRing(`2:${k2}`, 2), rewrapped, "ctx")).toBe("secret");
  });

  it("validates key ring config", () => {
    expect(() => parseKeyRing("1:short", 1)).toThrow(/32 bytes/);
    expect(() => parseKeyRing(`1:${k1}`, 2)).toThrow(/Active/);
    expect(() => parseKeyRing(`nope`, 1)).toThrow();
  });
});
