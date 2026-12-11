import { firebaseHostingDomain } from "@/lib/firebase-auth-config";

type RouteContext = { params: Promise<{ helper: string }> };

async function forwardAuthHelper(request: Request, { params }: RouteContext) {
  const { helper } = await params;
  if (!/^[a-z][a-z0-9.-]*$/.test(helper)) return new Response(null, { status: 404 });

  const upstream = new URL(`/__/auth/${helper}`, `https://${firebaseHostingDomain}`);
  upstream.search = new URL(request.url).search;
  const headers = new Headers();
  const contentType = request.headers.get("content-type");
  if (contentType) headers.set("content-type", contentType);

  const responseHeaders = new Headers({ "cache-control": "no-store" });
  try {
    // Forward the auth helper payload without sending the app session or following redirects.
    const response = await fetch(upstream, {
      method: request.method,
      headers,
      body: request.method === "POST" ? await request.arrayBuffer() : undefined,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(10_000)
    });
    const upstreamContentType = response.headers.get("content-type");
    if (upstreamContentType) responseHeaders.set("content-type", upstreamContentType);
    return new Response(response.body, { status: response.status, headers: responseHeaders });
  } catch {
    return new Response(null, { status: 502, headers: responseHeaders });
  }
}

export const GET = forwardAuthHelper;
export const POST = forwardAuthHelper;
