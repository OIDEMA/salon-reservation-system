import { XMLParser, XMLValidator } from "fast-xml-parser";
import { CashError } from "./cash-domain.js";
import { receiptSnapshotSchema, type ReceiptSnapshot } from "./receipt-email.js";

/** Epson Server Direct Print, not the SOAP API used by direct ePOS printing.
 * https://files.support.epson.com/pdf/pos/bulk/server_direct_print_um_en_revk.pdf
 * Chapter 3: URL-encoded POST; Version 2.00 correlates results by printjobid.
 */
export const EPSON_SDP_MAX_REQUEST_BYTES = 64 * 1024;
export const EPSON_PRINT_NAMESPACE = "http://www.epson-pos.com/schemas/2011/03/epos-print";
export type ReceiptPaperWidth = 58 | 80;
export type EpsonPrintResult = {
  jobId: string; deviceId: "local_printer"; success: boolean; code: string; status: number;
};
export type EpsonSdpRequest =
  | { type: "poll"; printerId: string; printerName?: string }
  | { type: "result"; printerId: string; printerName?: string; results: [EpsonPrintResult] };

const identifier = /^[A-Za-z0-9_.-]{1,30}$/;
const invalid = () => new CashError("PRINTER_PROTOCOL_INVALID", "プリンターの通信内容を確認してください。", 400);
const parser = new XMLParser({ ignoreAttributes: false, parseTagValue: false, parseAttributeValue: false,
  trimValues: true, processEntities: false, ignoreDeclaration: true, ignorePiTags: false });

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw invalid();
}
function textValue(value: unknown, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) throw invalid();
  return value;
}

function parseXml(xml: string): Record<string, unknown> {
  // No DTD, entities, CDATA, comments or processing instructions are required by
  // this protocol. Reject them before parsing; never resolve an external entity.
  const withoutDeclaration = xml.replace(/^<\?xml\s+version=["']1\.0["'](?:\s+encoding=["'](?:utf-8|UTF-8)["'])?\s*\?>/, "");
  if (Buffer.byteLength(xml, "utf8") > EPSON_SDP_MAX_REQUEST_BYTES || /<!|<\?|&|[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/.test(withoutDeclaration) ||
    XMLValidator.validate(xml) !== true) throw invalid();
  try { return record(parser.parse(xml)); } catch { throw invalid(); }
}

/** Validate a single physical printer's form POST. Authentication and job scope
 * are checked by the caller. Version 1 cannot safely correlate an acknowledgement.
 */
export function parseEpsonSdpRequest(body: unknown): EpsonSdpRequest {
  let form: Record<string, unknown>;
  if (typeof body === "string" || body instanceof URLSearchParams) {
    const source = body.toString();
    if (Buffer.byteLength(source, "utf8") > EPSON_SDP_MAX_REQUEST_BYTES || /%(?![0-9a-f]{2})/i.test(source)) throw invalid();
    const parameters = new URLSearchParams(source);
    form = Object.create(null) as Record<string, unknown>;
    for (const [key, value] of parameters) {
      if (Object.hasOwn(form, key)) throw invalid();
      form[key] = value;
    }
  } else {
    form = record(body);
    if (Buffer.byteLength(JSON.stringify(form), "utf8") > EPSON_SDP_MAX_REQUEST_BYTES) throw invalid();
  }
  keys(form, ["ConnectionType", "ID", "Name", "ResponseFile"]);
  const printerId = textValue(form.ID, identifier);
  const printerName = form.Name === undefined || form.Name === "" ? undefined
    : textValue(form.Name, /^[^\x00-\x1f\x7f-\x9f\ufffd]{1,128}$/u);
  const base = { printerId, ...(printerName ? { printerName } : {}) };
  if (form.ConnectionType === "GetRequest") {
    if (form.ResponseFile !== undefined) throw invalid();
    return { type: "poll", ...base };
  }
  if (form.ConnectionType !== "SetResponse" || typeof form.ResponseFile !== "string") throw invalid();
  const document = parseXml(form.ResponseFile);
  keys(document, ["PrintResponseInfo"]);
  const root = record(document.PrintResponseInfo);
  keys(root, ["@_Version", "ePOSPrint"]);
  if (root["@_Version"] !== "2.00") throw invalid();
  const print = record(root.ePOSPrint);
  keys(print, ["Parameter", "PrintResponse"]);
  const parameter = record(print.Parameter);
  keys(parameter, ["devid", "printjobid"]);
  const jobId = textValue(parameter.printjobid, identifier);
  if (parameter.devid !== "local_printer") throw invalid();
  const responseContainer = record(print.PrintResponse);
  keys(responseContainer, ["response"]);
  const response = record(responseContainer.response);
  keys(response, ["@_xmlns", "@_success", "@_code", "@_status", "@_battery"]);
  if (response["@_xmlns"] !== EPSON_PRINT_NAMESPACE || !["true", "false"].includes(String(response["@_success"]))) throw invalid();
  const code = textValue(response["@_code"], /^[A-Za-z0-9_]{0,128}$/);
  const rawStatus = textValue(response["@_status"], /^(?:0|[1-9][0-9]{0,9})$/);
  const status = Number(rawStatus);
  if (status > 0xffffffff || response["@_success"] === "true" && code !== "") throw invalid();
  if (response["@_battery"] !== undefined) textValue(response["@_battery"], /^[0-9]{1,10}$/);
  return { type: "result", ...base, results: [{ jobId, deviceId: "local_printer", success: response["@_success"] === "true", code, status }] };
}

/** XML 1.0 content only; strip printer/control characters, including lone UTF-16
 * surrogates. The returned text can never add ePOS commands or XML attributes.
 */
export function escapeEpsonXml(value: string): string {
  const safe = Array.from(value).filter((character) => {
    const code = character.codePointAt(0)!;
    return (code === 0x09 || code === 0x0a || code === 0x0d || code >= 0x20 && code <= 0xd7ff ||
      code >= 0xe000 && code <= 0xfffd || code >= 0x10000 && code <= 0x10ffff) && !(code >= 0x7f && code <= 0x9f);
  }).join("");
  return safe.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/** Empty HTTP 200 response for no job and for a durably recorded result. */
export function buildEpsonSdpEmptyResponse(): string { return ""; }

export function buildEpsonSdpResponse(input: { jobId: string; eposPrintXml: string; timeoutMs?: number }): string {
  const jobId = textValue(input.jobId, identifier);
  // Long 58mm receipts can exceed ten seconds of paper feed. Leave room for
  // the supported 100-item checkout while remaining below the result watchdog.
  const timeout = input.timeoutMs ?? 60_000;
  if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 600_000 || Buffer.byteLength(input.eposPrintXml, "utf8") > 256 * 1024) throw invalid();
  // Only our persisted renderer output belongs here. Still verify the root to
  // avoid accidentally sending a SOAP document or an additional job envelope.
  const document = parseRenderedXml(input.eposPrintXml);
  if (Object.keys(document).length !== 1 || !document["epos-print"] ||
    record(document["epos-print"])["@_xmlns"] !== EPSON_PRINT_NAMESPACE) throw invalid();
  return `<?xml version="1.0" encoding="utf-8"?><PrintRequestInfo Version="2.00"><ePOSPrint><Parameter><devid>local_printer</devid><timeout>${timeout}</timeout><printjobid>${jobId}</printjobid></Parameter><PrintData>${input.eposPrintXml}</PrintData></ePOSPrint></PrintRequestInfo>`;
}

function parseRenderedXml(xml: string): Record<string, unknown> {
  if (/<!|<\?/.test(xml) || XMLValidator.validate(xml) !== true) throw invalid();
  try { return record(parser.parse(xml)); } catch { throw invalid(); }
}

function columns(width: ReceiptPaperWidth): number {
  if (width !== 58 && width !== 80) throw invalid();
  return width === 58 ? 32 : 48;
}
function characterWidth(character: string): number {
  if (/\p{Mark}/u.test(character)) return 0;
  const code = character.codePointAt(0)!;
  return code <= 0xff || code >= 0xff61 && code <= 0xff9f ? 1 : 2;
}
function wrap(value: string, maximum: number): string[] {
  const lines: string[] = [];
  let line = "", width = 0;
  for (const character of value) {
    if (character === "\n") { lines.push(line); line = ""; width = 0; continue; }
    const size = characterWidth(character);
    if (width + size > maximum) { lines.push(line); line = ""; width = 0; }
    line += character; width += size;
  }
  if (line || !lines.length) lines.push(line);
  return lines;
}
function printLines(lines: string[], maximum: number): string {
  return lines.flatMap((line) => wrap(line, maximum)).map((line) => `${escapeEpsonXml(line)}&#10;`).join("");
}
const money = (value: number) => `￥${value.toLocaleString("ja-JP")}`;
const paymentLabels: Record<ReceiptSnapshot["payments"][number]["method"], string> = {
  CASH: "現金", CARD: "カード", BANK: "銀行振込", EXTERNAL_PREPAYMENT: "事前入金", OTHER: "その他"
};
function dateTime(value: string, timeZone: string): string {
  return new Intl.DateTimeFormat("ja-JP", { timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(value));
}

/** Render the immutable checkout snapshot, including ordinary receipts for
 * businesses without an invoice registration number. Never add one implicitly.
 */
export function renderEpsonReceipt(input: ReceiptSnapshot, paperWidth: ReceiptPaperWidth, options: { reprint?: boolean } = {}): string {
  const receipt = receiptSnapshotSchema.parse(input);
  const maximum = columns(paperWidth);
  const separator = "-".repeat(maximum);
  const lines = [
    ...(options.reprint ? ["【再発行】"] : []),
    receipt.issuerName, ...(receipt.issuerLegalName && receipt.issuerLegalName !== receipt.issuerName ? [receipt.issuerLegalName] : []),
    ...(receipt.invoiceRegistrationNumber ? [`登録番号 ${receipt.invoiceRegistrationNumber}`] : []),
    `領収日 ${dateTime(receipt.paidAt, receipt.timezone)}`, `番号 ${receipt.receiptNumber}`, "",
    `${receipt.recipientName} 様`, `但し ${receipt.description}`, separator,
    ...receipt.items.flatMap((item) => [item.label, ` ${money(item.unitPriceYen)} × ${item.quantity}  税率${item.taxRate}%`,
      ...(item.discountYen ? [` 値引き -${money(item.discountYen)}`] : []),
      ...((item.pointsDiscountYen ?? 0) > 0 ? [` ポイント値引き -${money(item.pointsDiscountYen!)}`] : []),
      ` ${money(item.totalYen)}`]),
    separator, `小計(税込) ${money(receipt.subtotalYen)}`,
    ...(receipt.discountYen ? [`値引き -${money(receipt.discountYen)}`] : []),
    ...((receipt.pointsDiscountYen ?? 0) > 0 ? [`ポイント値引き -${money(receipt.pointsDiscountYen!)}`] : []),
    `合計(税込) ${money(receipt.totalYen)}`, `うち消費税 ${money(receipt.taxYen)}`, "税率別内訳",
    ...receipt.taxBreakdown.flatMap((group) => [` ${group.taxRate}%対象(税込) ${money(group.taxableTotalYen)}`, ` うち消費税 ${money(group.taxYen)}`]),
    separator, "お支払い内訳", ...receipt.payments.map((payment) => `${paymentLabels[payment.method]} ${money(payment.amountYen)}`),
    "", "上記の金額を領収しました。", "ご利用ありがとうございました。"
  ];
  return `<epos-print xmlns="${EPSON_PRINT_NAMESPACE}"><text lang="ja" font="font_a" align="center" em="true">領収書&#10;</text><text align="left" em="false" width="1" height="1">${printLines(lines, maximum)}</text><feed line="3"/><cut type="feed"/></epos-print>`;
}

export function renderEpsonTestReceipt(input: { salonName: string; paperWidth: ReceiptPaperWidth; printedAt?: string }): string {
  const maximum = columns(input.paperWidth);
  if (typeof input.salonName !== "string" || input.salonName.length > 300 || input.printedAt !== undefined && !Number.isFinite(Date.parse(input.printedAt))) throw invalid();
  const lines = ["レシートプリンター接続テスト", input.salonName, `用紙幅 ${input.paperWidth}mm`,
    ...(input.printedAt ? [dateTime(input.printedAt, "Asia/Tokyo")] : []), "-".repeat(maximum),
    "日本語 あいうえお アイウエオ", "金額表示テスト ￥1,234", "-".repeat(maximum), "売上・領収書ではありません。"];
  return `<epos-print xmlns="${EPSON_PRINT_NAMESPACE}"><text lang="ja" font="font_a" align="left" width="1" height="1">${printLines(lines, maximum)}</text><feed line="3"/><cut type="feed"/></epos-print>`;
}
