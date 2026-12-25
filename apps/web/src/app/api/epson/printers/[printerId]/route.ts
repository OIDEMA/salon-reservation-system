import { proxyEpsonPrinter } from "@/lib/epson-printer-proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function proxy(request: Request, context: { params: Promise<{ printerId: string }> }) {
  const { printerId } = await context.params;
  return proxyEpsonPrinter(request, printerId);
}

export const POST = proxy;
export const GET = proxy;
export const HEAD = proxy;
