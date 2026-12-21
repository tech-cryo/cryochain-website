import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { scanData, scanEnvelope } from "./privacy.js";

const supply = JSON.parse(fs.readFileSync(new URL("../../docs/examples/supply-feed.example.json", import.meta.url)));
const fleet = JSON.parse(fs.readFileSync(new URL("../../docs/examples/fleet-feed.example.json", import.meta.url)));
const rules = (f) => f.map((x) => x.rule).sort();

test("the documented example feeds are clean", () => {
  assert.deepEqual(scanData(supply, "supply"), []);
  assert.deepEqual(scanData(fleet, "fleet"), []);
});

test("it finds ids, emails, phone numbers and plates", () => {
  const bad = structuredClone(fleet);
  bad.trucks[0].label = "Truck 123e4567-e89b-12d3-a456-426614174000";
  bad.trucks[0].type = "kofi@example.com";
  bad.jobs[0].pickup.name = "+233 20 123 4567";
  bad.trucks[1].label = "GR-1234-21";
  assert.deepEqual([...new Set(rules(scanData(bad, "fleet")))], ["email", "phone", "plate", "uuid"]); // a uuid also looks like a long number, so it can be reported twice
});

test("it finds coordinates with more than one decimal, in any place", () => {
  const bad = structuredClone(fleet);
  bad.trucks[0].lat = 6.1234;
  bad.jobs[0].delivery.lon = -0.187;
  assert.deepEqual(rules(scanData(bad, "fleet")), ["coordinate", "coordinate"]);
});

test("it finds fields that should never be public", () => {
  const bad = structuredClone(fleet);
  bad.trucks[0].driver_id = "x";
  bad.jobs[0].buyer_name = "y";
  bad.jobs[0].order_id = "z";
  assert.equal(rules(scanData(bad, "fleet")).filter((r) => r === "field").length, 3);
});

test("it finds a grade that is not A or B, and lets a row or region with one farmer through (SEN-179)", () => {
  const bad = structuredClone(supply);
  bad.lots[0].farmers = 2;
  bad.lots[1].grade = "C";
  bad.regions[0].farmers = 1;
  assert.deepEqual(rules(scanData(bad, "supply")), ["grade"]);
  const noGrade = structuredClone(supply);
  delete noGrade.lots[0].grade;
  assert.deepEqual(rules(scanData(noGrade, "supply")), [], "a lot with no grade is fine");
});

test("it reads an envelope and checks the scope", () => {
  const payload = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  assert.deepEqual(scanEnvelope({ payload: payload({ scope: { role: "public", org_name: "CryoChain" }, data: fleet }) }, "fleet"), []);
  assert.deepEqual(rules(scanEnvelope({ payload: payload({ scope: { role: "public", org_name: "Acme Foods" }, data: fleet }) }, "fleet")), ["scope"]);
});
