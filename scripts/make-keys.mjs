// Makes the map signing key pair (SEN-162).  node scripts/make-keys.mjs k2026-12 [private-key-file]
// The private key goes to a file (default ./<kid>.private.pem) for you to paste into Vercel as MAP_SIGNING_PRIVATE_KEY,
// then delete the file. The public key prints as JSON for CRYOCHAIN_CONFIG.keys. Nothing secret is printed.
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";

const kid = process.argv[2];
if (!kid || !/^[A-Za-z0-9._-]{1,40}$/.test(kid)) { console.error("Usage: node scripts/make-keys.mjs <key id, for example k2026-12> [private-key-file]"); process.exit(1); }
const file = process.argv[3] || `${kid}.private.pem`;
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
const { x, y } = publicKey.export({ format: "jwk" });
console.log(`Private key written to ${file}. Put it in Vercel as MAP_SIGNING_PRIVATE_KEY, set MAP_SIGNING_KID=${kid}, then delete the file.`);
console.log("Public key for CRYOCHAIN_CONFIG.keys:");
console.log(JSON.stringify({ [kid]: { kty: "EC", crv: "P-256", x, y } }, null, 2));
