import assert from "node:assert/strict";
import test from "node:test";

test("production API restricts credentialed CORS and forbids storage of private responses", async (t) => {
  const origin = "https://salon.example.test";
  const original = { NODE_ENV: process.env.NODE_ENV, CORS_ORIGINS: process.env.CORS_ORIGINS, API_DISABLE_LISTEN: process.env.API_DISABLE_LISTEN };
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, { NODE_ENV: "production", CORS_ORIGINS: origin, API_DISABLE_LISTEN: "1" });
  const { server } = await import("../src/server.js");
  t.after(() => server.close());
  for (const source of [origin, "http://localhost:3000", "https://other.example.test", "null"]) {
    const response = await server.inject({ method: "GET", url: "/api/access/members?search=private-test-query", headers: { origin: source } });
    assert.equal(response.statusCode, 401);
    assert.equal(response.headers["access-control-allow-origin"], source === origin ? origin : undefined);
    assert.equal(response.headers["cache-control"], "private, no-store");
    assert.equal(response.headers["x-content-type-options"], "nosniff");
  }
  const missing = await server.inject({ url: "/api/unknown?search=private-test-query" });
  assert.equal(missing.statusCode, 404);
  assert.doesNotMatch(missing.body, /private-test-query/);
});
