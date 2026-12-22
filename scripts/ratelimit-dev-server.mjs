// Local test server for the limiter. Not deployed. Uses the in memory store, so no Redis is needed.
//   node scripts/ratelimit-dev-server.mjs        then, in another window:   bash scripts/ratelimit-check.sh http://localhost:8787/ 11
import http from "node:http";
import { limit } from "../api/_lib/ratelimit.js";

http.createServer(async (req, res) => {
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(b)); return res; };
  // Pretend to be Vercel: it sets this header from the real connection address.
  req.headers["x-vercel-forwarded-for"] ||= req.socket.remoteAddress.replace("::ffff:", "");
  if (!(await limit(req, res, { name: "claude" }))) return;
  res.json({ ok: true });
}).listen(8787, () => console.log("Limiter test server on http://localhost:8787 (claude preset, 10 per 60 s)"));
