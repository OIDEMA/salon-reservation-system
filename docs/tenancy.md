# Multi-tenant architecture

## Isolation boundary

`Tenant` is the SaaS customer boundary. A tenant may own multiple salons. Every salon-owned business row stores both `tenantId` and `salonId`.

The following invariants are mandatory:

1. A request is authenticated with a Firebase ID token or Firebase session cookie.
2. The first URL segment (`/{tenantSlug}`) selects an active tenant but never grants access to it.
3. The API verifies an active `TenantMembership` for the authenticated `AppUser` before reading or writing business data.
4. Every business query filters by `tenantId`; salon-level queries also filter by `salonId`.
5. Composite foreign keys prevent a record from referencing a salon, customer, service, or staff member owned by another tenant.
6. Resource identifiers are never authorized by identifier alone.

## Identity and authorization

Firebase Authentication owns credentials and email verification. PostgreSQL owns SaaS authorization.

- `AppUser.firebaseUid` maps a Firebase identity to an application user.
- `TenantMembership` maps users to tenants and carries `OWNER`, `ADMIN`, `MANAGER`, `STAFF`, or `VIEWER` roles.
- A user may belong to multiple tenants.
- Suspended users, memberships, and tenants are rejected by the API.
- Mutations require a write-capable role.

Tenant creation and the first `OWNER` assignment are not self-service. An operator provisions them with the private `tenant:provision` job. The public application exposes login and password setup only; authenticated users without an active membership cannot create a tenant or access business data. See [provisioning.md](provisioning.md).

The web application exchanges a recently issued Firebase ID token for an HttpOnly, Secure, SameSite session cookie. Server-side requests forward that credential to Cloud Run. The Cloud Run API verifies the credential again and performs the membership check; the Next.js proxy is only an optimistic navigation guard.

### Frontend hostname changes

The production web origin is `https://salon-reserve.beauty-gum.jp`. The Tokyo Cloud Run origin `https://salon-reserve-web-42401528382.asia-northeast1.run.app` remains available as a fallback. Session and tenant-selection cookies have no `Domain` attribute, so users sign in again when moving from the Cloud Run or previous App Hosting hostname to the production domain. Do not copy cookies between hosts or weaken their Secure, HttpOnly, or SameSite settings to avoid that sign-in.

Keep `salon-reserve.beauty-gum.jp` in Firebase Authentication's authorized domains while retaining the Tokyo Cloud Run and previous domains for existing links. On the production HTTPS origin, the Firebase web SDK uses `NEXT_PUBLIC_FIREBASE_CUSTOM_AUTH_DOMAIN`. The Cloud Run fallback and local development use `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN`. Both use the same Firebase project and user identities. The password reset email template continues to use `https://salon-reserve-bg.firebaseapp.com/__/auth/action`. `sendPasswordResetEmail` currently supplies no custom continuation URL.

Set the Tokyo frontend's `APP_PUBLIC_ORIGIN` to `https://salon-reserve.beauty-gum.jp`. Its `APP_PUBLIC_ORIGINS` explicitly lists that origin and the Tokyo Cloud Run fallback so session creation, tenant selection, and mutation proxies work on either hostname behind Cloud Run. The API's `CORS_ORIGINS` includes the production domain, Tokyo Cloud Run, and previous App Hosting origins. Explicit origins remain required; do not replace the allowlist with a wildcard.

Navigation and API-proxy links are relative to the frontend origin. New staff invitations construct their URL from `window.location.origin`. The old App Hosting redirect preserves page paths and query parameters, and leaves fragments unset so browsers retain an existing `/accept-invitation#token=...` token. After signing in on the new host, reopen the invitation link to accept it. No token belongs in server redirect logs or query parameters.

### Password setup and account recovery

Initial password setup and forgotten-password recovery both use `/password-reset` and the existing Firebase password reset email/action flow. The login page links to this shared flow. A failed login does not query whether an email address is registered or automatically send a recovery email.

`POST /api/auth/password-status` remains only for compatibility with already-loaded clients. For every valid email address it returns the same uncached `{ "needsPasswordSetup": false }` response without querying Firebase user records. Recovery feedback is also identical for successful requests, unknown accounts, and disabled accounts.

This closes the application's former Admin SDK account-enumeration endpoint. Firebase's own public authentication and password reset responses depend on the project's [Email Enumeration Protection](https://docs.cloud.google.com/identity-platform/docs/admin/email-enumeration-protection) setting. A read-only check on 2026-10-22 confirmed `emailPrivacyConfig.enableImprovedEmailPrivacy: true` in project `salon-reserve-bg`. This change does not alter that setting. UI feedback alone does not change Firebase network responses; retain the enabled provider setting.

## Tenant URL and salon selection

After login, `/api/me/tenants` returns only memberships belonging to the authenticated user. Tenant-scoped screens use URLs such as `/{tenantSlug}`, `/{tenantSlug}/calendar`, and `/{tenantSlug}/reservations`. The Next.js server forwards the URL slug as `X-Tenant-Slug`, and the API resolves it through an active membership before accessing business data.

The selected salon remains in an HttpOnly cookie and is forwarded as `X-Salon-ID` only when its selected tenant slug matches the URL. Direct navigation to another authorized tenant therefore falls back to that tenant's first salon instead of reusing a salon from a different tenant. `X-Tenant-ID` remains only as a compatibility fallback for global server routes without a tenant URL.

Tenant slugs are immutable, globally unique routing identifiers and must not be display names. Application and legacy route names are reserved. URL segments and selection headers are routing inputs, not trust boundaries. A forged slug, tenant identifier, or salon identifier is rejected because the API verifies membership and scopes the salon lookup to the verified tenant.

## Audit trail

Security-sensitive mutations write an `AuditLog` containing the tenant, actor, action, resource, IP address, user agent, and timestamp. New mutation endpoints must add an audit event in the same database transaction as the business write whenever practical.

## Development rule

Do not use `findUnique({ where: { id } })`, `update({ where: { id } })`, or `delete({ where: { id } })` for tenant-owned resources. Use compound tenant/salon criteria or a scoped `findFirst`/`updateMany`, then return `404` when no scoped row is affected.
