// AES-256-GCM encryption for saved browser session state (H2) and grid secrets.
// Session state is never returned by the API or included in exports.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { config } from "../config.js";

export function encrypt(plain: Buffer | string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", config.stateKey, iv);
  const enc = Buffer.concat([cipher.update(typeof plain === "string" ? Buffer.from(plain) : plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]);
}

export function decrypt(blob: Buffer): Buffer {
  const iv = blob.subarray(0, 12);
  const tag = blob.subarray(12, 28);
  const decipher = createDecipheriv("aes-256-gcm", config.stateKey, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]);
}
