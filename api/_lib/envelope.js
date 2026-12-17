// Signed envelopes for the supply map (SEN-162). Same format as the client's server/envelope.ts and what the page checks:
// ES256 (ECDSA P-256, SHA-256, raw r and s) over "cryochain-<purpose>.v1.<payload>".
// The private key lives only in Vercel env vars. This file never logs or returns it.
import { createPrivateKey, sign } from "node:crypto";

const b64u = (b) => Buffer.from(b).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// Vercel env values often hold the PEM on one line with \n written out. Accept both.
export function loadSigningKey(kid, pem) {
  if (!kid || !/^[A-Za-z0-9._-]{1,40}$/.test(kid)) throw new Error("MAP_SIGNING_KID is missing or not valid.");
  const privateKey = createPrivateKey(String(pem || "").replace(/\\n/g, "\n"));
  if (privateKey.asymmetricKeyType !== "ec" || privateKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("The map signing key must be an EC P-256 key.");
  }
  return { kid, privateKey };
}

export function signEnvelope(purpose, data, scope, key, audienceHost, ttlSeconds, nowMs = Date.now()) {
  if (purpose !== "data" && purpose !== "fleet") throw new Error("Unknown purpose.");
  if (!audienceHost) throw new Error("An audience host is required.");
  if (!(ttlSeconds >= 10 && ttlSeconds <= 900)) throw new Error("ttlSeconds must be between 10 and 900.");
  const now = Math.floor(nowMs / 1000);
  const payload = b64u(Buffer.from(JSON.stringify({ aud: audienceHost, iat: now, exp: now + ttlSeconds, scope, data }), "utf8"));
  const sig = sign("sha256", Buffer.from(`cryochain-${purpose}.v1.${payload}`, "utf8"), { key: key.privateKey, dsaEncoding: "ieee-p1363" });
  return { v: 1, alg: "ES256", kid: key.kid, payload, sig: b64u(sig) };
}
