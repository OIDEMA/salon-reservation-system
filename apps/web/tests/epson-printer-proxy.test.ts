import assert from "node:assert/strict";
import test from "node:test";
import { proxyEpsonPrinter } from "../src/lib/epson-printer-proxy";

const authorization = `Basic ${Buffer.from("machine:secret").toString("base64")}`;
const request = (body: BodyInit = "ConnectionType=GetRequest&ID=printer-1", headers: Record<string, string> = {}) => new Request("https://salon.example.test/api/epson/printers/printer-1", { method: "POST", headers: { authorization, "content-type": "application/x-www-form-urlencoded", ...headers }, body });

test("machine proxy forwards raw form or XML with device authentication, without user cookies or a browser Origin", async (t) => {
  const calls: { url: string; init: RequestInit }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response('<PrintRequestInfo Version="2.00"/>', { headers: { "Content-Type": "text/xml; charset=utf-8", "Set-Cookie": "private=secret" } }); });
  const body = "ConnectionType=SetResponse&ResponseFile=%3Cresponse%20success%3D%22true%22%2F%3E";
  const response = await proxyEpsonPrinter(request(body, { cookie: "session=user-secret", "x-tenant-id": "browser-tenant" }), "printer-1");
  assert.equal(response.status, 200); assert.equal(await response.text(), '<PrintRequestInfo Version="2.00"/>');
  assert.deepEqual(calls[0].init.headers, { Authorization: authorization, "Content-Type": "application/x-www-form-urlencoded" });
  assert.equal(new TextDecoder().decode(calls[0].init.body as Uint8Array), body); assert.equal(calls[0].init.redirect, "manual");
  assert.equal(response.headers.get("set-cookie"), null); assert.equal(response.headers.get("cache-control"), "no-store");
});

test("machine proxy rejects bearer authentication, wrong methods, path traversal and a declared oversized body without reaching API", async (t) => {
  const upstream = t.mock.method(globalThis, "fetch", async () => new Response("unexpected"));
  const rejected = await proxyEpsonPrinter(request("", { authorization: "Bearer browser-token" }), "printer-1"); assert.equal(rejected.status, 401); assert.equal(rejected.headers.get("www-authenticate"), null);
  assert.equal((await proxyEpsonPrinter(request("", { authorization: `Digest ${"x".repeat(4096)}` }), "printer-1")).status, 401);
  assert.equal((await proxyEpsonPrinter(new Request("https://salon.example.test/", { method: "PUT" }), "printer-1")).status, 405);
  for (const id of ["..", ".", "printer/path", "x".repeat(31), "printer?secret=value"]) assert.equal((await proxyEpsonPrinter(request(), id)).status, 404);
  assert.equal((await proxyEpsonPrinter(request("small", { "content-length": "65537" }), "printer-1")).status, 413);
  assert.equal(upstream.mock.callCount(), 0);
});

test("machine proxy enforces 64 KiB on actual body bytes, even without Content-Length", async (t) => {
  const upstream = t.mock.method(globalThis, "fetch", async () => new Response("ok"));
  assert.equal((await proxyEpsonPrinter(request("x".repeat(65536)), "printer-1")).status, 200);
  assert.equal((await proxyEpsonPrinter(request("x".repeat(65537)), "printer-1")).status, 413);
  assert.equal(upstream.mock.callCount(), 1);
});

test("unauthenticated Epson POSTs receive the backend Digest challenge and authenticated requests preserve the external URI", async (t) => {
  const challenge = 'Digest realm="Receipt printer", nonce="server-nonce", algorithm=MD5, qop="auth"';
  const digest = 'Digest username="printer-1", realm="Receipt printer", nonce="server-nonce", uri="/api/epson/printers/printer-1", response="digest-hash", qop=auth, nc=00000001, cnonce="device-nonce"';
  const calls: { url: string; init: RequestInit }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => { calls.push({ url, init }); return calls.length === 1 ? new Response("Unauthorized", { status: 401, headers: { "WWW-Authenticate": challenge } }) : new Response("<PrintRequestInfo/>"); });
  const initial = request(); initial.headers.delete("authorization");
  const response = await proxyEpsonPrinter(initial, "printer-1");
  assert.equal(response.status, 401); assert.equal(response.headers.get("www-authenticate"), challenge);
  assert.deepEqual(calls[0].init.headers, { "Content-Type": "application/x-www-form-urlencoded" });
  const authenticated = await proxyEpsonPrinter(request("ConnectionType=GetRequest", { authorization: digest, cookie: "session=user-secret" }), "printer-1");
  assert.equal(authenticated.status, 200); assert.equal(new URL(calls[1].url).pathname, "/api/epson/printers/printer-1");
  assert.deepEqual(calls[1].init.headers, { Authorization: digest, "Content-Type": "application/x-www-form-urlencoded" });
});

test("upstream errors remain retryable and redirects cannot disclose device credentials", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("redirect", { status: 307, headers: { Location: "https://attacker.test/" } }));
  const redirect = await proxyEpsonPrinter(request(), "printer-1"); assert.equal(redirect.status, 502); assert.equal(redirect.headers.get("location"), null);
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError("backend error with secret"); });
  const unavailable = await proxyEpsonPrinter(request(), "printer-1"); assert.equal(unavailable.status, 502); assert.doesNotMatch(await unavailable.text(), /secret/);
});

test("GET and HEAD dummy authentication requests keep their method and never become dispatch POSTs", async (t) => {
  const challenge = 'Digest realm="Receipt printer", nonce="server-nonce", algorithm=MD5, qop="auth"';
  const calls: RequestInit[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    calls.push(init);
    return new Response(init.method === "HEAD" ? null : "authentication challenge", { status: 401, headers: { "WWW-Authenticate": challenge } });
  });
  for (const method of ["GET", "HEAD"]) {
    const response = await proxyEpsonPrinter(new Request("https://salon.example.test/api/epson/printers/printer-1", { method, headers: { cookie: "session=secret" } }), "printer-1");
    assert.equal(response.status, 401); assert.equal(response.headers.get("www-authenticate"), challenge);
    if (method === "HEAD") assert.equal(await response.text(), "");
    const call = calls.at(-1)!; assert.equal(call.method, method); assert.equal(call.body, undefined); assert.deepEqual(call.headers, {});
  }
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => { calls.push(init); return new Response(init.method === "HEAD" ? null : "<PrintRequestInfo/>"); });
  for (const method of ["GET", "HEAD"]) {
    const response = await proxyEpsonPrinter(new Request("https://salon.example.test/api/epson/printers/printer-1", { method, headers: { authorization } }), "printer-1");
    assert.equal(response.status, 200); assert.equal(calls.at(-1)!.method, method); assert.equal(calls.at(-1)!.body, undefined);
    assert.deepEqual(calls.at(-1)!.headers, { Authorization: authorization });
  }
});
