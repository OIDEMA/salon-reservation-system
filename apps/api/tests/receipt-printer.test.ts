import assert from "node:assert/strict";
import test from "node:test";
import { createPrinterCredential, printerServerUrl, printerSettingsSchema, receiptPrintInputSchema,
  verifyPrinterAuthorization } from "../src/receipt-printer.js";

const printerId = "c" + "1".repeat(24);
test("device credentials require the generated password and matching printer; no browser token is accepted", () => {
  const first = createPrinterCredential(), second = createPrinterCredential();
  const auth = (username: string, password: string) => `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
  assert.notEqual(first.password, second.password);
  assert.equal(verifyPrinterAuthorization(auth(printerId, first.password), printerId, first.hash), true);
  for (const input of [undefined, "Bearer user-session", "Basic !!!", "Basic Zm9v", auth(printerId, second.password), auth("another-printer", first.password)]) {
    assert.equal(verifyPrinterAuthorization(input, printerId, first.hash), false);
  }
  assert.equal(verifyPrinterAuthorization(auth(printerId, first.password), printerId, "invalid-hash"), false);
});

test("setup URL uses a configured secure origin without secrets or request headers", () => {
  const previous = process.env.RECEIPT_PRINTER_PUBLIC_BASE_URL;
  try {
    process.env.RECEIPT_PRINTER_PUBLIC_BASE_URL = "https://printer.example.test";
    assert.equal(printerServerUrl(printerId), `https://printer.example.test/api/epson/printers/${printerId}`);
    for (const invalid of ["http://external.example.test", "https://user:password@example.test", "https://example.test/path", "https://example.test?secret=x", "https://example.test#secret"]) {
      process.env.RECEIPT_PRINTER_PUBLIC_BASE_URL = invalid;
      assert.throws(() => printerServerUrl(printerId));
    }
  } finally {
    if (previous === undefined) delete process.env.RECEIPT_PRINTER_PUBLIC_BASE_URL;
    else process.env.RECEIPT_PRINTER_PUBLIC_BASE_URL = previous;
  }
});

test("only supported paper widths and customer-facing single-line receipt input are accepted", () => {
  assert.ok(printerSettingsSchema.safeParse({ name: "レジ", paperWidth: 80, enabled: true }).success);
  assert.equal(printerSettingsSchema.safeParse({ name: "レジ", paperWidth: 76, enabled: true }).success, false);
  const valid = { requestId: "ac4132d4-233c-49b4-929c-f5784b358be9", version: 1, recipientName: "お客様", description: "施術代として" };
  assert.ok(receiptPrintInputSchema.safeParse(valid).success);
  assert.equal(receiptPrintInputSchema.safeParse({ ...valid, notes: "internal" }).success, false);
  assert.equal(receiptPrintInputSchema.safeParse({ ...valid, description: "施術\nESC" }).success, false);
});
