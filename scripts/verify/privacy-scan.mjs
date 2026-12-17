// Downloads both public feeds and scans them (SEN-166, check 11).
//   node scripts/verify/privacy-scan.mjs https://your-site.example
import { scanEnvelope } from "./privacy.js";

const base = (process.argv[2] || "").replace(/\/$/, "");
if (!base) { console.error("Usage: node scripts/verify/privacy-scan.mjs <site url>"); process.exit(2); }
let bad = 0;
for (const [kind, path] of [["supply", "/api/map/feed"], ["fleet", "/api/map/fleet"]]) {
  const r = await fetch(base + path);
  if (!r.ok) { console.log(`${kind}: HTTP ${r.status}`); bad++; continue; }
  const env = await r.json();
  const findings = scanEnvelope(env, kind);
  const n = kind === "supply" ? JSON.stringify(JSON.parse(Buffer.from(env.payload, "base64url")).data.lots?.length) + " rows" : JSON.stringify(JSON.parse(Buffer.from(env.payload, "base64url")).data.trucks?.length) + " trucks";
  console.log(`${kind}: ${findings.length === 0 ? "clean" : findings.length + " finding(s)"} (${n})`);
  for (const f of findings) console.log(`  ${f.rule} at ${f.path}: ${f.detail}`);
  bad += findings.length;
}
process.exit(bad ? 1 : 0);
