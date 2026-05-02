import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

/**
 * AES-256-GCM envelope used to protect Plaid access tokens at rest in SQLite.
 *
 * Wire format (all binary, packed into one Buffer that we then store as BLOB):
 *
 *   [ 1 byte version (=1) | 12 bytes IV | 16 bytes auth tag | N bytes ciphertext ]
 *
 * The version byte lets us rotate the format later (e.g. switch to XChaCha20)
 * without a destructive migration.
 */

const VERSION = 1;
const IV_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;

export function encryptToken(plaintext: string, key: Buffer): Buffer {
  if (key.length !== KEY_LEN) {
    throw new Error(
      `encryption key must be ${KEY_LEN} bytes, got ${key.length}`,
    );
  }
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([
    cipher.update(Buffer.from(plaintext, "utf8")),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from([VERSION]), iv, tag, ct]);
}

export function decryptToken(blob: Buffer, key: Buffer): string {
  if (key.length !== KEY_LEN) {
    throw new Error(
      `encryption key must be ${KEY_LEN} bytes, got ${key.length}`,
    );
  }
  if (blob.length < 1 + IV_LEN + TAG_LEN) {
    throw new Error("encrypted blob is truncated");
  }
  const version = blob.readUInt8(0);
  if (version !== VERSION) {
    throw new Error(`unsupported encrypted blob version: ${version}`);
  }
  const iv = blob.subarray(1, 1 + IV_LEN);
  const tag = blob.subarray(1 + IV_LEN, 1 + IV_LEN + TAG_LEN);
  const ct = blob.subarray(1 + IV_LEN + TAG_LEN);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
  return pt.toString("utf8");
}

/**
 * Constant-time HMAC-SHA256 over `data` with `secret`. Returns a base64url
 * string (URL-safe, no padding) suitable for embedding in browser-facing
 * link URLs.
 */
export function signHmac(secret: Buffer, data: string): string {
  return createHmac("sha256", secret)
    .update(data, "utf8")
    .digest("base64url");
}

export function verifyHmac(
  secret: Buffer,
  data: string,
  signature: string,
): boolean {
  const expected = signHmac(secret, data);
  if (expected.length !== signature.length) return false;
  try {
    return timingSafeEqual(
      Buffer.from(expected, "utf8"),
      Buffer.from(signature, "utf8"),
    );
  } catch {
    return false;
  }
}
