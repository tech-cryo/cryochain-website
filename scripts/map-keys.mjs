// SEN-162: puts the public signing keys into the built supply-map.html, so a key change is a Vercel setting and not a commit.
// MAP_PUBLIC_KEYS is the JSON that scripts/make-keys.mjs prints: { "<kid>": { kty, crv, x, y } }.
// The keys are public. They are checked so a typo or a pasted private key fails the build instead of shipping.
const MARKER = "var KEYS = {};";
const B64URL_P256 = /^[A-Za-z0-9_-]{43}$/;

export function injectMapKeys(html, raw) {
  if (!raw || !raw.trim()) return html; // not set: the page stays on sample data
  let keys;
  try { keys = JSON.parse(raw); } catch { throw new Error("MAP_PUBLIC_KEYS is not valid JSON."); }
  const entries = keys && typeof keys === "object" && !Array.isArray(keys) ? Object.entries(keys) : [];
  const ok = entries.length > 0 && entries.every(([kid, k]) =>
    /^[A-Za-z0-9._-]{1,40}$/.test(kid) && k && k.kty === "EC" && k.crv === "P-256" &&
    B64URL_P256.test(k.x) && B64URL_P256.test(k.y) && !("d" in k));
  if (!ok) throw new Error('MAP_PUBLIC_KEYS must look like { "k2026-12": { "kty": "EC", "crv": "P-256", "x": "...", "y": "..." } }, public part only.');
  if (!html.includes(MARKER)) throw new Error(`supply-map.html no longer contains "${MARKER}".`);
  const json = JSON.stringify(keys).replace(/</g, "\\u003c");
  return html.replace(MARKER, () => `var KEYS = ${json};`);
}
