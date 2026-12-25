import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { Prisma, type ReceiptPrinter, type ReceiptPrintJob } from "@prisma/client";
import { z } from "zod";
import { prisma } from "./database.js";
import { cashAssert, cashRequestHash } from "./cash-domain.js";
import { lockOperation, operationAudit, requireOperationContext, runSerializable, type OperationContext } from "./operations-support.js";
import { createReceiptSnapshot } from "./receipt-email.js";
import { receiptIssuerNameSchema, invoiceRegistrationNumberSchema } from "./receipt-settings.js";
import { createPrinterCredential, printerIdSchema, printerServerUrl, printerSettingsSchema, PRINTER_RESULT_TIMEOUT_MS,
  receiptPrintInputSchema, testPrintInputSchema, verifyPrinterAuthorization } from "./receipt-printer.js";
import { buildEpsonSdpEmptyResponse, buildEpsonSdpResponse, parseEpsonSdpRequest,
  renderEpsonReceipt, renderEpsonTestReceipt } from "./receipt-printer-protocol.js";
import { createPrinterDigestChallenge, createPrinterDigestHa1, verifyPrinterDigestAuthorization } from "./receipt-printer-digest.js";

const root = "/api/admin/receipt-printer";
const printRoot = "/api/cash/checkouts/:id/receipt-prints";
const checkoutParams = z.object({ id: z.string().uuid() });
const jobParams = checkoutParams.extend({ jobId: printerIdSchema });
const versionInput = z.object({ version: z.number().int().positive() }).strict();
const scope = (context: OperationContext) => ({ tenantId: context.tenant.id, salonId: context.salon.id });
const summarySelect = { id: true, name: true, enabled: true, paperWidth: true, version: true, lastSeenAt: true } as const;
const jobSelect = { id: true, status: true, kind: true, createdAt: true, dispatchedAt: true, completedAt: true,
  errorCode: true, recipientName: true, description: true } as const;
const publicJob = (job: ReceiptPrintJob) => Object.fromEntries(Object.keys(jobSelect).map((key) => [key, job[key as keyof ReceiptPrintJob]]));

async function adminResult(database: Prisma.TransactionClient, context: OperationContext) {
  const printer = await database.receiptPrinter.findUnique({ where: { tenantId_salonId: scope(context) }, select: summarySelect });
  return { printer, setup: printer ? { serverUrl: printerServerUrl(printer.id), printerId: printer.id, pollIntervalSeconds: 5 } : null };
}

async function checkoutFor(database: Prisma.TransactionClient, context: OperationContext, id: string) {
  const checkout = await database.cashCheckout.findFirst({ where: { ...scope(context), id },
    include: { items: { orderBy: { lineNumber: "asc" } }, payments: true } });
  cashAssert(checkout, "CHECKOUT_NOT_FOUND", "会計が見つかりません。", 404);
  return checkout;
}

/** The shared salon lock serializes enqueues, config changes, reversals and dispatch. */
async function printerTransaction<T>(operation: (tx: Prisma.TransactionClient) => Promise<T>) {
  try { return await runSerializable(operation); }
  catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return runSerializable(operation);
    throw error;
  }
}

async function expireResults(database: Prisma.TransactionClient, printer: Pick<ReceiptPrinter, "id" | "tenantId" | "salonId">) {
  await database.receiptPrintJob.updateMany({ where: { tenantId: printer.tenantId, salonId: printer.salonId,
    printerId: printer.id, status: "DISPATCHED", dispatchedAt: { lt: new Date(Date.now() - PRINTER_RESULT_TIMEOUT_MS) } },
    data: { status: "UNKNOWN", activeCheckoutId: null, completedAt: new Date(), errorCode: "RESULT_TIMEOUT" } });
}

async function activePrinter(database: Prisma.TransactionClient, context: OperationContext) {
  const printer = await database.receiptPrinter.findUnique({ where: { tenantId_salonId: scope(context) } });
  cashAssert(printer?.enabled, "RECEIPT_PRINTER_UNAVAILABLE", "基本設定でレシートプリンターを設定して有効にしてください。", 409);
  return printer;
}

async function enqueue(database: Prisma.TransactionClient, context: OperationContext, request: FastifyRequest,
  input: { requestId: string; requestHash: string; kind: "RECEIPT" | "TEST"; checkoutId?: string; checkoutVersion?: number;
    recipientName?: string; description?: string; payloadXml: string }, printer: ReceiptPrinter) {
  const job = await database.receiptPrintJob.create({ data: { ...scope(context), printerId: printer.id,
    requestId: input.requestId, requestHash: input.requestHash, kind: input.kind,
    checkoutId: input.checkoutId, activeCheckoutId: input.checkoutId, checkoutVersion: input.checkoutVersion,
    recipientName: input.recipientName, description: input.description, payloadXml: input.payloadXml,
    createdByUserId: context.user.id } });
  await operationAudit(database, context, request, { action: "receipt.print.queue", resource: "receiptPrintJob", resourceId: job.id,
    metadata: { printerId: printer.id, checkoutId: input.checkoutId ?? null, kind: input.kind } });
  return publicJob(job);
}

async function previousJob(database: Prisma.TransactionClient, context: OperationContext, requestId: string, requestHash: string) {
  const previous = await database.receiptPrintJob.findUnique({ where: { tenantId_salonId_requestId: { ...scope(context), requestId } } });
  if (previous) cashAssert(previous.requestHash === requestHash, "RECEIPT_PRINT_REQUEST_CONFLICT", "同じ印刷番号に異なる内容が指定されています。", 409);
  return previous;
}

export async function registerReceiptPrinterRoutes(server: FastifyInstance) {
  server.get(root, async (request, reply) => {
    const context = await requireOperationContext(request, reply, "settings.read");
    if (!context) return;
    return reply.header("Cache-Control", "private, no-store").send(await adminResult(prisma, context));
  });

  server.put(root, async (request, reply) => {
    const context = await requireOperationContext(request, reply, "settings.write");
    if (!context) return;
    const input = printerSettingsSchema.parse(request.body);
    const result = await printerTransaction(async (tx) => {
      await lockOperation(tx, context, "settings.write");
      const previous = await tx.receiptPrinter.findUnique({ where: { tenantId_salonId: scope(context) } });
      cashAssert(previous ? input.version === previous.version : input.version === undefined,
        "PRINTER_VERSION_CONFLICT", "プリンター設定が更新されました。最新の設定を取得してください。", 409);
      const credential = previous ? null : createPrinterCredential();
      if (previous && (input.paperWidth !== previous.paperWidth || !input.enabled)) {
        if (input.paperWidth !== previous.paperWidth) {
          await expireResults(tx, previous);
          cashAssert(!await tx.receiptPrintJob.count({ where: { printerId: previous.id, status: "DISPATCHED" } }),
            "PRINTER_BUSY", "印刷結果を待っています。結果を確認してから用紙幅を変更してください。", 409);
        }
        await tx.receiptPrintJob.updateMany({ where: { ...scope(context), printerId: previous.id, status: "PENDING" },
          data: { status: "CANCELLED", activeCheckoutId: null, completedAt: new Date(), errorCode: "PRINTER_SETTINGS_CHANGED" } });
      }
      const printer = previous
        ? await tx.receiptPrinter.update({ where: { id: previous.id }, data: { name: input.name, enabled: input.enabled,
          paperWidth: input.paperWidth, version: { increment: 1 } } })
        : await tx.receiptPrinter.create({ data: { ...scope(context), name: input.name, enabled: input.enabled,
          paperWidth: input.paperWidth, credentialHash: credential!.hash, digestHa1: "" } });
      if (credential) await tx.receiptPrinter.update({ where: { id: printer.id },
        data: { digestHa1: createPrinterDigestHa1(printer.id, credential.password) } });
      await operationAudit(tx, context, request, { action: "receipt.printer.configure", resource: "receiptPrinter", resourceId: printer.id,
        metadata: { paperWidth: printer.paperWidth, enabled: printer.enabled } });
      return { ...await adminResult(tx, context), ...(credential ? { credentials: { username: printer.id, password: credential.password } } : {}) };
    });
    return reply.header("Cache-Control", "private, no-store").send(result);
  });

  server.post(`${root}/credentials`, async (request, reply) => {
    const context = await requireOperationContext(request, reply, "settings.write");
    if (!context) return;
    const input = versionInput.parse(request.body);
    const result = await printerTransaction(async (tx) => {
      await lockOperation(tx, context, "settings.write");
      const printer = await tx.receiptPrinter.findUnique({ where: { tenantId_salonId: scope(context) } });
      cashAssert(printer, "PRINTER_NOT_FOUND", "プリンターを先に設定してください。", 404);
      cashAssert(printer.version === input.version, "PRINTER_VERSION_CONFLICT", "プリンター設定が更新されました。最新の設定を取得してください。", 409);
      const credential = createPrinterCredential();
      await tx.receiptPrinter.update({ where: { id: printer.id }, data: { credentialHash: credential.hash,
        digestHa1: createPrinterDigestHa1(printer.id, credential.password), lastSeenAt: null, version: { increment: 1 } } });
      await tx.receiptPrinterDigestSession.deleteMany({ where: { printerId: printer.id } });
      await tx.receiptPrintJob.updateMany({ where: { ...scope(context), printerId: printer.id, status: "PENDING" },
        data: { status: "CANCELLED", activeCheckoutId: null, completedAt: new Date(), errorCode: "CREDENTIALS_ROTATED" } });
      await tx.receiptPrintJob.updateMany({ where: { ...scope(context), printerId: printer.id, status: "DISPATCHED" },
        data: { status: "UNKNOWN", activeCheckoutId: null, completedAt: new Date(), errorCode: "CREDENTIALS_ROTATED" } });
      await operationAudit(tx, context, request, { action: "receipt.printer.credentials.rotate", resource: "receiptPrinter", resourceId: printer.id });
      return { ...await adminResult(tx, context), credentials: { username: printer.id, password: credential.password } };
    });
    return reply.header("Cache-Control", "private, no-store").send(result);
  });

  server.post(`${root}/test`, async (request, reply) => {
    const context = await requireOperationContext(request, reply, "settings.write");
    if (!context) return;
    const { requestId } = testPrintInputSchema.parse(request.body);
    const requestHash = cashRequestHash({ kind: "TEST" });
    const result = await printerTransaction(async (tx) => {
      await lockOperation(tx, context, "settings.write");
      const previous = await previousJob(tx, context, requestId, requestHash);
      if (previous) return publicJob(previous);
      const printer = await activePrinter(tx, context);
      return enqueue(tx, context, request, { requestId, requestHash, kind: "TEST",
        payloadXml: renderEpsonTestReceipt({ salonName: context.salon.name, paperWidth: printer.paperWidth as 58 | 80 }) }, printer);
    });
    return reply.header("Cache-Control", "private, no-store").code(202).send(result);
  });

  server.get(printRoot, async (request, reply) => {
    const context = await requireOperationContext(request, reply, "checkout.read");
    if (!context) return;
    const { id } = checkoutParams.parse(request.params);
    const checkout = await checkoutFor(prisma, context, id);
    const printer = await prisma.receiptPrinter.findUnique({ where: { tenantId_salonId: scope(context) }, select: summarySelect });
    if (printer) await expireResults(prisma, { ...printer, ...scope(context) });
    const history = await prisma.receiptPrintJob.findMany({ where: { ...scope(context), checkoutId: id }, select: jobSelect,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 50 });
    const snapshot = checkout.reservationSnapshot as Record<string, unknown>;
    return reply.header("Cache-Control", "private, no-store").send({ printer, history,
      defaultRecipientName: typeof snapshot.customerName === "string" ? snapshot.customerName : "お客様",
      defaultDescription: "施術代として" });
  });

  server.post(printRoot, async (request, reply) => {
    const context = await requireOperationContext(request, reply, "checkout.write");
    if (!context) return;
    const { id } = checkoutParams.parse(request.params);
    const input = receiptPrintInputSchema.parse(request.body);
    const { requestId, ...content } = input;
    const requestHash = cashRequestHash({ kind: "RECEIPT", checkoutId: id, ...content });
    const result = await printerTransaction(async (tx) => {
      await lockOperation(tx, context, "checkout.write");
      const checkout = await checkoutFor(tx, context, id);
      await tx.$queryRaw`SELECT id FROM "CashCheckout" WHERE "tenantId"=${context.tenant.id} AND "salonId"=${context.salon.id} AND id=${id} FOR UPDATE`;
      const previous = await previousJob(tx, context, requestId, requestHash);
      if (previous) return publicJob(previous);
      cashAssert(checkout.version === input.version, "CASH_VERSION_CONFLICT", "会計が更新されました。最新の状態を取得してください。", 409);
      const printer = await activePrinter(tx, context);
      await expireResults(tx, printer);
      cashAssert(!await tx.receiptPrintJob.count({ where: { ...scope(context), activeCheckoutId: id } }),
        "RECEIPT_PRINT_ALREADY_ACTIVE", "この会計の印刷依頼を処理中です。履歴と用紙を確認してください。", 409);
      const settings = await tx.salonSettings.findUnique({ where: { tenantId_salonId: scope(context) },
        select: { receiptIssuerName: true, invoiceRegistrationNumber: true } });
      const name = receiptIssuerNameSchema.safeParse(settings?.receiptIssuerName);
      const registration = invoiceRegistrationNumberSchema.safeParse(settings?.invoiceRegistrationNumber);
      const receipt = createReceiptSnapshot(checkout, input, name.success && registration.success
        ? { receiptIssuerName: name.data, invoiceRegistrationNumber: registration.data } : undefined);
      if (name.success) receipt.issuerLegalName = name.data;
      // Registration remains optional for ordinary receipts; never invent a number.
      if (registration.success) receipt.invoiceRegistrationNumber = registration.data;
      const reprint = await tx.receiptPrintJob.count({ where: { ...scope(context), checkoutId: id,
        status: { in: ["DISPATCHED", "PRINTED", "FAILED", "UNKNOWN"] } } }) > 0;
      return enqueue(tx, context, request, { requestId, requestHash, kind: "RECEIPT", checkoutId: id, checkoutVersion: checkout.version,
        recipientName: input.recipientName, description: input.description,
        payloadXml: renderEpsonReceipt(receipt, printer.paperWidth as 58 | 80, { reprint }) }, printer);
    });
    return reply.header("Cache-Control", "private, no-store").code(202).send(result);
  });

  server.patch(`${printRoot}/:jobId`, async (request, reply) => {
    const context = await requireOperationContext(request, reply, "checkout.write");
    if (!context) return;
    const { id, jobId } = jobParams.parse(request.params);
    z.object({ action: z.literal("cancel") }).strict().parse(request.body);
    const result = await printerTransaction(async (tx) => {
      await lockOperation(tx, context, "checkout.write");
      const job = await tx.receiptPrintJob.findFirst({ where: { ...scope(context), id: jobId, checkoutId: id } });
      cashAssert(job, "PRINT_JOB_NOT_FOUND", "印刷依頼が見つかりません。", 404);
      if (job.status === "CANCELLED") return publicJob(job);
      cashAssert(job.status === "PENDING", "PRINT_JOB_ALREADY_DISPATCHED", "プリンターに送信済みのため取り消せません。印字された用紙を確認してください。", 409);
      const cancelled = await tx.receiptPrintJob.update({ where: { id: job.id }, data: { status: "CANCELLED", activeCheckoutId: null, completedAt: new Date(), errorCode: "USER_CANCELLED" } });
      await operationAudit(tx, context, request, { action: "receipt.print.cancel", resource: "receiptPrintJob", resourceId: job.id });
      return publicJob(cancelled);
    });
    return reply.header("Cache-Control", "private, no-store").send(result);
  });

  // This endpoint authenticates the device, independently of browser sessions.
  // Keep the form parser encapsulated so other API bodies still require JSON.
  await server.register(async (routes) => {
    const authenticated = new WeakMap<FastifyRequest, ReceiptPrinter>();
    const onRequest = async (request: FastifyRequest, reply: FastifyReply) => {
      const { printerId } = z.object({ printerId: printerIdSchema }).parse(request.params);
      const printer = await prisma.receiptPrinter.findUnique({ where: { id: printerId } });
      if (!printer || !deviceAuthorization(request, printer)) return unauthorized(reply, printer);
      authenticated.set(request, printer);
    };
    routes.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 64 * 1024 },
      (_request, body, done) => done(null, body));
    const handler = async (request: FastifyRequest, reply: FastifyReply) => {
      const printer = authenticated.get(request)!;
      const message = request.method === "POST" ? parseEpsonSdpRequest(request.body) : null;
      if (message) cashAssert(message.printerId === printer.id, "PRINTER_ID_MISMATCH", "プリンターIDが一致しません。", 400);
      const xml = await printerTransaction(async (tx) => {
        // Same lock order as checkout/config writes prevents a reversed checkout
        // from racing dispatch, and ensures overlapping polls never send twice.
        await tx.$queryRaw`SELECT id FROM "Tenant" WHERE id=${printer.tenantId} FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM "Salon" WHERE "tenantId"=${printer.tenantId} AND id=${printer.salonId} FOR UPDATE`;
        const current = await tx.receiptPrinter.findUnique({ where: { id: printer.id }, include: { salon: { include: { tenant: true } } } });
        if (!current || current.salon.tenant.status !== "ACTIVE") return null;
        const authorization = deviceAuthorization(request, current);
        if (!authorization) return null;
        if (authorization !== "basic") {
          const key = { printerId: current.id, nonceHash: authorization.nonceHash };
          const previous = await tx.receiptPrinterDigestSession.findUnique({ where: { printerId_nonceHash: key } });
          if (previous && previous.lastNonceCount >= BigInt(authorization.nonceCount)) return null;
          await tx.receiptPrinterDigestSession.upsert({ where: { printerId_nonceHash: key },
            create: { ...key, lastNonceCount: BigInt(authorization.nonceCount), expiresAt: authorization.expiresAt },
            update: { lastNonceCount: BigInt(authorization.nonceCount) } });
          await tx.receiptPrinterDigestSession.deleteMany({ where: { printerId: current.id, expiresAt: { lt: new Date() } } });
        }
        await tx.receiptPrinter.update({ where: { id: printer.id }, data: { lastSeenAt: new Date() } });
        if (!message) return buildEpsonSdpEmptyResponse();
        await expireResults(tx, current);
        if (message.type === "result") {
          for (const result of message.results) {
            if (result.deviceId !== "local_printer") continue;
            await tx.receiptPrintJob.updateMany({ where: { tenantId: current.tenantId, salonId: current.salonId,
              printerId: current.id, id: result.jobId, status: { in: ["DISPATCHED", "UNKNOWN"] } },
              data: { status: result.success ? "PRINTED" : "FAILED", activeCheckoutId: null, completedAt: new Date(), errorCode: result.success ? null : result.code || "PRINTER_ERROR" } });
          }
          return buildEpsonSdpEmptyResponse();
        }
        if (!current.enabled || await tx.receiptPrintJob.count({ where: { printerId: current.id, status: "DISPATCHED" } })) return buildEpsonSdpEmptyResponse();
        // UNKNOWN is deliberately never reclaimed. An operator must inspect the
        // paper and explicitly create a new request if needed.
        for (let index = 0; index < 20; index++) {
          const next = await tx.receiptPrintJob.findFirst({ where: { tenantId: current.tenantId, salonId: current.salonId,
            printerId: current.id, status: "PENDING" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], include: { checkout: true } });
          if (!next) return buildEpsonSdpEmptyResponse();
          if (next.checkoutId) {
            // A transaction waiting on an unchanged salon/tenant lock can retain
            // an old snapshot. Lock the mutable checkout row too: PostgreSQL then
            // retries if a cancellation committed while this dispatch waited.
            await tx.$queryRaw`SELECT id FROM "CashCheckout" WHERE "tenantId"=${current.tenantId} AND "salonId"=${current.salonId} AND id=${next.checkoutId} FOR UPDATE`;
          }
          if (next.kind === "RECEIPT" && (!next.checkout || next.checkout.status !== "FINALIZED" || next.checkout.version !== next.checkoutVersion)) {
            await tx.receiptPrintJob.update({ where: { id: next.id }, data: { status: "CANCELLED", activeCheckoutId: null, completedAt: new Date(), errorCode: "CHECKOUT_CHANGED" } });
            continue;
          }
          const response = buildEpsonSdpResponse({ jobId: next.id, eposPrintXml: next.payloadXml });
          await tx.receiptPrintJob.update({ where: { id: next.id }, data: { status: "DISPATCHED", dispatchedAt: new Date() } });
          return response;
        }
        return buildEpsonSdpEmptyResponse();
      });
      if (xml === null) return unauthorized(reply, await prisma.receiptPrinter.findUnique({ where: { id: printer.id } }));
      return reply.header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff").type("text/xml; charset=utf-8").send(xml);
    };
    // Epson may send an authentication probe before its form POST. Challenge in
    // onRequest so even an empty/unknown-content-type probe gets a Digest 401.
    routes.post("/api/epson/printers/:printerId", { bodyLimit: 64 * 1024, onRequest }, handler);
    routes.get("/api/epson/printers/:printerId", { onRequest }, handler);
  });
}

function deviceAuthorization(request: FastifyRequest, printer: ReceiptPrinter) {
  const digest = verifyPrinterDigestAuthorization({ authorization: request.headers.authorization, printerId: printer.id,
    ha1: printer.digestHa1, method: request.method, uri: request.raw.url ?? "" });
  if (digest) return digest;
  return verifyPrinterAuthorization(request.headers.authorization, printer.id, printer.credentialHash) ? "basic" as const : null;
}

function unauthorized(reply: FastifyReply, printer?: ReceiptPrinter | null) {
  const challenge = createPrinterDigestChallenge(printer?.id ?? "c" + "0".repeat(24), printer?.digestHa1 ?? "0".repeat(32));
  return reply.header("Cache-Control", "no-store").header("WWW-Authenticate", challenge).code(401).send({ message: "プリンターの認証情報を確認してください。" });
}
