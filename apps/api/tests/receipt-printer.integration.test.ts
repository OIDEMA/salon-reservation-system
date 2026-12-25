import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { calculateCashDraft, cashDraftSchema } from "../src/cash-domain.js";

const testDatabaseUrl = process.env.OPERATIONS_TEST_DATABASE_URL;
if (testDatabaseUrl) {
  const target = new URL(testDatabaseUrl);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(target.hostname) && target.pathname.endsWith("_test"),
    "Receipt printer integration tests require an explicit local database whose name ends in _test.");
}

type Headers = { authorization: string; "x-tenant-slug": string; "x-salon-id": string };
type Printer = { id: string; name: string; enabled: boolean; paperWidth: 58 | 80; version: number; lastSeenAt: string | null };
type Configuration = { printer: Printer | null; setup?: { serverUrl: string; printerId: string; pollIntervalSeconds: number };
  credentials?: { username: string; password: string } };
type PrintJob = { id: string; status: string; kind: "RECEIPT" | "TEST"; createdAt: string; dispatchedAt: string | null;
  completedAt: string | null; errorCode: string | null; recipientName: string | null; description: string | null };
type History = { printer: Printer | null; history: PrintJob[]; defaultRecipientName: string; defaultDescription: string };
type Method = "GET" | "POST" | "PUT" | "PATCH";

// Only Firebase identity is replaced. The actual routes, protocol, tenant access,
// database transactions and concurrent claims execute against local PostgreSQL.
test("receipt printer API protects receipt snapshots and dispatches them at most once", { skip: !testDatabaseUrl }, async (t) => {
  process.env.DATABASE_URL = testDatabaseUrl!;
  process.env.API_DISABLE_LISTEN = "1";
  const [{ prisma }, { firebaseAdminAuth }, { server }] = await Promise.all([
    import("../src/database.js"), import("../src/auth.js"), import("../src/server.js")
  ]);
  server.log.level = "silent";
  const prefix = `printer-${randomUUID().slice(0, 8)}`;
  const tenantIds: string[] = [], userIds: string[] = [];
  const identities = new Map<string, { uid: string; name: string; email: string; email_verified: boolean }>();
  const auth = t.mock.method(firebaseAdminAuth, "verifySessionCookie", async (credential: string) => {
    const identity = identities.get(credential); assert.ok(identity, "Unknown printer fixture identity"); return identity;
  });
  try {
    const tenant = await prisma.tenant.create({ data: { slug: prefix, name: "印字結合テスト" } }); tenantIds.push(tenant.id);
    const foreignTenant = await prisma.tenant.create({ data: { slug: `${prefix}-foreign`, name: "別テナント" } }); tenantIds.push(foreignTenant.id);
    const salon = await prisma.salon.create({ data: { tenantId: tenant.id, name: "現在の店舗名", timezone: "Asia/Tokyo" } });
    const otherSalon = await prisma.salon.create({ data: { tenantId: tenant.id, name: "同テナント別店舗" } });
    const foreignSalon = await prisma.salon.create({ data: { tenantId: foreignTenant.id, name: "他テナント店舗" } });
    const scope = { tenantId: tenant.id, salonId: salon.id };
    await prisma.salonSettings.create({ data: { ...scope, storeId: salon.id, cancellationMessage: "", friendMessage: "",
      receiptIssuerName: "株式会社サンプル", invoiceRegistrationNumber: "T1234567890123" } });
    async function account(name: string, permissions?: string[], limited = false, foreign = false) {
      const uid = `${prefix}-${name}`;
      identities.set(uid, { uid, name, email: `${uid}@example.test`, email_verified: true });
      const user = await prisma.appUser.create({ data: { firebaseUid: uid, email: `${uid}@example.test`, displayName: name } }); userIds.push(user.id);
      const selectedTenant = foreign ? foreignTenant : tenant, selectedSalon = foreign ? foreignSalon : salon;
      await prisma.tenantMembership.create({ data: { tenantId: selectedTenant.id, userId: user.id,
        role: permissions === undefined ? "OWNER" : "STAFF", useCustomPermissions: permissions !== undefined,
        permissions: permissions ?? [], salonIds: limited ? [selectedSalon.id] : [] } });
      return { id: user.id, headers: (salonId = selectedSalon.id): Headers => ({ authorization: `Bearer ${uid}`,
        "x-tenant-slug": selectedTenant.slug, "x-salon-id": salonId }) };
    }
    const owner = await account("owner");
    const settingsWriter = await account("settings-writer", ["settings.read", "settings.write"], true);
    const settingsReader = await account("settings-reader", ["settings.read"], true);
    const cashier = await account("cash-writer", ["checkout.read", "checkout.write"], true);
    const cashReader = await account("cash-reader", ["checkout.read"], true);
    const foreignOwner = await account("foreign-owner", undefined, false, true);
    const customer = await prisma.customer.create({ data: { ...scope, name: "現在の顧客名", kana: "コキャク", memo: "PRIVATE-CUSTOMER-MEMO" } });
    const service = await prisma.service.create({ data: { ...scope, name: "現在のメニュー", category: "テスト", price: 9999,
      durationMinutes: 60, color: "#111111" } });
    async function checkout(status: "FINALIZED" | "DRAFT" | "REVERSED" = "FINALIZED", pointsDiscountYen = 0) {
      const startsAt = new Date("2026-11-01T02:00:00.000Z");
      const reservation = await prisma.reservation.create({ data: { ...scope, customerId: customer.id, serviceId: service.id,
        startsAt, endsAt: new Date(startsAt.getTime() + 3_600_000), status: "COMPLETED", paymentStatus: "PAID" } });
      const totals = calculateCashDraft(cashDraftSchema.parse({ version: 1, legacyPaidAcknowledged: false, pointsDiscountYen,
        items: [{ label: "確定した施術", quantity: 1, unitPriceYen: 1100, discountYen: 100, taxRate: 10 },
          { label: "確定した店販", quantity: 2, unitPriceYen: 600, discountYen: 0, taxRate: 8 }], payments: [] }));
      return prisma.cashCheckout.create({ data: { ...scope, reservationId: reservation.id, status, version: 3,
        legacyPaymentStatus: "UNPAID", finalizedAt: status === "DRAFT" ? null : new Date("2026-11-01T03:00:00.000Z"),
        finalizedByUserId: status === "DRAFT" ? null : owner.id, createdByUserId: owner.id, createRequestId: randomUUID(),
        notes: "PRIVATE-CHECKOUT-NOTES", reservationSnapshot: { customerName: "確定時のお客様", salonName: "確定時の店舗名",
          serviceName: "確定時のメニュー", startsAt: startsAt.toISOString(), timezone: "Asia/Tokyo",
          customerId: customer.id, staffName: "PRIVATE-STAFF", memo: "PRIVATE-RESERVATION-MEMO" },
        subtotalYen: totals.subtotalYen, discountYen: totals.discountYen, pointsDiscountYen: totals.pointsDiscountYen,
        taxYen: totals.taxYen, totalYen: totals.totalYen, cashYen: totals.totalYen, taxBreakdown: totals.taxBreakdown,
        items: { create: totals.items }, payments: { create: totals.totalYen > 0
          ? [{ method: "CASH", amountYen: totals.totalYen, reference: "PRIVATE-PAYMENT-REFERENCE" }] : [] }
      } });
    }
    const finalized = await checkout(), draft = await checkout("DRAFT"), reversed = await checkout("REVERSED");
    const base = (id = finalized.id) => `/api/cash/checkouts/${id}/receipt-prints`;
    const admin = "/api/admin/receipt-printer";
    const input = (extra: Record<string, unknown> = {}) => ({ requestId: randomUUID(), version: finalized.version,
      recipientName: "領収 太郎", description: "施術代として", ...extra });
    async function call(method: Method, url: string, payload?: unknown, headers: Record<string, string> = owner.headers()) {
      return server.inject({ method, url, headers, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
    }
    async function good<T>(method: Method, url: string, payload?: unknown, headers = owner.headers(), status = 200): Promise<T> {
      const response = await call(method, url, payload, headers);
      assert.equal(response.statusCode, status, `${method} ${url}: ${response.body}`);
      assert.equal(response.headers["cache-control"], "private, no-store");
      return response.json() as T;
    }
    let configured: Configuration;
    await t.test("settings and checkout permissions remain distinct and tenant/salon scoped", async () => {
      assert.equal((await call("GET", admin, undefined, {})).statusCode, 401);
      assert.equal((await good<Configuration>("GET", admin, undefined, settingsReader.headers())).printer, null);
      const initial = await good<History>("GET", base(), undefined, cashReader.headers());
      assert.equal(initial.printer, null); assert.deepEqual(initial.history, []);
      assert.equal(initial.defaultRecipientName, "確定時のお客様"); assert.equal(initial.defaultDescription, "施術代として");
      const settings = { name: "受付プリンター", enabled: true, paperWidth: 80 };
      for (const headers of [settingsReader.headers(), cashier.headers()]) {
        assert.equal((await call("PUT", admin, settings, headers)).statusCode, 403);
        assert.equal((await call("POST", `${admin}/credentials`, { version: 1 }, headers)).statusCode, 403);
      }
      for (const headers of [settingsReader.headers(), cashReader.headers()]) {
        assert.equal((await call("POST", base(), input(), headers)).statusCode, 403);
      }
      for (const headers of [owner.headers(otherSalon.id), foreignOwner.headers()]) {
        assert.equal((await call("GET", base(), undefined, headers)).statusCode, 404);
        assert.equal((await call("POST", base(), input(), headers)).statusCode, 404);
      }
      assert.equal((await call("GET", base(), undefined, cashier.headers(otherSalon.id))).statusCode, 403);
      configured = await good<Configuration>("PUT", admin, settings, settingsWriter.headers());
      assert.ok(configured.printer); assert.equal(configured.printer.name, settings.name);
      assert.equal(configured.printer.paperWidth, 80); assert.equal(configured.printer.enabled, true);
      assert.ok(configured.credentials); assert.equal(configured.credentials.username, configured.printer.id);
      assert.match(configured.credentials.password, /^[a-f0-9]{30}$/); assert.ok(configured.setup);
      assert.equal(configured.setup.printerId, configured.printer.id); assert.equal(configured.setup.pollIntervalSeconds, 5);
      assert.match(configured.setup.serverUrl, new RegExp(`/api/epson/printers/${configured.printer.id}$`));
      const persisted = await prisma.receiptPrinter.findUniqueOrThrow({ where: { id: configured.printer.id } });
      assert.equal(persisted.credentialHash, createHash("sha256").update(configured.credentials.password).digest("hex"));
      assert.notEqual(persisted.credentialHash, configured.credentials.password);
      const read = await good<Configuration>("GET", admin, undefined, settingsReader.headers());
      assert.equal(read.credentials, undefined);
      assert.doesNotMatch(JSON.stringify(read), /password|credentialHash|digestHa1|secretHash|passwordHash/);
      assert.equal((await good<Configuration>("GET", admin, undefined, owner.headers(otherSalon.id))).printer, null);
      assert.equal((await good<Configuration>("GET", admin, undefined, foreignOwner.headers())).printer, null);
    });

    await t.test("invalid input, stale versions and nonfinalized sales do not enqueue", async () => {
      for (const change of [{ recipientName: "" }, { recipientName: "宛名\n別行" }, { description: "" },
        { description: "説明\u0000" }, { version: 0 }, { version: 1.5 }, { requestId: "invalid" }]) {
        assert.equal((await call("POST", base(), input(change))).statusCode, 400);
      }
      assert.equal((await call("POST", base(), input({ version: finalized.version - 1 }))).statusCode, 409);
      for (const unavailable of [draft, reversed]) {
        assert.equal((await call("POST", base(unavailable.id), input({ version: unavailable.version }))).statusCode, 409);
      }
      assert.deepEqual((await good<History>("GET", base())).history, []);
    });

    let requested: ReturnType<typeof input>, queued: PrintJob;
    await t.test("concurrent retries create one immutable receipt and reject changed request content", async () => {
      requested = input();
      const responses = await Promise.all([call("POST", base(), requested, cashier.headers()), call("POST", base(), requested, cashier.headers())]);
      assert.deepEqual(responses.map((response) => response.statusCode), [202, 202], responses.map((response) => response.body).join("\n"));
      assert.deepEqual(responses[0].json(), responses[1].json()); queued = responses[0].json();
      assert.equal(queued.status, "PENDING"); assert.equal(queued.kind, "RECEIPT");
      assert.equal(queued.recipientName, requested.recipientName); assert.equal(queued.description, requested.description);
      assert.equal(queued.dispatchedAt, null); assert.equal(queued.completedAt, null); assert.equal(queued.errorCode, null);
      const stored = await prisma.receiptPrintJob.findUniqueOrThrow({ where: { id: queued.id } });
      assert.equal(await prisma.receiptPrintJob.count({ where: { ...scope, requestId: requested.requestId } }), 1);
      assert.match(stored.payloadXml, /確定した施術/); assert.match(stored.payloadXml, /確定時の店舗名/);
      assert.doesNotMatch(stored.payloadXml, /PRIVATE-|現在の店舗名|現在の顧客名|現在のメニュー/);
      for (const change of [{ recipientName: "別のお客様" }, { description: "別の但し書き" }, { version: 99 }]) {
        assert.equal((await call("POST", base(), { ...requested, ...change })).statusCode, 409);
      }
      await prisma.salon.update({ where: { id: salon.id }, data: { name: "変更後の店舗" } });
      await prisma.customer.update({ where: { id: customer.id }, data: { name: "変更後の顧客" } });
      await prisma.salonSettings.update({ where: { tenantId_salonId: scope }, data: { receiptIssuerName: "変更後の事業者" } });
      assert.deepEqual(await good<PrintJob>("POST", base(), requested, owner.headers(), 202), queued);
      assert.equal((await prisma.receiptPrintJob.findUniqueOrThrow({ where: { id: queued.id } })).payloadXml, stored.payloadXml);
      const history = await good<History>("GET", base(), undefined, cashReader.headers());
      assert.deepEqual(history.history, [queued]);
      assert.doesNotMatch(JSON.stringify(history), /PRIVATE-|変更後|requestHash|password|payload|eposXml/);
      await prisma.salonSettings.update({ where: { tenantId_salonId: scope }, data: { receiptIssuerName: "株式会社サンプル" } });
    });

    await t.test("only pending jobs can be cancelled and only within their original checkout scope", async () => {
      assert.equal((await call("PATCH", `${base()}/${queued.id}`, { action: "cancel" }, cashReader.headers())).statusCode, 403);
      for (const headers of [owner.headers(otherSalon.id), foreignOwner.headers()]) {
        assert.equal((await call("PATCH", `${base()}/${queued.id}`, { action: "cancel" }, headers)).statusCode, 404);
      }
      assert.equal((await call("PATCH", `${base(draft.id)}/${queued.id}`, { action: "cancel" })).statusCode, 404);
      const cancelled = await good<PrintJob>("PATCH", `${base()}/${queued.id}`, { action: "cancel" }, cashier.headers());
      assert.equal(cancelled.status, "CANCELLED"); assert.ok(cancelled.completedAt);
      assert.equal((await good<History>("GET", base())).history[0].status, "CANCELLED");
      assert.equal((await good<PrintJob>("POST", base(), requested, owner.headers(), 202)).id, queued.id);
    });

    await t.test("different request IDs cannot queue concurrent physical copies of one checkout", async () => {
      const requests = [input(), input()];
      const responses = await Promise.all(requests.map((request) => call("POST", base(), request, cashier.headers())));
      assert.deepEqual(responses.map((response) => response.statusCode).sort(), [202, 409], responses.map((response) => response.body).join("\n"));
      const accepted = responses.find((response) => response.statusCode === 202)!.json() as PrintJob;
      assert.equal(await prisma.receiptPrintJob.count({ where: { ...scope, checkoutId: finalized.id, status: "PENDING" } }), 1);
      assert.equal((await call("POST", base(), input())).statusCode, 409);
      await good<PrintJob>("PATCH", `${base()}/${accepted.id}`, { action: "cancel" }, cashier.headers());
    });

    const machineUrl = () => `/api/epson/printers/${configured.printer!.id}`;
    function machineAuthorization(credentials = configured.credentials!) {
      return `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64")}`;
    }
    async function machine(form: Record<string, string>, authorization = machineAuthorization(), url = machineUrl()) {
      return server.inject({ method: "POST", url, headers: { "content-type": "application/x-www-form-urlencoded", authorization },
        payload: new URLSearchParams(form).toString() });
    }
    const poll = () => machine({ ConnectionType: "GetRequest", ID: configured.printer!.id, Name: "EPSON-FIXTURE" });
    function responseXml(jobId: string, success = true, code = "") {
      return `<?xml version="1.0" encoding="utf-8"?><PrintResponseInfo Version="2.00"><ePOSPrint><Parameter><devid>local_printer</devid><printjobid>${jobId}</printjobid></Parameter><PrintResponse><response xmlns="http://www.epson-pos.com/schemas/2011/03/epos-print" success="${success}" code="${code}" status="251854870" battery="0"/></PrintResponse></ePOSPrint></PrintResponseInfo>`;
    }
    const report = (jobId: string, success = true, code = "") => machine({ ConnectionType: "SetResponse", ID: configured.printer!.id,
      ResponseFile: responseXml(jobId, success, code) });
    async function enqueue(checkoutId = finalized.id) {
      return good<PrintJob>("POST", base(checkoutId), input(), cashier.headers(), 202);
    }

    await t.test("machine credentials are independent from user sessions and rotation invalidates the old password", async () => {
      assert.equal((await machine({ ConnectionType: "GetRequest", ID: configured.printer!.id }, "")).statusCode, 401);
      assert.equal((await machine({ ConnectionType: "GetRequest", ID: configured.printer!.id }, owner.headers().authorization)).statusCode, 401);
      assert.equal((await machine({ ConnectionType: "GetRequest", ID: configured.printer!.id }, machineAuthorization({ username: configured.printer!.id, password: "wrong" }))).statusCode, 401);
      assert.equal((await machine({ ConnectionType: "Unknown", ID: configured.printer!.id })).statusCode, 400);
      assert.equal((await machine({ ConnectionType: "GetRequest", ID: "different-printer" })).statusCode, 400);
      const old = configured.credentials!;
      const rotated = await good<Configuration>("POST", `${admin}/credentials`, { version: configured.printer!.version }, settingsWriter.headers());
      assert.ok(rotated.credentials); assert.notEqual(rotated.credentials.password, old.password);
      configured = rotated;
      assert.equal((await machine({ ConnectionType: "GetRequest", ID: configured.printer!.id }, machineAuthorization(old))).statusCode, 401);
      const idle = await poll(); assert.equal(idle.statusCode, 200, idle.body); assert.equal(idle.body, "");
      const current = await good<Configuration>("GET", admin, undefined, settingsReader.headers());
      assert.ok(current.printer!.lastSeenAt); assert.equal(current.credentials, undefined);
    });

    await t.test("Epson HTTP Digest polls and result callbacks reject nonce replay and mismatched request targets", async () => {
      const unauthorized = await machine({ ConnectionType: "GetRequest", ID: configured.printer!.id }, "");
      assert.equal(unauthorized.statusCode, 401);
      const challenge = String(unauthorized.headers["www-authenticate"]);
      assert.match(challenge, /^Digest /i);
      const parameters = Object.fromEntries([...challenge.slice(7).matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]+))/g)]
        .map((match) => [match[1], match[2] ?? match[3]]));
      assert.ok(parameters.realm); assert.ok(parameters.nonce); assert.ok(parameters.qop.split(",").includes("auth"));
      assert.ok(parameters.algorithm === undefined || parameters.algorithm.toUpperCase() === "MD5");
      const cnonce = randomUUID().replaceAll("-", "");
      const md5 = (value: string) => createHash("md5").update(value).digest("hex");
      // Compute the client response independently from the production verifier.
      const digest = (sequence: number, uri = machineUrl(), invalidResponse = false) => {
        const { username, password } = configured.credentials!;
        const nc = sequence.toString(16).padStart(8, "0");
        const ha1 = md5(`${username}:${parameters.realm}:${password}`), ha2 = md5(`POST:${uri}`);
        const response = invalidResponse ? "0".repeat(32) : md5(`${ha1}:${parameters.nonce}:${nc}:${cnonce}:auth:${ha2}`);
        return `Digest username="${username}", realm="${parameters.realm}", nonce="${parameters.nonce}", uri="${uri}", algorithm=MD5, response="${response}", qop=auth, nc=${nc}, cnonce="${cnonce}"${parameters.opaque ? `, opaque="${parameters.opaque}"` : ""}`;
      };
      const first = await enqueue();
      const firstPoll = await machine({ ConnectionType: "GetRequest", ID: configured.printer!.id }, digest(1));
      assert.equal(firstPoll.statusCode, 200, firstPoll.body); assert.ok(firstPoll.body.includes(first.id));
      const firstResult = await machine({ ConnectionType: "SetResponse", ID: configured.printer!.id,
        ResponseFile: responseXml(first.id) }, digest(2));
      assert.equal(firstResult.statusCode, 200, firstResult.body);
      assert.equal((await prisma.receiptPrintJob.findUniqueOrThrow({ where: { id: first.id } })).status, "PRINTED");
      const second = await enqueue();
      for (const authorization of [digest(2), digest(3, machineUrl(), true), digest(3, `${machineUrl()}/different`)]) {
        const rejected = await machine({ ConnectionType: "GetRequest", ID: configured.printer!.id }, authorization);
        assert.equal(rejected.statusCode, 401, rejected.body);
        assert.equal((await prisma.receiptPrintJob.findUniqueOrThrow({ where: { id: second.id } })).status, "PENDING");
      }
      const secondPoll = await machine({ ConnectionType: "GetRequest", ID: configured.printer!.id }, digest(3));
      assert.equal(secondPoll.statusCode, 200, secondPoll.body); assert.ok(secondPoll.body.includes(second.id));
      const secondResult = await machine({ ConnectionType: "SetResponse", ID: configured.printer!.id,
        ResponseFile: responseXml(second.id) }, digest(4));
      assert.equal(secondResult.statusCode, 200, secondResult.body);
      assert.equal((await prisma.receiptPrintJob.findUniqueOrThrow({ where: { id: second.id } })).status, "PRINTED");
      const durableSession = await prisma.receiptPrinterDigestSession.findFirst({
        where: { printerId: configured.printer!.id, lastNonceCount: 4n }
      });
      assert.ok(durableSession, "Nonce replay protection must be persisted in PostgreSQL");
      assert.notEqual(durableSession.nonceHash, parameters.nonce);
    });

    await t.test("Epson authentication probes receive Digest challenges before body parsing and never dispatch jobs", async () => {
      const job = await enqueue();
      const dummy = await server.inject({ method: "POST", url: machineUrl(), headers: { "content-type": "application/octet-stream" },
        payload: "EPSON authentication probe" });
      assert.equal(dummy.statusCode, 401, dummy.body);
      assert.match(String(dummy.headers["www-authenticate"]), /^Digest /i);
      for (const method of ["GET", "HEAD"] as const) {
        const unauthenticated = await server.inject({ method, url: machineUrl() });
        assert.equal(unauthenticated.statusCode, 401, `${method}: ${unauthenticated.body}`);
        assert.match(String(unauthenticated.headers["www-authenticate"]), /^Digest /i);
        const authenticated = await server.inject({ method, url: machineUrl(), headers: { authorization: machineAuthorization() } });
        assert.equal(authenticated.statusCode, 200, `${method}: ${authenticated.body}`); assert.equal(authenticated.body, "");
        assert.equal((await prisma.receiptPrintJob.findUniqueOrThrow({ where: { id: job.id } })).status, "PENDING");
      }
      const actualPoll = await poll(); assert.equal(actualPoll.statusCode, 200, actualPoll.body); assert.ok(actualPoll.body.includes(job.id));
      assert.equal((await report(job.id)).statusCode, 200);
    });

    await t.test("concurrent printer polls claim one job and callbacks cannot rewrite a terminal result", async () => {
      const job = await enqueue();
      const responses = await Promise.all([poll(), poll()]);
      assert.deepEqual(responses.map((response) => response.statusCode), [200, 200], responses.map((response) => response.body).join("\n"));
      const nonempty = responses.filter((response) => response.body !== "");
      assert.equal(nonempty.length, 1, "A receipt may be handed to the physical printer only once");
      assert.match(nonempty[0].headers["content-type"] ?? "", /xml/);
      assert.match(nonempty[0].body, /<PrintRequestInfo Version="2\.00">/);
      assert.match(nonempty[0].body, new RegExp(`<printjobid>${job.id}</printjobid>`));
      assert.match(nonempty[0].body, /<devid>local_printer<\/devid>/);
      assert.match(nonempty[0].body, /<epos-print xmlns="http:\/\/www\.epson-pos\.com\/schemas\/2011\/03\/epos-print">/);
      assert.doesNotMatch(nonempty[0].body, /PRIVATE-|SOAP|Envelope/);
      assert.equal((await poll()).body, "");
      const dispatched = await prisma.receiptPrintJob.findUniqueOrThrow({ where: { id: job.id } });
      assert.equal(dispatched.status, "DISPATCHED"); assert.ok(dispatched.dispatchedAt);
      assert.equal((await call("PATCH", `${base()}/${job.id}`, { action: "cancel" })).statusCode, 409);
      const malformed = await machine({ ConnectionType: "SetResponse", ID: configured.printer!.id,
        ResponseFile: `<!DOCTYPE x [<!ENTITY private SYSTEM "file:///etc/passwd">]>${responseXml(job.id)}` });
      assert.equal(malformed.statusCode, 400);
      assert.equal((await prisma.receiptPrintJob.findUniqueOrThrow({ where: { id: job.id } })).status, "DISPATCHED");
      const completed = await report(job.id); assert.equal(completed.statusCode, 200, completed.body); assert.equal(completed.body, "");
      const printed = await prisma.receiptPrintJob.findUniqueOrThrow({ where: { id: job.id } });
      assert.equal(printed.status, "PRINTED"); assert.ok(printed.completedAt); assert.equal(printed.errorCode, null);
      assert.equal((await report(job.id)).statusCode, 200);
      assert.equal((await report(job.id, false, "EPTR_PAPER_EMPTY")).statusCode, 200);
      const duplicate = await prisma.receiptPrintJob.findUniqueOrThrow({ where: { id: job.id } });
      assert.equal(duplicate.status, "PRINTED"); assert.equal(duplicate.completedAt!.getTime(), printed.completedAt!.getTime());
      assert.equal((await poll()).body, "");
    });

    await t.test("another printer cannot acknowledge a job and printer failures are not automatically reprinted", async () => {
      const foreign = await good<Configuration>("PUT", admin, { name: "他社プリンター", enabled: true, paperWidth: 58 }, foreignOwner.headers());
      const job = await enqueue(); assert.ok((await poll()).body.includes(job.id));
      await machine({ ConnectionType: "SetResponse", ID: foreign.printer!.id, ResponseFile: responseXml(job.id) },
        machineAuthorization(foreign.credentials!), `/api/epson/printers/${foreign.printer!.id}`);
      assert.equal((await prisma.receiptPrintJob.findUniqueOrThrow({ where: { id: job.id } })).status, "DISPATCHED");
      const failed = await report(job.id, false, "EPTR_PAPER_EMPTY"); assert.equal(failed.statusCode, 200, failed.body);
      const persisted = await prisma.receiptPrintJob.findUniqueOrThrow({ where: { id: job.id } });
      assert.equal(persisted.status, "FAILED"); assert.equal(persisted.errorCode, "EPTR_PAPER_EMPTY"); assert.ok(persisted.completedAt);
      assert.equal((await poll()).body, "");
    });

    await t.test("lost acknowledgements become unknown without dispatching the same receipt again", async () => {
      const job = await enqueue(); assert.ok((await poll()).body.includes(job.id));
      await prisma.receiptPrintJob.update({ where: { id: job.id }, data: { dispatchedAt: new Date(Date.now() - 180_000) } });
      const idle = await poll(); assert.equal(idle.statusCode, 200, idle.body); assert.equal(idle.body, "");
      assert.equal((await prisma.receiptPrintJob.findUniqueOrThrow({ where: { id: job.id } })).status, "UNKNOWN");
      assert.equal((await report(job.id)).statusCode, 200);
      assert.equal((await prisma.receiptPrintJob.findUniqueOrThrow({ where: { id: job.id } })).status, "PRINTED");
      assert.equal((await poll()).body, "");
    });

    await t.test("reversing a queued checkout prevents stale receipts from reaching the printer", async () => {
      const checkoutToReverse = await checkout();
      const job = await enqueue(checkoutToReverse.id);
      await prisma.cashCheckout.update({ where: { id: checkoutToReverse.id }, data: { status: "REVERSED", version: { increment: 1 } } });
      const idle = await poll(); assert.equal(idle.statusCode, 200, idle.body); assert.equal(idle.body, "");
      const cancelled = await prisma.receiptPrintJob.findUniqueOrThrow({ where: { id: job.id } });
      assert.equal(cancelled.status, "CANCELLED"); assert.ok(cancelled.completedAt);
      assert.equal((await call("POST", base(checkoutToReverse.id), input({ version: 4 }))).statusCode, 409);
    });

    await t.test("rotating device credentials cancels pending work and preserves uncertain physical delivery", async () => {
      const anotherCheckout = await checkout();
      const dispatched = await enqueue(), pending = await enqueue(anotherCheckout.id);
      assert.ok((await poll()).body.includes(dispatched.id));
      const current = (await good<Configuration>("GET", admin)).printer!;
      assert.equal((await call("POST", `${admin}/credentials`, { version: current.version - 1 }, settingsWriter.headers())).statusCode, 409);
      const old = configured.credentials!;
      configured = await good<Configuration>("POST", `${admin}/credentials`, { version: current.version }, settingsWriter.headers());
      assert.notEqual(configured.credentials!.password, old.password);
      assert.equal((await machine({ ConnectionType: "GetRequest", ID: configured.printer!.id }, machineAuthorization(old))).statusCode, 401);
      assert.equal((await prisma.receiptPrintJob.findUniqueOrThrow({ where: { id: dispatched.id } })).status, "UNKNOWN");
      assert.equal((await prisma.receiptPrintJob.findUniqueOrThrow({ where: { id: pending.id } })).status, "CANCELLED");
      const idle = await poll(); assert.equal(idle.statusCode, 200, idle.body); assert.equal(idle.body, "");
      // A delayed callback authenticated with the new credential can still
      // settle the previously uncertain job without dispatching it again.
      assert.equal((await report(dispatched.id)).statusCode, 200);
      assert.equal((await prisma.receiptPrintJob.findUniqueOrThrow({ where: { id: dispatched.id } })).status, "PRINTED");
    });

    await t.test("disabling a printer cancels queued work and new tests require settings.write", async () => {
      assert.equal((await call("POST", `${admin}/test`, { requestId: randomUUID() }, cashier.headers())).statusCode, 403);
      const testInput = { requestId: randomUUID() };
      const testJob = await good<PrintJob>("POST", `${admin}/test`, testInput, settingsWriter.headers(), 202);
      assert.equal(testJob.kind, "TEST"); assert.equal(testJob.status, "PENDING");
      assert.deepEqual(await good<PrintJob>("POST", `${admin}/test`, testInput, settingsWriter.headers(), 202), testJob);
      const current = (await good<Configuration>("GET", admin)).printer!;
      assert.equal((await call("PUT", admin, { name: current.name, enabled: false, paperWidth: 80, version: current.version - 1 })).statusCode, 409);
      for (const invalid of [{ name: "" }, { paperWidth: 42 }]) {
        assert.equal((await call("PUT", admin, { name: current.name, enabled: true, paperWidth: 80, version: current.version, ...invalid })).statusCode, 400);
      }
      const disabled = await good<Configuration>("PUT", admin, { name: current.name, enabled: false, paperWidth: 80, version: current.version }, settingsWriter.headers());
      configured.printer = disabled.printer;
      assert.equal(disabled.credentials, undefined); assert.equal(disabled.printer!.enabled, false);
      assert.equal((await prisma.receiptPrintJob.findUniqueOrThrow({ where: { id: testJob.id } })).status, "CANCELLED");
      assert.equal((await call("POST", base(), input())).statusCode, 409);
      assert.equal((await call("POST", `${admin}/test`, { requestId: randomUUID() }, settingsWriter.headers())).statusCode, 409);
      const idle = await poll(); assert.equal(idle.statusCode, 200, idle.body); assert.equal(idle.body, "");
    });
  } finally {
    await server.close(); auth.mock.restore();
    if (tenantIds.length) {
      const where = { tenantId: { in: tenantIds } };
      await prisma.receiptPrintJob.deleteMany({ where });
      await prisma.receiptPrinterDigestSession.deleteMany({ where: { printer: { tenantId: { in: tenantIds } } } });
      await prisma.receiptPrinter.deleteMany({ where });
      await prisma.cashCheckoutItem.deleteMany({ where });
      await prisma.cashPaymentAllocation.deleteMany({ where });
      await prisma.cashCheckout.deleteMany({ where });
      await prisma.reservation.deleteMany({ where });
      await prisma.customer.deleteMany({ where });
      await prisma.service.deleteMany({ where });
      await prisma.salon.deleteMany({ where });
      await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    }
    if (userIds.length) await prisma.appUser.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  }
});
