// Local server: serves dist/ and mounts the api/ handlers like Vercel does. Not deployed.
//   npm run build && node --env-file=.env scripts/dev-server.mjs        then open http://localhost:3000/supply-map.html
// supply-map.html is read from the repo root and gets the public key derived from MAP_SIGNING_PRIVATE_KEY,
// so MAP_PUBLIC_KEYS is not needed locally. Without a Redis URL the rate limiter uses memory.
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { createPublicKey, createPrivateKey } from "node:crypto";
import { injectMapKeys } from "./map-keys.mjs";

const ROOT = process.cwd(), DIST = path.join(ROOT, "dist"), PORT = Number(process.env.PORT) || 3000;
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".xml": "application/xml" };
const API = { "/api/map/feed": "../api/map/feed.js", "/api/map/fleet": "../api/map/fleet.js", "/api/ai/messages": "../api/ai/messages.js" };

function publicKeys() {
  const pem = (process.env.MAP_SIGNING_PRIVATE_KEY || "").replace(/\\n/g, "\n"), kid = process.env.MAP_SIGNING_KID;
  if (!pem || !kid) return undefined; // page stays on sample data
  const { x, y } = createPublicKey(createPrivateKey(pem)).export({ format: "jwk" });
  return JSON.stringify({ [kid]: { kty: "EC", crv: "P-256", x, y } });
}

http.createServer(async (req, res) => {
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(b)); return res; };
  req.headers["x-vercel-forwarded-for"] ||= req.socket.remoteAddress.replace("::ffff:", "");
  const { pathname, searchParams } = new URL(req.url, "http://x");
  req.query = Object.fromEntries(searchParams);
  try {
    if (API[pathname]) return await (await import(API[pathname])).default(req, res);
    let rel = decodeURIComponent(pathname === "/" ? "/index.html" : pathname);
    // Never serve dotfiles or key files: the build copies .env and *.pem into dist/.
    if (rel.split("/").some((p) => p.startsWith(".")) || /\.(pem|key|docx)$/i.test(rel)) return res.status(404).end("Not found");
    if (rel === "/supply-map.html") {
      const html = injectMapKeys(await fs.readFile(path.join(ROOT, "supply-map.html"), "utf8"), publicKeys());
      res.setHeader("Content-Type", TYPES[".html"]); return res.end(html);
    }
    const file = path.join(DIST, rel);
    if (!file.startsWith(DIST + path.sep)) return res.status(404).end("Not found");
    res.setHeader("Content-Type", TYPES[path.extname(file)] || "application/octet-stream");
    res.end(await fs.readFile(file));
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "EISDIR") return res.status(404).end("Not found");
    console.error(e); res.status(500).end("Server error");
  }
}).listen(PORT, () => console.log(`http://localhost:${PORT}/supply-map.html  (env: ${process.env.MAP_SIGNING_KID ? "signing key set" : "NO signing key: sample data only"})`));
