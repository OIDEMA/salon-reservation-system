# Security maintenance

## Dependency and runtime updates

Run `npm run audit:security` from the repository root. This checks all three lock files: the development workspace, standalone API container, and standalone web container. Cloud Build runs the same check before deployment and fails on reported vulnerabilities of any severity. Review upstream advisories as well: the npm advisory feed may lag the framework publisher.

The 2026-12-25 dependency baseline includes Fastify 5.12.10 and Next.js 16.5.3. Keep these versions aligned in the workspace and standalone builds. The updates cover Fastify's [async hook authentication bypass](https://github.com/fastify/fastify/security/advisories/GHSA-xf8g-mcp2-r5vm) and [HTTP/2 stream resource leak](https://github.com/fastify/fastify/security/advisories/GHSA-7qrp-hgc9-5878), plus the Next.js [App Router prefetch XSS](https://github.com/vercel/next.js/security/advisories/GHSA-v7pf-f7p7-pj9g) and [image optimization denial of service](https://github.com/vercel/next.js/security/advisories/GHSA-7v27-pfr2-q832).

Other dependency fixes include [Zod 4.6.7](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), [fast-xml-parser 5.12.1](https://github.com/advisories/GHSA-7cfw-w2rf-f3jc) and [semver 7.8.6](https://github.com/advisories/GHSA-rfgr-cjwv-66j6). The API, web, redirect, API relay and validation images use [Node.js 22.24.0](https://nodejs.org/en/blog/release/v22.24.0). Local developers using Node.js 24 need [24.24.0](https://nodejs.org/en/blog/release/v24.24.0) or later in that release line. The web container runs on Tokyo Cloud Run, while App Hosting receives only the redirect container. Automatic Base Image Updates are disabled; future runtime fixes require a base-image update and rebuild. See [deployment verification](native-deployment.md) for the runtime and image checks.

The following overrides are intentional and must remain consistent between workspace and standalone manifests:

- `@firebase/firestore` → `@grpc/grpc-js ^1.14.6`: replaces Firestore's old 1.9 dependency with a patched 1.x client. See [gRPC advisory](https://github.com/grpc/grpc-node/security/advisories/GHSA-m9gg-hp2v-232j).
- `@prisma/config` → `effect 3.22.6` keeps Prisma 6 on a release with the [template literal validation fix](https://github.com/advisories/GHSA-7589-6fvf-x4pw).
- `@prisma/config` → `deepmerge-ts 8.0.0`: fixes recursive graph stack exhaustion while retaining Prisma/Prisma Client 6.19.3. Version 8 changes Map merging and some TypeScript names; this application uses schema-based configuration, and Prisma generation/validation and application type checks pass. Re-evaluate when changing Prisma configuration. See [release notes](https://github.com/RebeccaStevens/deepmerge-ts/releases/tag/v8.0.0).
- `@firebase/app 0.16.2`: matches Firebase 12.19.0's exact dependency and prevents a second App registry from being selected through peers. Without this alignment the production prerender failed with “Component auth has not been registered yet”. Verify both workspace and standalone builds when upgrading Firebase.

## Request protection

Production API CORS uses only the explicit `CORS_ORIGINS` list. API responses default to `private, no-store`, and the application request logger omits query strings. The login page reads the CSRF token from the uncached JSON response. The matching cookie is HttpOnly and SameSite=Strict, with Secure enabled in production.

Reissuing an invitation requires management rights over every pending, unexpired invitation for that tenant and email. If any of them exceeds the actor's role, permissions or salon scope, the API rejects the entire operation before changing invitations or queuing email.

Cookie-authenticated backend proxies validate the request origin before reading or forwarding mutation bodies. An explicit Origin must match the request origin or configured public origins. If Origin is absent, a same-origin Referer or Fetch Metadata indication is required. Cross-site, opaque, and unproven requests are rejected with HTTP 403. Read methods keep their existing authentication behavior.

Keep `APP_PUBLIC_ORIGIN`, API `CORS_ORIGINS`, and Firebase authorized domains aligned with the production hostname `salon-reserve.beauty-gum.jp`; see [frontend hostname changes](tenancy.md#frontend-hostname-changes). The explicit `APP_PUBLIC_ORIGINS` also retains the fixed Tokyo Cloud Run fallback; the API retains both previous frontend origins alongside the production domain. The `/__/auth/` proxy forwards Firebase sign-in helper requests to the configured project's Firebase Hosting domain. It forwards the helper path, query and POST payload and excludes app cookies and authorization headers. The old App Hosting service redirects GET/HEAD page visits to the fixed production origin and rejects other methods with 409 rather than forwarding their bodies or credentials. Its target must not come from a Host header or request parameter. Verify the redirect with nested paths, query strings, and an invitation fragment in a browser.

The legacy password-status endpoint returns the same uncached response for all valid email inputs, without querying account records. Initial password setup and recovery use the shared `/password-reset` flow. See [tenant authentication](tenancy.md) for provider-level email enumeration protection.

Local PostgreSQL binds to 127.0.0.1. Never use a production database for integration tests. DB integration and container execution require an available local PostgreSQL server or Docker daemon; unit tests and a successful build alone do not replace those checks.
