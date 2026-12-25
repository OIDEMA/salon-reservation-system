import assert from "node:assert/strict";
import test from "node:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ReceiptPrinter, ReceiptPrintHistory } from "../src/components/receipt-printer";
import { ReceiptPrinterSettingsPanel } from "../src/components/receipt-printer-settings";
import { TenantProvider } from "../src/components/tenant-provider";
import type { CashCheckout } from "../src/components/cash-types";
import { cancelReceiptPrint, createReceiptPrintAttempt, hasOutstandingReceiptPrint, hasUncertainReceiptPrint, isDefinitivePrinterRejection, loadReceiptPrinter, loadReceiptPrints, parseReceiptPrintContext, parseReceiptPrinterSettings, ReceiptPrinterRequestError, rotateReceiptPrinterCredentials, saveReceiptPrinter, sendReceiptPrint, testReceiptPrinter, type ReceiptPrintContext, type ReceiptPrintJob, type ReceiptPrinterSettings } from "../src/lib/receipt-printer";

const checkout: CashCheckout = {
  id: "checkout-test", reservationId: "reservation-test", status: "FINALIZED", version: 2,
  reservationSnapshot: { customerName: "領収書のお客様", serviceName: "施術", staffName: "担当", salonName: "店舗", startsAt: "2026-10-23T01:00:00Z" },
  items: [{ label: "施術", quantity: 1, unitPriceYen: 5500, discountYen: 0, taxRate: 10 }], payments: [{ method: "CASH", amountYen: 5500, reference: "" }],
  legacyPaymentStatus: "UNPAID", legacyPaidAcknowledged: false, subtotalYen: 5500, discountYen: 0, taxYen: 500, totalYen: 5500, cashYen: 5500, notes: "",
  taxBreakdown: [{ taxRate: 10, taxableTotalYen: 5500, taxYen: 500 }], finalizedAt: "2026-10-23T01:00:00Z", reversedAt: null, reversalReason: null
};
const printer = { id: "printer-1", name: "受付<script>プリンター</script>", paperWidth: 80 as const, enabled: true, version: 1, lastSeenAt: null };
const record: ReceiptPrintJob = { id: "job-1", status: "PENDING", kind: "RECEIPT", createdAt: "2026-11-01T01:00:00Z", dispatchedAt: null, completedAt: null, errorCode: null, recipientName: "お客様<script>宛名</script>", description: "施術代として" };
const context: ReceiptPrintContext = { printer, history: [], defaultRecipientName: "お客様", defaultDescription: "施術代として" };
const settings: ReceiptPrinterSettings = { printer, setup: { serverUrl: "https://salon.example.test/api/epson/printers/printer-1", printerId: "printer-1", pollIntervalSeconds: 5 } };
function render(children: ReactNode, permissions: string[]) {
  return renderToStaticMarkup(createElement(TenantProvider, { tenantSlug: "salon-test", memberships: [{ role: "STAFF", permissions, tenant: { id: "tenant-test", slug: "salon-test", name: "店舗", salons: [{ id: "salon-test", name: "店舗" }] } }], children }));
}

test("paper receipts require checkout.read; checkout.write and a finalized checkout permit printing without an email field", () => {
  assert.equal(render(createElement(ReceiptPrinter, { checkout, initialData: context }), ["checkout.write"]), "");
  const readonly = render(createElement(ReceiptPrinter, { checkout, initialData: context }), ["checkout.read"]);
  assert.match(readonly, /レシート印刷履歴/); assert.doesNotMatch(readonly, /type="submit"/);
  for (const status of ["DRAFT", "REVERSED"] as const) {
    const html = render(createElement(ReceiptPrinter, { checkout: { ...checkout, status }, initialData: context }), ["checkout.read", "checkout.write"]);
    assert.doesNotMatch(html, /type="submit"/);
  }
  const html = render(createElement(ReceiptPrinter, { checkout, initialData: context }), ["checkout.read", "checkout.write"]);
  assert.match(html, /レシート印刷を依頼/); assert.match(html, /value="お客様"/); assert.doesNotMatch(html, /type="email"/);
  assert.match(html, /受付&lt;script&gt;プリンター&lt;\/script&gt;/); assert.doesNotMatch(html, /<script>/);
});

test("unknown results require an explicit paper check; pending or dispatched jobs block creating another receipt", () => {
  const permissions = ["checkout.read", "checkout.write"];
  const unknown = render(createElement(ReceiptPrinter, { checkout, initialData: { ...context, history: [{ ...record, status: "UNKNOWN" }] } }), permissions);
  assert.match(unknown, /結果不明の依頼について用紙を確認/); assert.match(unknown, /type="submit" disabled=""/);
  assert.match(unknown, /自動では再印刷しません/);
  for (const status of ["PENDING", "DISPATCHED"] as const) {
    const html = render(createElement(ReceiptPrinter, { checkout, initialData: { ...context, history: [{ ...record, status }] } }), permissions);
    assert.match(html, /処理中の印刷依頼があります/); assert.match(html, /type="submit" disabled=""/);
    assert.equal(hasOutstandingReceiptPrint([{ ...record, status }]), true);
  }
  assert.equal(hasOutstandingReceiptPrint([{ ...record, status: "UNKNOWN" }]), false);
  assert.equal(hasUncertainReceiptPrint([{ ...record, status: "UNKNOWN" }]), true);
});

test("only pending jobs expose cancellation, and readonly users cannot cancel", () => {
  const jobs = (["PENDING", "DISPATCHED", "PRINTED", "FAILED", "UNKNOWN", "CANCELLED"] as const).map((status) => ({ ...record, id: status, status }));
  const html = renderToStaticMarkup(createElement(ReceiptPrintHistory, { history: jobs, canCancel: true, onCancel() {} }));
  assert.equal((html.match(/この印刷依頼を中止/g) ?? []).length, 1);
  assert.match(html, /印刷された可能性があります/); assert.match(html, /プリンターから印刷完了の応答/);
  assert.match(html, /お客様&lt;script&gt;宛名&lt;\/script&gt;/); assert.doesNotMatch(html, /<script>/);
  assert.doesNotMatch(renderToStaticMarkup(createElement(ReceiptPrintHistory, { history: jobs, canCancel: false, onCancel() {} })), /この印刷依頼を中止/);
});

test("unconfigured and disabled printers cannot print and settings link needs settings.write", () => {
  for (const value of [null, { ...printer, enabled: false }]) {
    const html = render(createElement(ReceiptPrinter, { checkout, initialData: { ...context, printer: value } }), ["checkout.read", "checkout.write", "settings.write"]);
    assert.match(html, /プリンターを登録して/); assert.match(html, /プリンター設定へ/); assert.doesNotMatch(html, /type="submit"/);
  }
});

test("settings panel is permission-scoped and documents Epson WebConfig spooler and timing values without stored credentials", () => {
  assert.equal(render(createElement(ReceiptPrinterSettingsPanel, { initialData: settings }), ["settings.write"]), "");
  const readonly = render(createElement(ReceiptPrinterSettingsPanel, { initialData: settings }), ["settings.read"]);
  assert.match(readonly, /Server Direct Print/); assert.match(readonly, /スプーラー/); assert.match(readonly, /無効/); assert.match(readonly, /URL Encode/); assert.match(readonly, /ePOS-Print/); assert.match(readonly, /5 秒/);
  assert.match(readonly, /HTTP Digest/); assert.match(readonly, /maxLength="80"/);
  assert.doesNotMatch(readonly, /プリンター設定を保存|パスワードを再発行<\/button>/);
  const html = render(createElement(ReceiptPrinterSettingsPanel, { initialData: { ...settings, credentials: { username: "private-user", password: "private-password" } } }), ["settings.read", "settings.write"]);
  assert.match(html, /プリンター設定を保存/); assert.match(html, /テスト印刷を依頼/); assert.doesNotMatch(html, /private-user|private-password/);
  assert.equal((html.match(/<form\b/g) ?? []).length, 1);
});

test("ambiguous receipt retries preserve the same request UUID and immutable customer fields", async (t) => {
  const fields = { version: 2, recipientName: " お客様 ", description: " 施術代として " };
  const attempt = createReceiptPrintAttempt(fields, "same-request-id");
  fields.recipientName = "別のお客様";
  const requests: { url: string; init: RequestInit }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push({ url, init }); if (requests.length === 1) throw new TypeError("connection lost"); return Response.json(record, { status: 202 });
  });
  await assert.rejects(sendReceiptPrint("salon-test", "checkout/test", attempt), /connection lost/);
  assert.deepEqual(await sendReceiptPrint("salon-test", "checkout/test", attempt), record);
  assert.equal(requests[0].init.body, requests[1].init.body);
  assert.deepEqual(JSON.parse(String(requests[1].init.body)), { requestId: "same-request-id", version: 2, recipientName: "お客様", description: "施術代として" });
  assert.equal(requests[1].url, "/api/salon-test/backend/cash/checkouts/checkout%2Ftest/receipt-prints"); assert.ok(Object.isFrozen(attempt));
  for (const status of [400, 401, 403, 409, 422]) assert.equal(isDefinitivePrinterRejection(new ReceiptPrinterRequestError("rejected", status)), true);
  for (const status of [408, 425, 429, 500, 502]) assert.equal(isDefinitivePrinterRejection(new ReceiptPrinterRequestError("uncertain", status)), false);
});

test("printer endpoints use the active tenant, enforce response shape, and omit cached credentials", async (t) => {
  const calls: { url: string; init: RequestInit }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => { calls.push({ url, init }); return Response.json(url.includes("receipt-prints") ? init.method === "GET" ? context : record : url.endsWith("/test") ? record : settings); });
  const abort = new AbortController(); await loadReceiptPrints("salon-test", "checkout-test", abort.signal);
  await saveReceiptPrinter("salon-test", { name: "受付", paperWidth: 58, enabled: true, version: 1 });
  await rotateReceiptPrinterCredentials("salon-test", 1); await testReceiptPrinter("salon-test", "test-request"); await cancelReceiptPrint("salon-test", "checkout-test", "job/test");
  assert.equal(calls[0].init.signal, abort.signal); assert.equal(calls[0].init.cache, "no-store");
  assert.equal(calls[1].init.method, "PUT"); assert.deepEqual(JSON.parse(String(calls[2].init.body)), { version: 1 });
  assert.equal(calls[4].url, "/api/salon-test/backend/cash/checkouts/checkout-test/receipt-prints/job%2Ftest");
  assert.deepEqual(JSON.parse(String(calls[4].init.body)), { action: "cancel" });
  assert.throws(() => parseReceiptPrintContext({ ...context, history: [{ ...record, status: "SUCCESS" }] }), ReceiptPrinterRequestError);
  assert.throws(() => parseReceiptPrintContext({ ...context, printer: { ...printer, paperWidth: 90 } }), ReceiptPrinterRequestError);
  assert.throws(() => parseReceiptPrinterSettings({ ...settings, setup: { ...settings.setup, serverUrl: "https://user:password@example.test/" } }), ReceiptPrinterRequestError);
  assert.throws(() => parseReceiptPrinterSettings({ ...settings, setup: { ...settings.setup, serverUrl: "https://example.test/?password=secret" } }), ReceiptPrinterRequestError);
});

test("only printer registration and rotation expose credentials for the configured device", async (t) => {
  const credentials = { username: printer.id, password: "one-time-test-value" };
  const issued = { ...settings, credentials };
  t.mock.method(globalThis, "fetch", async () => Response.json(issued));
  assert.deepEqual(await loadReceiptPrinter("salon-test"), settings);
  assert.deepEqual(await rotateReceiptPrinterCredentials("salon-test", 1), issued);
  assert.deepEqual(await saveReceiptPrinter("salon-test", { name: printer.name, paperWidth: 80, enabled: true }), issued);
  for (const invalid of [
    { ...issued, setup: null },
    { ...issued, printer: { ...printer, id: "other-printer" } },
    { ...issued, credentials: { ...credentials, username: "other-printer" } }
  ]) {
    assert.throws(() => parseReceiptPrinterSettings(invalid), ReceiptPrinterRequestError);
  }
});
