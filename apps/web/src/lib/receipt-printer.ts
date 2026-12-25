import { tenantApiPath } from "./tenant-routing";

export type ReceiptPrinterSummary = { id: string; name: string; enabled: boolean; paperWidth: 58 | 80; version: number; lastSeenAt: string | null };
export type ReceiptPrinterSetup = { serverUrl: string; printerId: string; pollIntervalSeconds: 5 };
export type ReceiptPrinterCredentials = { username: string; password: string };
export type ReceiptPrinterSettings = { printer: ReceiptPrinterSummary | null; setup: ReceiptPrinterSetup | null; credentials?: ReceiptPrinterCredentials };
export type ReceiptPrintStatus = "PENDING" | "DISPATCHED" | "PRINTED" | "FAILED" | "UNKNOWN" | "CANCELLED";
export type ReceiptPrintJob = { id: string; status: ReceiptPrintStatus; kind: "RECEIPT" | "TEST"; createdAt: string; dispatchedAt: string | null; completedAt: string | null; errorCode: string | null; recipientName: string | null; description: string | null };
export type ReceiptPrintContext = { printer: ReceiptPrinterSummary | null; history: ReceiptPrintJob[]; defaultRecipientName: string; defaultDescription: string };
export type ReceiptPrintFields = { version: number; recipientName: string; description: string };
export type ReceiptPrintAttempt = Readonly<ReceiptPrintFields & { requestId: string }>;

export const receiptPrintStatusLabels: Record<ReceiptPrintStatus, string> = { PENDING: "印刷待ち", DISPATCHED: "プリンターへ送信済み", PRINTED: "印刷完了", FAILED: "印刷失敗", UNKNOWN: "印刷結果不明", CANCELLED: "印刷中止" };

export class ReceiptPrinterRequestError extends Error {
  constructor(message: string, readonly status?: number) { super(message); this.name = "ReceiptPrinterRequestError"; }
}
function invalidResponse(): never { throw new ReceiptPrinterRequestError("プリンターの処理結果を確認できませんでした。"); }
const nullableString = (value: unknown) => value === null || typeof value === "string";
function isPrinter(value: unknown): value is ReceiptPrinterSummary {
  if (!value || typeof value !== "object") return false;
  const printer = value as ReceiptPrinterSummary;
  return typeof printer.id === "string" && typeof printer.name === "string" && typeof printer.enabled === "boolean" && (printer.paperWidth === 58 || printer.paperWidth === 80) && Number.isInteger(printer.version) && printer.version > 0 && nullableString(printer.lastSeenAt);
}
export function parseReceiptPrintJob(value: unknown): ReceiptPrintJob {
  if (!value || typeof value !== "object") invalidResponse();
  const job = value as ReceiptPrintJob;
  if (typeof job.id !== "string" || typeof job.status !== "string" || !Object.hasOwn(receiptPrintStatusLabels, job.status) || (job.kind !== "RECEIPT" && job.kind !== "TEST") || typeof job.createdAt !== "string" || ![job.dispatchedAt, job.completedAt, job.errorCode, job.recipientName, job.description].every(nullableString)) invalidResponse();
  return job;
}
export function parseReceiptPrinterSettings(value: unknown): ReceiptPrinterSettings {
  if (!value || typeof value !== "object") invalidResponse();
  const result = value as ReceiptPrinterSettings;
  if (!(result.printer === null || isPrinter(result.printer)) || !(result.setup === null || result.setup && typeof result.setup === "object" && typeof result.setup.serverUrl === "string" && typeof result.setup.printerId === "string" && result.setup.pollIntervalSeconds === 5)) invalidResponse();
  if (result.setup) {
    if (result.setup.printerId !== result.printer?.id) invalidResponse();
    let url: URL;
    try { url = new URL(result.setup.serverUrl); } catch { invalidResponse(); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) invalidResponse();
  }
  if (result.credentials !== undefined && (!result.setup || !result.credentials || typeof result.credentials !== "object" || result.credentials.username !== result.setup.printerId || typeof result.credentials.password !== "string")) invalidResponse();
  return result;
}
export function parseReceiptPrintContext(value: unknown): ReceiptPrintContext {
  if (!value || typeof value !== "object") invalidResponse();
  const result = value as ReceiptPrintContext;
  if (!(result.printer === null || isPrinter(result.printer)) || !Array.isArray(result.history) || typeof result.defaultRecipientName !== "string" || typeof result.defaultDescription !== "string") invalidResponse();
  result.history.forEach(parseReceiptPrintJob);
  return result;
}
export function createReceiptPrintAttempt(fields: ReceiptPrintFields, requestId: string): ReceiptPrintAttempt {
  return Object.freeze({ requestId, version: fields.version, recipientName: fields.recipientName.trim(), description: fields.description.trim() });
}
export function hasOutstandingReceiptPrint(history: ReceiptPrintJob[]) { return history.some((job) => job.status === "PENDING" || job.status === "DISPATCHED"); }
export function hasUncertainReceiptPrint(history: ReceiptPrintJob[]) { return history.some((job) => job.status === "UNKNOWN"); }
export function isDefinitivePrinterRejection(failure: unknown) {
  return failure instanceof ReceiptPrinterRequestError && failure.status !== undefined && failure.status >= 400 && failure.status < 500 && ![408, 425, 429].includes(failure.status);
}
async function request(url: string, method = "GET", body?: unknown, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(url, { method, cache: "no-store", signal, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new ReceiptPrinterRequestError(typeof result?.message === "string" ? result.message : `プリンターの処理に失敗しました (${response.status})`, response.status);
  return result;
}
const settingsPath = (slug: string) => tenantApiPath(slug, "/admin/receipt-printer");
const printsPath = (slug: string, checkoutId: string) => tenantApiPath(slug, `/cash/checkouts/${encodeURIComponent(checkoutId)}/receipt-prints`);
export async function loadReceiptPrinter(slug: string, signal?: AbortSignal) {
  // Only registration and rotation may return a one-time password to the UI.
  const { printer, setup } = parseReceiptPrinterSettings(await request(settingsPath(slug), "GET", undefined, signal));
  return { printer, setup };
}
export async function saveReceiptPrinter(slug: string, input: { name: string; enabled: boolean; paperWidth: 58 | 80; version?: number }) { return parseReceiptPrinterSettings(await request(settingsPath(slug), "PUT", input)); }
export async function rotateReceiptPrinterCredentials(slug: string, version: number) { return parseReceiptPrinterSettings(await request(`${settingsPath(slug)}/credentials`, "POST", { version })); }
export async function testReceiptPrinter(slug: string, requestId: string) { return parseReceiptPrintJob(await request(`${settingsPath(slug)}/test`, "POST", { requestId })); }
export async function loadReceiptPrints(slug: string, checkoutId: string, signal?: AbortSignal) { return parseReceiptPrintContext(await request(printsPath(slug, checkoutId), "GET", undefined, signal)); }
export async function sendReceiptPrint(slug: string, checkoutId: string, attempt: ReceiptPrintAttempt) { return parseReceiptPrintJob(await request(printsPath(slug, checkoutId), "POST", attempt)); }
export async function cancelReceiptPrint(slug: string, checkoutId: string, jobId: string) { return parseReceiptPrintJob(await request(`${printsPath(slug, checkoutId)}/${encodeURIComponent(jobId)}`, "PATCH", { action: "cancel" })); }
