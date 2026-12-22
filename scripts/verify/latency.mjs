// Measures response times (SEN-166, check 5).  node scripts/verify/latency.mjs <url> [calls=200]
// Counts only answers with status 200. The limiter allows 6 (feed) or 12 (fleet) calls a minute from one address, so to
// measure 200 calls run it against a preview where the limit is raised, or a local server with a permissive limiter.
const url = process.argv[2];
const n = Number(process.argv[3] || 200);
if (!url) { console.error("Usage: node scripts/verify/latency.mjs <url> [calls]"); process.exit(2); }
const times = [], codes = {};
for (let i = 0; i < n; i++) {
  const t = performance.now();
  const r = await fetch(url, { cache: "no-store" });
  await r.arrayBuffer();
  codes[r.status] = (codes[r.status] || 0) + 1;
  if (r.status === 200) times.push(performance.now() - t);
}
times.sort((a, b) => a - b);
const pct = (p) => (times.length ? times[Math.min(times.length - 1, Math.floor(p * times.length))].toFixed(1) : "n/a");
console.log(JSON.stringify({ url, calls: n, statuses: codes, ok: times.length, p50_ms: pct(0.5), p95_ms: pct(0.95), max_ms: times.length ? times[times.length - 1].toFixed(1) : "n/a" }));
