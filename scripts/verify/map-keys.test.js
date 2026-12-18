import test from "node:test";
import assert from "node:assert/strict";
import { injectMapKeys } from "../map-keys.mjs";

const X = "xB6v1fghfordxkFVGB5zPzK35F6smCZdXMpRLd70Fng", Y = "gzrti26ue8a2YH5VpAhjbOODLi5SyKcIGpnxMJenu4Y";
const good = JSON.stringify({ "k2026-12": { kty: "EC", crv: "P-256", x: X, y: Y } });
const html = "<script>var KEYS = {}; /* note */</script>";

test("unset or blank leaves the page on sample data", () => {
  assert.equal(injectMapKeys(html, undefined), html);
  assert.equal(injectMapKeys(html, "  "), html);
});

test("a valid public key is written into the page", () => {
  const out = injectMapKeys(html, good);
  assert.match(out, /var KEYS = \{"k2026-12":\{"kty":"EC","crv":"P-256","x":"xB6v/);
  assert.ok(out.endsWith("/* note */</script>"));
});

test("bad input fails the build", () => {
  assert.throws(() => injectMapKeys(html, "not json"), /not valid JSON/);
  assert.throws(() => injectMapKeys(html, "{}"), /must look like/);
  assert.throws(() => injectMapKeys(html, good.replace('"P-256"', '"P-384"')), /must look like/);
  assert.throws(() => injectMapKeys(html, JSON.stringify({ k: { kty: "EC", crv: "P-256", x: X, y: Y, d: X } })), /must look like/);
  assert.throws(() => injectMapKeys("<script>var KEYS = {a:1};</script>", good), /no longer contains/);
});
