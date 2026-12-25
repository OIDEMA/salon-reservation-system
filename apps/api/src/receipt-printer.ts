import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { receiptInputSchema } from "./receipt-email.js";

export const PRINTER_RESULT_TIMEOUT_MS = 120_000;
export const printerIdSchema = z.string().regex(/^[a-z0-9]{25}$/);
export const printerSettingsSchema = z.object({
  name: z.string().trim().min(1).max(80).refine((value) => !/[\x00-\x1f\x7f-\x9f]/.test(value)),
  enabled: z.boolean(), paperWidth: z.union([z.literal(58), z.literal(80)]),
  version: z.number().int().positive().optional()
}).strict();
export const receiptPrintInputSchema = z.object({
  requestId: z.string().uuid(), version: z.number().int().positive(),
  recipientName: receiptInputSchema.shape.recipientName,
  description: receiptInputSchema.shape.description
}).strict();
export const testPrintInputSchema = z.object({ requestId: z.string().uuid() }).strict();

export function printerCredentialHash(password: string): string {
  return createHash("sha256").update(password).digest("hex");
}

export function createPrinterCredential(): { password: string; hash: string } {
  // Thirty ASCII characters fit the printer's Web Config input fields; 120
  // random bits also make offline guessing of the stored hash impractical.
  const password = randomBytes(15).toString("hex");
  return { password, hash: printerCredentialHash(password) };
}

/** Credentials are never placed in URLs or returned by a subsequent settings read. */
export function verifyPrinterAuthorization(header: unknown, printerId: string, hash: string): boolean {
  if (typeof header !== "string" || header.length > 512 || !/^[a-f0-9]{64}$/.test(hash)) return false;
  const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(header);
  if (!match) return false;
  const bytes = Buffer.from(match[1], "base64");
  if (bytes.toString("base64") !== match[1]) return false;
  const decoded = bytes.toString("utf8");
  const separator = decoded.indexOf(":");
  if (separator < 0 || decoded.slice(0, separator) !== printerId) return false;
  const digest = Buffer.from(printerCredentialHash(decoded.slice(separator + 1)), "hex");
  return timingSafeEqual(digest, Buffer.from(hash, "hex"));
}

export function printerServerUrl(id: string): string {
  const url = new URL(process.env.RECEIPT_PRINTER_PUBLIC_BASE_URL ?? process.env.PUBLIC_BASE_URL ?? "https://salon-reserve.beauty-gum.jp");
  const local = process.env.NODE_ENV !== "production" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) || url.username || url.password ||
    url.search || url.hash || url.pathname !== "/") throw new Error("Invalid receipt printer public URL configuration");
  return `${url.origin}/api/epson/printers/${printerIdSchema.parse(id)}`;
}
