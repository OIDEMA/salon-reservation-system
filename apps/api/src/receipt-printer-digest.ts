import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** Epson SDP uses HTTP Digest authentication (MD5, qop=auth), over HTTPS.
 * Nonce counters MUST be claimed atomically in the database by the caller before
 * doing any work. This module validates cryptography, not replay state.
 */
export const PRINTER_DIGEST_REALM = "receipt-printer";
export const PRINTER_DIGEST_NONCE_TTL_MS = 5 * 60_000;
const identifier = /^[A-Za-z0-9_.-]{1,30}$/;
const ha1Pattern = /^[a-f0-9]{32}$/;
const md5 = (value: string) => createHash("md5").update(value, "utf8").digest("hex");
const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

function validClock(now: number) { return Number.isSafeInteger(now) && now >= 0 && now < 8_640_000_000_000_000 - PRINTER_DIGEST_NONCE_TTL_MS; }
function validCredential(printerId: string, ha1: string) { return identifier.test(printerId) && ha1Pattern.test(ha1); }
function nonceSignature(printerId: string, ha1: string, timestamp: string, random: string) {
  return createHmac("sha256", Buffer.from(ha1, "hex")).update(`v1\0${printerId}\0${timestamp}\0${random}`, "utf8").digest("hex");
}

/** HA1 is password-equivalent for this realm: store it privately, never expose it
 * in settings, logs, URLs or a subsequent credentials read.
 */
export function createPrinterDigestHa1(username: string, password: string): string {
  if (!identifier.test(username) || !password || password.length > 256 || /[\x00-\x1f\x7f-\x9f]/.test(password)) throw new TypeError("Invalid printer Digest credentials");
  return md5(`${username}:${PRINTER_DIGEST_REALM}:${password}`);
}

/** The nonce is signed with the printer's own verifier, survives process restarts,
 * and becomes invalid immediately when that printer's credentials are rotated.
 */
export function createPrinterDigestChallenge(printerId: string, ha1: string, now = Date.now()): string {
  if (!validCredential(printerId, ha1) || !validClock(now)) throw new TypeError("Invalid printer Digest challenge");
  const timestamp = String(now), random = randomBytes(16).toString("hex");
  const signature = nonceSignature(printerId, ha1, timestamp, random);
  const nonce = Buffer.from(`${timestamp}:${random}:${signature}`, "utf8").toString("base64url");
  return `Digest realm="${PRINTER_DIGEST_REALM}", nonce="${nonce}", algorithm=MD5, qop="auth"`;
}

const authParameters = new Set(["username", "realm", "nonce", "uri", "response", "algorithm", "qop", "nc", "cnonce"]);
const token = /^[!#$%&'*+.^_`|~A-Za-z0-9-]+/;

/** Parse the HTTP auth-param grammar rather than splitting on commas, which can
 * occur inside quoted strings. Duplicate/extended/unknown parameters fail closed.
 */
function parseAuthorization(header: unknown): Record<string, string> | null {
  if (typeof header !== "string" || header.length > 4096 || /[^\x09\x20-\x7e]/.test(header)) return null;
  const scheme = /^Digest[ \t]+/i.exec(header);
  if (!scheme) return null;
  const values: Record<string, string> = Object.create(null) as Record<string, string>;
  let offset = scheme[0].length;
  const skipSpace = () => { while (header[offset] === " " || header[offset] === "\t") offset++; };
  while (offset < header.length) {
    skipSpace();
    const keyMatch = token.exec(header.slice(offset));
    if (!keyMatch) return null;
    const key = keyMatch[0].toLowerCase();
    if (!authParameters.has(key) || Object.hasOwn(values, key)) return null;
    offset += keyMatch[0].length; skipSpace();
    if (header[offset++] !== "=") return null;
    skipSpace();
    let value = "";
    if (header[offset] === '"') {
      offset++;
      let closed = false;
      while (offset < header.length) {
        const character = header[offset++];
        if (character === '"') { closed = true; break; }
        if (character === "\\") {
          if (offset >= header.length || !/[\x20-\x7e]/.test(header[offset])) return null;
          value += header[offset++];
        } else value += character;
      }
      if (!closed) return null;
    } else {
      const valueMatch = token.exec(header.slice(offset));
      if (!valueMatch) return null;
      value = valueMatch[0]; offset += value.length;
    }
    values[key] = value; skipSpace();
    if (offset === header.length) return values;
    if (header[offset++] !== ",") return null;
    skipSpace();
    if (offset === header.length) return null;
  }
  return null;
}

function readNonce(nonce: string, printerId: string, ha1: string, now: number): number | null {
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(nonce)) return null;
  const bytes = Buffer.from(nonce, "base64url");
  if (bytes.toString("base64url") !== nonce) return null;
  const fields = bytes.toString("utf8").split(":");
  if (fields.length !== 3) return null;
  const [rawTime, random, signature] = fields;
  if (!/^(?:0|[1-9][0-9]{0,15})$/.test(rawTime) || !/^[a-f0-9]{32}$/.test(random) || !/^[a-f0-9]{64}$/.test(signature)) return null;
  const timestamp = Number(rawTime);
  // Nonces are generated and checked on our servers, so future timestamps have
  // no legitimate purpose. TLS devices do not need to share the server's clock.
  if (!validClock(timestamp) || timestamp > now || now - timestamp >= PRINTER_DIGEST_NONCE_TTL_MS) return null;
  const expected = nonceSignature(printerId, ha1, rawTime, random);
  if (!timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(expected, "hex"))) return null;
  return timestamp;
}

export type VerifiedPrinterDigest = { nonceHash: string; nonceCount: number; expiresAt: Date };

export function verifyPrinterDigestAuthorization(input: {
  authorization: unknown; printerId: string; ha1: string; method: string; uri: string; now?: number;
}): VerifiedPrinterDigest | null {
  const now = input.now ?? Date.now();
  if (!validCredential(input.printerId, input.ha1) || !validClock(now) || !/^[A-Z]{1,20}$/.test(input.method) ||
    !/^\/[^\x00-\x20\x7f]*$/.test(input.uri) || input.uri.length > 2048) return null;
  const fields = parseAuthorization(input.authorization);
  if (!fields || fields.username !== input.printerId || fields.realm !== PRINTER_DIGEST_REALM || fields.uri !== input.uri ||
    fields.qop !== "auth" || fields.algorithm !== undefined && fields.algorithm.toUpperCase() !== "MD5" ||
    typeof fields.nonce !== "string" || !/^[a-f0-9]{32}$/i.test(fields.response ?? "") ||
    !/^[a-f0-9]{8}$/i.test(fields.nc ?? "") || !/^[\x20-\x7e]{1,128}$/.test(fields.cnonce ?? "")) return null;
  const nonceCount = Number.parseInt(fields.nc, 16);
  if (nonceCount === 0) return null;
  const issuedAt = readNonce(fields.nonce, input.printerId, input.ha1, now);
  if (issuedAt === null) return null;
  const ha2 = md5(`${input.method}:${input.uri}`);
  const expected = md5(`${input.ha1}:${fields.nonce}:${fields.nc}:${fields.cnonce}:auth:${ha2}`);
  if (!timingSafeEqual(Buffer.from(fields.response, "hex"), Buffer.from(expected, "hex"))) return null;
  return { nonceHash: sha256(fields.nonce), nonceCount, expiresAt: new Date(issuedAt + PRINTER_DIGEST_NONCE_TTL_MS) };
}
