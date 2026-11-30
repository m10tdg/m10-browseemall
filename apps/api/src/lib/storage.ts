// Artifact storage on the local filesystem with HMAC-signed, time-limited URLs,
// so <img> tags in the frontend can load screenshots without an Authorization header.
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "../config.js";

const root = path.resolve(config.STORAGE_DIR);

function resolveKey(key: string): string {
  const full = path.resolve(root, key);
  if (!full.startsWith(root + path.sep)) throw new Error("invalid artifact key");
  return full;
}

export async function putArtifact(tenantId: string, folder: string, data: Buffer, ext = "png"): Promise<string> {
  const key = `${tenantId}/${folder}/${randomUUID()}.${ext}`;
  const file = resolveKey(key);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, data);
  return key;
}

export async function getArtifact(key: string): Promise<Buffer> {
  return readFile(resolveKey(key));
}

export async function deleteArtifact(key: string): Promise<void> {
  await rm(resolveKey(key), { force: true });
}

function sign(key: string, exp: number): string {
  return createHmac("sha256", config.artifactKey).update(`${key}:${exp}`).digest("base64url");
}

export function verifySignature(key: string, exp: number, sig: string): boolean {
  if (!Number.isFinite(exp) || exp < Date.now() / 1000) return false;
  const expected = Buffer.from(sign(key, exp));
  const given = Buffer.from(sig);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** Relative signed URL (the frontend prefixes its API base). Valid for `ttlSec`. */
export function signedUrl(key: string | null | undefined, ttlSec = 6 * 3600): string | null {
  if (!key) return null;
  // Round expiry to the hour so URLs stay cache-friendly across polls.
  const exp = Math.ceil((Date.now() / 1000 + ttlSec) / 3600) * 3600;
  return `/artifacts/${key}?exp=${exp}&sig=${sign(key, exp)}`;
}
