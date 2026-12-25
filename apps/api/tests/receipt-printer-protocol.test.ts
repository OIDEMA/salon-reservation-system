import assert from "node:assert/strict";
import test from "node:test";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { type ReceiptSnapshot } from "../src/receipt-email.js";
import { CashError } from "../src/cash-domain.js";
import { buildEpsonSdpEmptyResponse, buildEpsonSdpResponse, EPSON_PRINT_NAMESPACE, EPSON_SDP_MAX_REQUEST_BYTES,
  escapeEpsonXml, parseEpsonSdpRequest, renderEpsonReceipt, renderEpsonTestReceipt } from "../src/receipt-printer-protocol.js";

const printerId = "cm2printer1234567890123456";
const jobId = "cm2printjob123456789012345";
const resultXml = (success = true, code = "") => `<?xml version="1.0" encoding="utf-8"?><PrintResponseInfo Version="2.00"><ePOSPrint><Parameter><devid>local_printer</devid><printjobid>${jobId}</printjobid></Parameter><PrintResponse><response xmlns="${EPSON_PRINT_NAMESPACE}" success="${success}" code="${code}" status="251854870" battery="0"/></PrintResponse></ePOSPrint></PrintResponseInfo>`;
const form = (xml: string) => new URLSearchParams({ ConnectionType: "SetResponse", ID: printerId, ResponseFile: xml }).toString();
const invalid = (error: unknown) => error instanceof CashError && error.code === "PRINTER_PROTOCOL_INVALID";

function snapshot(): ReceiptSnapshot {
  return { receiptNumber: "02c439b7-8b92-4f50-9697-b4a4d936c923", issuerName: "テストサロン 高松店", paidAt: "2026-10-23T01:23:45.000Z",
    treatmentAt: "2026-10-23T00:00:00.000Z", timezone: "Asia/Tokyo", recipientName: "領収 太郎", description: "施術代として",
    subtotalYen: 1100, discountYen: 50, pointsDiscountYen: 50, taxYen: 90, totalYen: 1000,
    items: [{ label: "フェイシャル施術", quantity: 1, unitPriceYen: 1100, discountYen: 50, pointsDiscountYen: 50, taxRate: 10, taxYen: 90, totalYen: 1000 }],
    taxBreakdown: [{ taxRate: 10, taxableTotalYen: 1000, taxYen: 90 }], payments: [{ method: "CASH", amountYen: 1000 }] };
}

test("Epson SDP uses URL-encoded GetRequest and correlates the v2 result envelope by job ID", () => {
  assert.deepEqual(parseEpsonSdpRequest(`ConnectionType=GetRequest&ID=${printerId}&Name=EPSON123`), { type: "poll", printerId, printerName: "EPSON123" });
  assert.deepEqual(parseEpsonSdpRequest({ ConnectionType: "GetRequest", ID: printerId }), { type: "poll", printerId });
  assert.deepEqual(parseEpsonSdpRequest(form(resultXml())), { type: "result", printerId,
    results: [{ jobId, deviceId: "local_printer", success: true, code: "", status: 251854870 }] });
  const failure = parseEpsonSdpRequest(form(resultXml(false, "EPTR_COVER_OPEN")));
  assert.equal(failure.type, "result");
  if (failure.type === "result") assert.deepEqual(failure.results[0], { jobId, deviceId: "local_printer", success: false, code: "EPTR_COVER_OPEN", status: 251854870 });
});

test("the response is plain PrintRequestInfo v2 and an idle poll/result acknowledgement is empty", () => {
  const print = renderEpsonTestReceipt({ salonName: "テスト店舗", paperWidth: 80 });
  const xml = buildEpsonSdpResponse({ jobId, eposPrintXml: print });
  assert.equal(XMLValidator.validate(xml), true);
  const document = new XMLParser({ ignoreAttributes: false }).parse(xml);
  assert.equal(document.PrintRequestInfo["@_Version"], "2.00");
  assert.equal(document.PrintRequestInfo.ePOSPrint.Parameter.printjobid, jobId);
  assert.equal(document.PrintRequestInfo.ePOSPrint.Parameter.devid, "local_printer");
  assert.equal(document.PrintRequestInfo.ePOSPrint.Parameter.timeout, 60_000);
  assert.equal(document.PrintRequestInfo.ePOSPrint.PrintData["epos-print"]["@_xmlns"], EPSON_PRINT_NAMESPACE);
  assert.doesNotMatch(xml, /soap|Envelope/i);
  assert.equal(buildEpsonSdpEmptyResponse(), "");
  assert.throws(() => buildEpsonSdpResponse({ jobId: "02c439b7-8b92-4f50-9697-b4a4d936c923", eposPrintXml: print }), invalid);
  assert.throws(() => buildEpsonSdpResponse({ jobId, eposPrintXml: print, timeoutMs: 0 }), invalid);
  assert.throws(() => buildEpsonSdpResponse({ jobId, eposPrintXml: "<Envelope/>" }), invalid);
});

test("malformed, duplicate or oversized form fields are refused before any job acknowledgement", () => {
  for (const body of [null, [], "", `ConnectionType=GetRequest&ID=${printerId}&ID=other`,
    `ConnectionType=GetRequest&ID=${printerId}&ConnectionType=SetResponse`, `ConnectionType=GetRequest&ID=${printerId}&extra=yes`,
    `ConnectionType=GetRequest&ID=${printerId}&ResponseFile=`, `ConnectionType=GetRequest&ID=${printerId}&Name=%XX`,
    `ConnectionType=Unknown&ID=${printerId}`, { ConnectionType: "GetRequest", ID: [printerId] },
    `ConnectionType=GetRequest&ID=${"a".repeat(31)}`, `ConnectionType=GetRequest&ID=${printerId}&Name=${"a".repeat(EPSON_SDP_MAX_REQUEST_BYTES)}`]) {
    assert.throws(() => parseEpsonSdpRequest(body), invalid);
  }
});

test("DTD, entity, duplicate result, uncorrelated and malicious XML callbacks fail closed", () => {
  const good = resultXml();
  for (const xml of [
    good.replace("<PrintResponseInfo", '<!DOCTYPE x [<!ENTITY secret SYSTEM "file:///etc/passwd">]><PrintResponseInfo'),
    good.replace(jobId, "&secret;"), good.replace(jobId, "&#99;m2printjob123456789012345"),
    good.replace('Version="2.00"', 'Version="1.00"'), good.replace(jobId, ""), good.replace("local_printer", "other_printer"),
    good.replace(EPSON_PRINT_NAMESPACE, "https://attacker.invalid"), good.replace('success="true"', 'success="1"'),
    good.replace('status="251854870"', 'status="4294967296"'), good.replace('status="251854870"', 'status="NaN"'),
    good.replace('code=""', 'code="EPTR_OFF_LINE"'), good.replace("</PrintResponseInfo>", "<ePOSPrint/></PrintResponseInfo>"),
    good.replace("</PrintResponseInfo>", "<response success=\"true\"/></PrintResponseInfo>"),
    good.replace("<PrintResponse>", "<PrintResponse><response/>"), good.replace("</PrintResponseInfo>", ""),
    `<other>${good.replace(/^<\?xml[^?]+\?>/, "")}</other>`
  ]) assert.throws(() => parseEpsonSdpRequest(form(xml)), invalid);
});

test("receipt renders validated immutable financial details with optional invoice registration", () => {
  const receipt = snapshot();
  const xml = renderEpsonReceipt(receipt, 80);
  assert.equal(XMLValidator.validate(xml), true);
  for (const text of [receipt.issuerName, "領収 太郎 様", "2026/10/23 10:23", "フェイシャル施術", "￥1,100", "￥1,000", "￥90", "ポイント値引き", "現金"]) assert.ok(xml.includes(text), text);
  assert.doesNotMatch(xml, /登録番号|T1234567890123|再発行/);
  const registered = renderEpsonReceipt({ ...receipt, documentVersion: 1, issuerLegalName: "株式会社テスト", invoiceRegistrationNumber: "T1234567890123" }, 80, { reprint: true });
  assert.match(registered, /登録番号 T1234567890123/); assert.match(registered, /株式会社テスト/); assert.match(registered, /【再発行】/);
  assert.throws(() => renderEpsonReceipt({ ...receipt, totalYen: 999 }, 80));
});

test("58/80mm receipts wrap all text and escape data so names cannot add printer commands", () => {
  const receipt = snapshot();
  receipt.items[0].label = '長い日本語の商品名'.repeat(8) + '<cut type="feed"/> & test';
  receipt.recipientName = 'A & B <pulse drawer="drawer_1"/>';
  const parser = new XMLParser({ preserveOrder: true, ignoreAttributes: false });
  for (const paperWidth of [58, 80] as const) {
    const xml = renderEpsonReceipt(receipt, paperWidth);
    assert.equal(XMLValidator.validate(xml), true);
    assert.equal((xml.match(/<cut /g) ?? []).length, 1);
    assert.doesNotMatch(xml, /<pulse /);
    assert.match(xml, /&lt;cut type=&quot;feed&quot;(?:&#10;)?\//);
    const ordered = parser.parse(xml)[0]["epos-print"];
    const printedText = ordered.filter((node: Record<string, unknown>) => node.text).flatMap((node: { text: { "#text": string }[] }) => node.text.map((item) => item["#text"])).join("");
    for (const line of printedText.replace(/&#10;/g, "\n").split("\n")) {
      const length = Array.from(line).reduce((size, character) => size + (character.codePointAt(0)! <= 0xff ? 1 : 2), 0);
      assert.ok(length <= (paperWidth === 58 ? 32 : 48), `${paperWidth}mm line width ${length}: ${line}`);
    }
  }
});

test("XML escaping filters control characters and lone surrogates while preserving Japanese", () => {
  assert.equal(escapeEpsonXml("日本語<&\"'\u0000\u001b\u007f\u0085\ud800\ufffe>"), "日本語&lt;&amp;&quot;&apos;&gt;");
  const xml = renderEpsonTestReceipt({ salonName: '店舗</text><pulse/>\u001b', paperWidth: 58, printedAt: "2026-11-01T09:00:00.000Z" });
  assert.equal(XMLValidator.validate(xml), true);
  assert.doesNotMatch(xml, /<pulse|\u001b/);
  assert.match(xml, /売上・領収書ではありません/);
  assert.throws(() => renderEpsonTestReceipt({ salonName: "店舗", paperWidth: 60 as 58 }), invalid);
});
