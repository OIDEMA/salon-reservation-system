import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";
import { GET, POST } from "../src/app/%5F%5F/auth/[helper]/route";
import { firebaseHostingDomain, resolveFirebaseAuthDomain } from "../src/lib/firebase-auth-config";
import { proxy } from "../src/proxy";

const customDomain = "salon-reserve.beauty-gum.jp";
const origin = `https://${customDomain}`;

test("only the configured HTTPS origin uses the custom Firebase Auth domain", (t) => {
  const previousCustomDomain = process.env.NEXT_PUBLIC_FIREBASE_CUSTOM_AUTH_DOMAIN;
  const previousAuthDomain = process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN;
  t.after(() => {
    if (previousCustomDomain === undefined) delete process.env.NEXT_PUBLIC_FIREBASE_CUSTOM_AUTH_DOMAIN;
    else process.env.NEXT_PUBLIC_FIREBASE_CUSTOM_AUTH_DOMAIN = previousCustomDomain;
    if (previousAuthDomain === undefined) delete process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN;
    else process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN = previousAuthDomain;
  });
  process.env.NEXT_PUBLIC_FIREBASE_CUSTOM_AUTH_DOMAIN = customDomain;
  process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN = firebaseHostingDomain;

  assert.equal(resolveFirebaseAuthDomain(origin), customDomain);
  for (const otherOrigin of [undefined, "http://localhost:3000", `http://${customDomain}`, "https://salon-reserve-web-42401528382.asia-northeast1.run.app"]) {
    assert.equal(resolveFirebaseAuthDomain(otherOrigin), firebaseHostingDomain);
  }
});

test("Firebase helpers bypass the session guard and preserve their queries", async (t) => {
  const request = new NextRequest(`${origin}/__/auth/iframe?appName=%5BDEFAULT%5D&v=12.19.0`);
  assert.equal(proxy(request).headers.get("location"), null);
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL, options: RequestInit) => {
    assert.equal(url.href, `https://${firebaseHostingDomain}/__/auth/iframe?appName=%5BDEFAULT%5D&v=12.19.0`);
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    return new Response("<html>Firebase Auth</html>", { headers: { "content-type": "text/html" } });
  });
  const response = await GET(request, { params: Promise.resolve({ helper: "iframe" }) });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/html");
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("OAuth POST forwards the payload but keeps app credentials on the app origin", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL, options: RequestInit) => {
    assert.equal(url.href, `https://${firebaseHostingDomain}/__/auth/handler`);
    assert.equal(options.method, "POST");
    const headers = new Headers(options.headers);
    assert.equal(headers.get("content-type"), "application/x-www-form-urlencoded");
    assert.equal(headers.get("cookie"), null);
    assert.equal(headers.get("authorization"), null);
    assert.equal(new TextDecoder().decode(options.body as ArrayBuffer), "code=example&state=example");
    return new Response("callback", { headers: { "set-cookie": "upstream=value" } });
  });
  const response = await POST(new Request(`${origin}/__/auth/handler`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: "session=example",
      authorization: "Bearer example"
    },
    body: "code=example&state=example"
  }), { params: Promise.resolve({ helper: "handler" }) });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(await response.text(), "callback");
});
