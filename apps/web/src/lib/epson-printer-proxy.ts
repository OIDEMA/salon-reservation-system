const MAX_BODY_BYTES = 64 * 1024;

function error(status: number, message: string, extraHeaders?: HeadersInit, headOnly = false) {
  return new Response(headOnly ? null : message, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...extraHeaders } });
}

/** Machine-only route: preserve Digest challenges and device authentication, never session cookies. */
export async function proxyEpsonPrinter(request: Request, printerId: string) {
  const fail = (status: number, message: string, headers?: HeadersInit) => error(status, message, headers, request.method === "HEAD");
  if (!["GET", "HEAD", "POST"].includes(request.method)) return fail(405, "Method not allowed", { Allow: "GET, HEAD, POST" });
  if (!/^[A-Za-z0-9_.-]{1,30}$/.test(printerId) || printerId === "." || printerId === "..") return fail(404, "Printer not found");
  const authorization = request.headers.get("authorization") ?? "";
  // Epson first sends an unauthenticated request to receive the HTTP Digest challenge.
  if (authorization && (authorization.length > 4096 || !(/^Basic [A-Za-z0-9+/]+={0,2}$/i.test(authorization) || /^Digest [\x20-\x7e]+$/i.test(authorization)))) return fail(401, "Authentication required");
  let body: Uint8Array<ArrayBuffer> | undefined;
  if (request.method === "POST") {
    const declaredLength = request.headers.get("content-length");
    if (declaredLength && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > MAX_BODY_BYTES)) return fail(413, "Request too large");
    const reader = request.body?.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    if (reader) {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          length += value.byteLength;
          if (length > MAX_BODY_BYTES) { await reader.cancel(); return fail(413, "Request too large"); }
          chunks.push(value);
        }
      } catch { return fail(400, "Invalid request body"); }
      finally { reader.releaseLock(); }
    }
    body = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  }
  const apiBase = process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:4001";
  try {
    const upstream = await fetch(`${apiBase.replace(/\/$/, "")}/api/epson/printers/${encodeURIComponent(printerId)}`, {
      method: request.method, headers: { ...(authorization ? { Authorization: authorization } : {}), ...(request.method === "POST" ? { "Content-Type": request.headers.get("content-type") ?? "application/x-www-form-urlencoded" } : {}) },
      body, cache: "no-store", redirect: "manual", signal: AbortSignal.timeout(20000)
    });
    // Credentials must never follow a redirect to another host.
    if (upstream.status >= 300 && upstream.status < 400) return fail(502, "Printer service unavailable");
    const headers = new Headers({ "Content-Type": upstream.headers.get("content-type") ?? "text/xml; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    const challenge = upstream.headers.get("www-authenticate");
    if (challenge) headers.set("WWW-Authenticate", challenge);
    return new Response(request.method === "HEAD" ? null : upstream.body, { status: upstream.status, headers });
  } catch { return fail(502, "Printer service unavailable"); }
}
