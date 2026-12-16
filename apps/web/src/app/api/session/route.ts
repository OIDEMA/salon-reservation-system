import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { firebaseAdminAuth } from "@/lib/firebase-admin";
import {
  ACTIVE_SALON_COOKIE,
  ACTIVE_TENANT_COOKIE,
  ACTIVE_TENANT_SLUG_COOKIE,
  CSRF_COOKIE,
  SESSION_COOKIE
} from "@/lib/session-constants";
import { sameOrigin } from "@/lib/request-security";
import { createDefaultRealmSessionCookie, FirebaseRealmError } from "@/lib/browser-session-cookie";

const sessionSchema = z.object({
  idToken: z.string().min(1),
  csrfToken: z.string().uuid()
});

const expiresIn = 5 * 24 * 60 * 60 * 1000;

function secureCookie(request: NextRequest) {
  return process.env.NODE_ENV === "production" || request.nextUrl.protocol === "https:";
}

export async function GET(request: NextRequest) {
  const csrfToken = randomUUID();
  const response = NextResponse.json({ csrfToken }, { headers: { "Cache-Control": "private, no-store" } });
  response.cookies.set(CSRF_COOKIE, csrfToken, {
    httpOnly: true,
    secure: secureCookie(request),
    sameSite: "strict",
    path: "/",
    maxAge: 10 * 60
  });
  return response;
}

export async function POST(request: NextRequest) {
  if (!sameOrigin(request)) {
    return NextResponse.json(
      { code: "INVALID_ORIGIN", message: "アクセス元が正しくありません。" },
      { status: 403 }
    );
  }
  const parsed = sessionSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ code: "INVALID_INPUT", message: "ログイン情報を確認してください。" }, { status: 400 });
  }
  const input = parsed.data;
  if (request.cookies.get(CSRF_COOKIE)?.value !== input.csrfToken) {
    return NextResponse.json(
      { code: "INVALID_CSRF_TOKEN", message: "セキュリティ確認に失敗しました。ページを再読み込みしてからお試しください。" },
      { status: 403 }
    );
  }

  const claims = await firebaseAdminAuth.verifyIdToken(input.idToken, true);
  if (!claims.email || claims.email_verified !== true) {
    return NextResponse.json({ code: "EMAIL_NOT_VERIFIED", message: "メールアドレスを確認してください。" }, { status: 403 });
  }
  if (Date.now() / 1000 - claims.auth_time > 5 * 60) {
    return NextResponse.json({ message: "再ログインしてください。" }, { status: 401 });
  }

  let sessionCookie: string;
  try {
    sessionCookie = await createDefaultRealmSessionCookie(claims, () => firebaseAdminAuth.createSessionCookie(input.idToken, { expiresIn }));
  } catch (error) {
    if (error instanceof FirebaseRealmError) {
      return NextResponse.json({ code: "UNAUTHENTICATED", message: "ログイン情報を確認できませんでした。もう一度ログインしてください。" }, { status: 401 });
    }
    throw error;
  }
  const response = NextResponse.json({ ok: true }, { headers: { "Cache-Control": "private, no-store" } });
  response.cookies.set(SESSION_COOKIE, sessionCookie, {
    httpOnly: true,
    secure: secureCookie(request),
    sameSite: "strict",
    path: "/",
    maxAge: expiresIn / 1000
  });
  response.cookies.delete(CSRF_COOKIE);
  response.cookies.delete(ACTIVE_TENANT_COOKIE);
  response.cookies.delete(ACTIVE_TENANT_SLUG_COOKIE);
  response.cookies.delete(ACTIVE_SALON_COOKIE);
  return response;
}

export async function DELETE(request: NextRequest) {
  if (!sameOrigin(request)) return NextResponse.json({ message: "Invalid origin" }, { status: 403 });
  const response = NextResponse.json({ ok: true }, { headers: { "Cache-Control": "private, no-store" } });
  response.cookies.delete(SESSION_COOKIE);
  response.cookies.delete(ACTIVE_TENANT_COOKIE);
  response.cookies.delete(ACTIVE_TENANT_SLUG_COOKIE);
  response.cookies.delete(ACTIVE_SALON_COOKIE);
  return response;
}
