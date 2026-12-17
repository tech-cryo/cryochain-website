// Checks the app's answer against the SM1 schemas before anything is signed (SEN-162).
import { createRequire } from "node:module";
import Ajv2020 from "ajv/dist/2020.js";

const require = createRequire(import.meta.url);
const ajv = new Ajv2020({ allErrors: false, strict: false });
const checks = {
  supply: ajv.compile(require("../../docs/schema/supply.schema.json")),
  fleet: ajv.compile(require("../../docs/schema/fleet.schema.json")),
};

// Returns null when valid, otherwise a short reason for the server log (never sent to the browser).
export function validateData(kind, data) {
  const fn = checks[kind];
  if (fn(data)) return null;
  const e = fn.errors[0];
  return `${e.instancePath || "/"} ${e.message}`;
}
