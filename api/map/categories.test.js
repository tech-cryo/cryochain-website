// SEN-179: the page shows the app's own categories, and the schemas let them through. Run with: npm test.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { validateData } from "../_lib/validate.js";

const html = fs.readFileSync(new URL("../../supply-map.html", import.meta.url), "utf8");
const grab = (from, to) => { const a = html.indexOf(from), b = html.indexOf(to, a); assert.ok(a >= 0 && b > a, `page code not found: ${from}`); return html.slice(a, b); };

// Load the page's own category code (not a copy) into a small sandbox.
function sandbox() {
  const styles = [];
  const el = { id: "", textContent: "" };
  const ctx = {
    document: { getElementById: () => styles[0] || null, createElement: () => el, head: { appendChild: (e) => styles.push(e) } },
  };
  vm.createContext(ctx);
  vm.runInContext(grab("var CATS = [", "function isProduce"), ctx);
  vm.runInContext(grab("var CAT_DESC = [", "function cvar"), ctx);
  vm.runInContext(grab("/* Categories the page does not know yet (SEN-179)", "function normProduct("), ctx);
  return { ctx, styles, run: (code) => vm.runInContext(code, ctx) };
}

test("a category the page does not know is added, with its own colour and place in the order", () => {
  const s = sandbox();
  assert.equal(s.run("CATS.length"), 7);
  const i = s.run("catIndex('Grains & Cereals')");
  assert.equal(i, 7);
  assert.equal(s.run("CATS[7]"), "Grains & Cereals");
  assert.equal(s.run("CAT_ORDER.includes(7)"), true);
  assert.equal(s.run("CAT_L.length"), 8);
  assert.equal(s.run("CAT_D.length"), 8);
  assert.equal(s.run("CAT_DESC.length"), 8);
  assert.notEqual(s.run("CAT_L[7]"), s.run("CAT_L[1]"), "not the Vegetables colour");
  assert.match(s.styles[0].textContent, /--c7:/, "the page gets a colour variable for it, light and dark");
  assert.match(s.styles[0].textContent, /data-theme="dark"/);
});

test("a known category keeps its index, whatever the letter case", () => {
  const s = sandbox();
  assert.equal(s.run("catIndex('vegetables')"), 1);
  assert.equal(s.run("catIndex('Tubers')"), 5);
  assert.equal(s.run("CATS.length"), 7);
});

test("the same new category is added once", () => {
  const s = sandbox();
  assert.equal(s.run("catIndex('Roots & Tubers')"), 7);
  assert.equal(s.run("catIndex('roots & tubers')"), 7);
  assert.equal(s.run("CATS.length"), 8);
});

test("cost profile is picked by name: grains and pulses staple, roots tuber, anything else veg", () => {
  const s = sandbox();
  for (const [n, k] of [["Grains & Cereals", "staple"], ["Pulses & Legumes", "staple"], ["Roots & Tubers", "tuber"], ["Herbs", "veg"]]) {
    assert.equal(s.run(`CAT_KIND[catIndex(${JSON.stringify(n)})]`), k, n);
  }
});

test("no category gives -1 (the caller falls back), and markup in a name is stripped", () => {
  const s = sandbox();
  assert.equal(s.run("catIndex('')"), -1);
  assert.equal(s.run("catIndex(null)"), -1);
  const i = s.run("catIndex('<img src=x onerror=alert(1)>Spices')");
  assert.ok(!/[<>=]/.test(s.run(`CATS[${i}]`)), "no markup can reach the page");
});

const lot = { product: "Rice", country: "GH", region: "Northern", grade: "A", tons: 3, farmers: 3 };
const supply = (l) => ({ lots: [l], regions: [], hubs: [], source: "CryoChain app", updated_at: "2026-12-21T09:00:00Z" });
test("schema: a supply lot may carry the app's category name", () => {
  assert.equal(validateData("supply", supply({ ...lot, category: "Grains & Cereals" })), null);
  assert.notEqual(validateData("supply", supply({ ...lot, category: "x".repeat(41) })), null, "longer than 40 is refused");
  assert.notEqual(validateData("supply", supply({ ...lot, category: 5 })), null);
});

test("schema: a fleet job category is any short string, not a list of seven", () => {
  const job = { id: "j1", status: "scheduled", pickup: { name: "Ashanti", country: "GH", lat: 6.7, lon: -1.6 }, delivery: { name: "Greater Accra", country: "GH", lat: 5.8, lon: -0.1 } };
  const fleet = (category) => ({ trucks: [], jobs: [{ ...job, category }] });
  assert.equal(validateData("fleet", fleet("Grains & Cereals")), null);
  assert.equal(validateData("fleet", fleet("Fruit")), null);
  assert.notEqual(validateData("fleet", fleet("y".repeat(41))), null);
});

test("schema: a lot may have no grade and one farmer (SEN-179), but a grade C is still refused", () => {
  const { grade, ...noGrade } = lot;
  assert.equal(validateData("supply", supply({ ...noGrade, farmers: 1 })), null);
  const withRegion = { ...supply({ ...noGrade, farmers: 1 }), regions: [{ country: "GH", name: "Northern", lat: 9.4, lon: -1, farmers: 1 }] };
  assert.equal(validateData("supply", withRegion), null);
  assert.notEqual(validateData("supply", supply({ ...lot, grade: "C" })), null);
  assert.notEqual(validateData("supply", supply({ ...noGrade, farmers: 0 })), null);
});
