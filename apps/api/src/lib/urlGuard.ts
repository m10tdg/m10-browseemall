// Validates target URLs. When BLOCK_PRIVATE_NETWORKS is on (hosted deployments) navigation to
// loopback, link-local and private ranges is refused to prevent SSRF against internal services.
import { lookup } from "node:dns/promises";
import net from "node:net";
import { config } from "../config.js";
import { badRequest } from "./errors.js";

function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith("::ffff:")) return isPrivateIp(v6.slice(7));
  return v6 === "::1" || v6 === "::" || v6.startsWith("fc") || v6.startsWith("fd") || v6.startsWith("fe80");
}

export function normalizeUrl(raw: string): string {
  let value = raw.trim();
  if (!/^[a-z][a-z0-9+.-]*:/i.test(value)) value = "https://" + value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw badRequest("Enter a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw badRequest("Only http and https URLs can be tested");
  return url.toString();
}

export async function assertAllowedUrl(raw: string): Promise<string> {
  const url = normalizeUrl(raw);
  if (!config.BLOCK_PRIVATE_NETWORKS) return url;
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  const addresses = net.isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map((a) => a.address);
  if (!addresses.length) throw badRequest(`Cannot resolve host ${host}`);
  if (addresses.some(isPrivateIp)) throw badRequest("Private network addresses cannot be tested on this deployment");
  return url;
}
