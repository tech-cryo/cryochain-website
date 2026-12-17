// Privacy scan for the public feeds (SEN-166). Pure functions, used by privacy-scan.mjs and by the tests.
// It looks at the data inside a signed envelope and reports anything that should never be public.

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const PHONE = /\+?\d[\d\s-]{9,}\d/;
const PLATE = /\b[A-Z]{2,3}[ -]?\d{3,4}[ -]?[A-Z]{0,2}\b/; // for example GR-1234-21 or DEMO-1
const NEVER_KEYS = /farmer|phone|driver|plate|buyer|order|lot_id|address|email|wallet|momo|name_of|owner/i;
const COORD_KEYS = new Set(["lat", "lon", "lng"]);

export function decodeEnvelope(env) {
  const json = Buffer.from(String(env.payload).replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  return JSON.parse(json);
}

function walk(value, path, visit) {
  visit(value, path);
  if (Array.isArray(value)) value.forEach((v, i) => walk(v, `${path}[${i}]`, visit));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) walk(v, `${path}.${k}`, visit);
}

const decimals = (n) => { const m = /\.(\d+)/.exec(String(n)); return m ? m[1].length : 0; };

// kind is "supply" or "fleet". Returns a list of findings, empty when clean.
export function scanData(data, kind) {
  const findings = [];
  const add = (rule, path, detail) => findings.push({ rule, path, detail });
  walk(data, "data", (v, path) => {
    const key = path.split(".").pop().replace(/\[\d+\]$/, "");
    if (typeof v === "string") {
      if (UUID.test(v)) add("uuid", path, "looks like a real id");
      if (EMAIL.test(v)) add("email", path, "looks like an email address");
      if (PHONE.test(v)) add("phone", path, "looks like a phone number");
      if (PLATE.test(v) && key !== "updated_at") add("plate", path, "looks like a number plate");
    }
    if (typeof v === "number" && COORD_KEYS.has(key) && decimals(v) > 1) add("coordinate", path, `${v} has more than 1 decimal`);
    if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const k of Object.keys(v)) if (NEVER_KEYS.test(k) && k !== "farmers") add("field", `${path}.${k}`, "a field that should never be public");
    }
  });
  if (kind === "supply") {
    (data.lots || []).forEach((l, i) => { if (!(l.farmers >= 3)) add("small-cell", `data.lots[${i}]`, `only ${l.farmers} farmers`); if (l.grade !== "A" && l.grade !== "B") add("grade", `data.lots[${i}]`, `grade ${l.grade}`); });
    (data.regions || []).forEach((r, i) => { if (r.farmers != null && !(r.farmers >= 3)) add("small-cell", `data.regions[${i}]`, `only ${r.farmers} farmers`); });
  }
  return findings;
}

export function scanEnvelope(env, kind) {
  const body = decodeEnvelope(env);
  const findings = scanData(body.data, kind);
  if (body.scope && body.scope.role !== "public") findings.push({ rule: "scope", path: "scope.role", detail: String(body.scope.role) });
  if (body.scope && body.scope.org_name !== "CryoChain") findings.push({ rule: "scope", path: "scope.org_name", detail: "a name other than CryoChain" });
  return findings;
}
