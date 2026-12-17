// Server to server call to the app's landing-feed Edge Function (SEN-161), signed with a shared secret.
// Signature: hex HMAC-SHA256 over  METHOD \n /ROUTE \n TIMESTAMP  where ROUTE is supply or fleet (not the full URL path, because
// the platform adds its own prefix in front of the function name) and TIMESTAMP is unix seconds, sent as x-landing-ts.
import crypto from "node:crypto";

export function signCall(secret, method, route, ts) {
  return crypto.createHmac("sha256", secret).update(`${method}\n/${route}\n${ts}`).digest("hex");
}

export async function callLandingFeed(route, { env = process.env, fetchImpl = fetch, nowMs = Date.now(), timeoutMs = 5000 } = {}) {
  const base = env.LANDING_FEED_URL, secret = env.LANDING_FEED_SECRET;
  if (!base || !secret) throw new Error("The app feed is not configured.");
  const url = new URL(base.replace(/\/$/, "") + "/" + route);
  const ts = String(Math.floor(nowMs / 1000));
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetchImpl(url, {
      method: "GET",
      headers: { "x-landing-ts": ts, "x-landing-sig": signCall(secret, "GET", route, ts), accept: "application/json" },
      signal: ctl.signal,
      redirect: "error",
    });
    if (!r.ok) throw new Error(`The app feed answered ${r.status}.`);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}
