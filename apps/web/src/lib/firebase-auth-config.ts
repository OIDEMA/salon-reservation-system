export const firebaseProjectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ?? "salon-reserve-bg";
export const firebaseHostingDomain = `${firebaseProjectId}.firebaseapp.com`;

export function resolveFirebaseAuthDomain(origin?: string) {
  const customAuthDomain = process.env.NEXT_PUBLIC_FIREBASE_CUSTOM_AUTH_DOMAIN;
  if (customAuthDomain && origin === `https://${customAuthDomain}`) return customAuthDomain;
  return process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN ?? firebaseHostingDomain;
}
