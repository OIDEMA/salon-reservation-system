import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createPrinterDigestChallenge, createPrinterDigestHa1, PRINTER_DIGEST_NONCE_TTL_MS, PRINTER_DIGEST_REALM,
  verifyPrinterDigestAuthorization } from "../src/receipt-printer-digest.js";

const printerId = "cm2printer1234567890123456";
const password = "0123456789abcdef0123456789abcd";
const uri = `/api/epson/printers/${printerId}`;
const now = Date.parse("2026-11-01T12:00:00.000Z");
const md5 = (value: string) => createHash("md5").update(value).digest("hex");
const ha1 = createPrinterDigestHa1(printerId, password);
const getNonce = (time = now, id = printerId, credential = ha1) => {
  const challenge = createPrinterDigestChallenge(id, credential, time);
  assert.match(challenge, /^Digest realm="receipt-printer", nonce="[A-Za-z0-9_-]+", algorithm=MD5, qop="auth"$/);
  return challenge.match(/nonce="([^"]+)"/)![1];
};
function auth(nonce: string, changes: Record<string, string> = {}) {
  const fields: Record<string, string> = { username: printerId, realm: PRINTER_DIGEST_REALM, nonce, uri, algorithm: "MD5", qop: "auth", nc: "00000001", cnonce: "test-client-nonce", ...changes };
  const independentHa1 = md5(`${fields.username}:${fields.realm}:${password}`);
  const ha2 = md5(`POST:${fields.uri}`);
  fields.response ??= md5(`${independentHa1}:${fields.nonce}:${fields.nc}:${fields.cnonce}:${fields.qop}:${ha2}`);
  return `Digest ${Object.entries(fields).map(([key, value]) => `${key}=${["algorithm", "qop", "nc"].includes(key) ? value : `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`}`).join(", ")}`;
}
const verify = (authorization: unknown, time = now) => verifyPrinterDigestAuthorization({ authorization, printerId, ha1, method: "POST", uri, now: time });

test("Digest MD5 qop=auth validates an independently calculated response and returns a database replay key", () => {
  assert.equal(ha1, md5(`${printerId}:receipt-printer:${password}`));
  const nonce = getNonce();
  const verified = verify(auth(nonce));
  assert.deepEqual(verified, { nonceHash: createHash("sha256").update(nonce).digest("hex"), nonceCount: 1,
    expiresAt: new Date(now + PRINTER_DIGEST_NONCE_TTL_MS) });
  // The pure helper intentionally does not consume the count: an atomic DB
  // counter claim, in the same transaction as dispatch/acknowledgement, does so.
  assert.deepEqual(verify(auth(nonce)), verified);
  assert.equal(verify(auth(nonce, { nc: "ffffffff" }))?.nonceCount, 0xffffffff);
  assert.ok(verify(auth(nonce, { cnonce: 'quoted, cnonce with "escape"' })));
  assert.ok(verify(auth(nonce).replace(", algorithm=MD5", "")));
});

test("signed nonces expire after five minutes and bind the printer and current credential", () => {
  const nonce = getNonce();
  assert.ok(verify(auth(nonce), now + PRINTER_DIGEST_NONCE_TTL_MS - 1));
  assert.equal(verify(auth(nonce), now + PRINTER_DIGEST_NONCE_TTL_MS), null);
  assert.equal(verify(auth(nonce), now - 1), null);
  assert.equal(verifyPrinterDigestAuthorization({ authorization: auth(nonce), printerId, ha1: createPrinterDigestHa1(printerId, "changed-password"), method: "POST", uri, now }), null);
  const otherPrinterNonce = getNonce(now, "anotherprinter", ha1);
  assert.equal(verify(auth(otherPrinterNonce)), null);
  const nonceParts = Buffer.from(nonce, "base64url").toString().split(":");
  nonceParts[0] = String(now + 10_000);
  const alteredTime = Buffer.from(nonceParts.join(":")).toString("base64url");
  assert.equal(verify(auth(alteredTime)), null);
  assert.notEqual(getNonce(), getNonce(), "every challenge has fresh random material");
});

test("credentials, request method, request target, realm and Digest fields must match exactly", () => {
  const nonce = getNonce();
  const header = auth(nonce);
  assert.equal(verifyPrinterDigestAuthorization({ authorization: header, printerId, ha1, method: "GET", uri, now }), null);
  assert.equal(verifyPrinterDigestAuthorization({ authorization: header, printerId, ha1, method: "POST", uri: `${uri}?other=1`, now }), null);
  for (const changes of [
    { username: "different" }, { realm: "different" }, { uri: "/other" }, { qop: "auth-int" }, { algorithm: "SHA-256" },
    { algorithm: "MD5-sess" }, { nc: "00000000" }, { nc: "1" }, { nc: "100000000" }, { nc: "zzzzzzzz" },
    { response: "a".repeat(32) }, { response: "x".repeat(32) }, { cnonce: "" }, { cnonce: "x".repeat(129) }, { nonce: "not-signed" }
  ]) assert.equal(verify(auth(nonce, changes)), null, JSON.stringify(changes));
});

test("malformed or ambiguous auth parameters cannot bypass validation", () => {
  const header = auth(getNonce());
  for (const malformed of [null, undefined, [], "", `Basic ${Buffer.from(`${printerId}:${password}`).toString("base64")}`,
    `${header}, username="${printerId}"`, `${header}, USERNAME="${printerId}"`, `${header}, qop=auth`,
    `${header}, algorithm=MD5`, `${header}, username*=UTF-8''test`, `${header}, opaque="unknown"`,
    `${header}, extra=yes`, `${header},`, `${header}\r\nInjected: header`, `${header}, broken`,
    header.replace('cnonce="test-client-nonce"', 'cnonce="unterminated'),
    header.replace("qop=auth", "qop=auth no-comma"), "Digest " + "a".repeat(4096)]) {
    assert.equal(verify(malformed), null);
  }
});

test("invalid configuration and oversized/noncanonical nonce material is refused", () => {
  assert.throws(() => createPrinterDigestHa1("../bad:id", password), TypeError);
  assert.throws(() => createPrinterDigestHa1(printerId, ""), TypeError);
  assert.throws(() => createPrinterDigestChallenge(printerId, "bad"), TypeError);
  assert.throws(() => createPrinterDigestChallenge(printerId, ha1, Number.NaN), TypeError);
  const nonce = getNonce();
  assert.equal(verify(auth(`${nonce}=`)), null);
  assert.equal(verify(auth("a".repeat(257))), null);
  assert.equal(verifyPrinterDigestAuthorization({ authorization: auth(nonce), printerId, ha1, method: "POST", uri, now: Number.NaN }), null);
});
