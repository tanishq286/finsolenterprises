/**
 * Whether a session cookie is present and not past its expiry. Display and
 * routing only: the signature is checked by the API, never here.
 */
export function sessionLooksLive(token: string | undefined, now = Date.now()): boolean {
  if (!token) return false;
  const part = token.split(".")[1];
  if (!part || part.length > 4096) return false;
  try {
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(atob(b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), "=")));
    return typeof payload?.exp === "number" && payload.exp * 1000 > now;
  } catch {
    return false;
  }
}
