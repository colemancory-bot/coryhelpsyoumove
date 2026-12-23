// The search bar's plain-words parser (app.js parseNaturalQuery) decides
// whether typed text is an address or MLS number for the server's text lookup
// ({query}) or a sentence of filters. These run the self-contained block
// between its markers, plus the looser retries for a text query that found
// nothing (_srLooserTexts).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const src = readFileSync(new URL("../app.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const begin = src.indexOf("// -- plain-words parser: begin --");
const end = src.indexOf("// -- plain-words parser: end --");
assert.ok(begin > 0 && end > begin, "app.js plain-words parser markers");
const app = {};
vm.runInNewContext(
  src.slice(begin, end) + "\n__out.parse = parseNaturalQuery; __out.looser = _srLooserTexts;",
  { __out: app },
);
// vm results come from another realm: compare as plain JSON.
const plain = (v) => JSON.parse(JSON.stringify(v));

test("a house number and street words go to the address lookup, with or without a suffix", () => {
  for (const q of [
    "32 Moss Creek",
    "32 moss creek rd",
    "145 Bear Lake",
    "32 Moss Creek Sylva",
    "123 Laurel Ridge Rd",
    "77 Cabin Creek",
    "12 Lake Forest",
    "32 Moss Creek Road Sylva NC",
  ]) {
    const p = app.parse(q);
    assert.equal(p.query, q, q);
    assert.deepEqual(plain(p.soon), [], q);
    assert.equal(p.understood, false, q);
  }
});

test("MLS numbers go to the lookup", () => {
  for (const q of ["CAR4123456", "mls# 26040123", "4123456"]) assert.equal(app.parse(q).query, q, q);
});

test("sentences with a filter in them stay plain-words searches", () => {
  const cases = {
    "3 bed under 500k near Sylva": { beds: "3", price: "0-500000", areas: ["Sylva"] },
    "2 acres in Franklin": { lot: "2-", areas: ["Franklin"] },
    "3 bedroom cabin": { beds: "3", type: "Cabin" },
    "500k cabin": { price: "0-500000", type: "Cabin" },
    "cabin with a creek under 400k": { type: "Cabin", price: "0-400000" },
    "2 bed 2 bath condo": { beds: "2", baths: "2", type: "Townhome / Condo" },
    "2 story cabin": { type: "Cabin" },
  };
  for (const [q, want] of Object.entries(cases)) {
    const p = app.parse(q);
    assert.equal(p.query, "", q);
    assert.equal(p.understood, true, q);
    for (const [k, v] of Object.entries(want)) assert.deepEqual(plain(p[k]), v, `${q}: ${k}`);
  }
  assert.deepEqual(plain(app.parse("cabin with a creek under 400k").soon), ["water on the land"]);
});

test("a number with a price word, $, k, or a unit is never an address", () => {
  for (const q of ["3 homes under 400k", "2 homes over $300,000", "1500 sq ft cabin", "1500 square feet in Sylva",
    "4 bedrooms Waynesville", "3 baths", "10 acres", "2 car garage in Waynesville"]) {
    const p = app.parse(q);
    assert.notEqual(p.query, q, q);
  }
});

test("words heard only as concepts are sent as text too, and keep their concepts", () => {
  for (const [q, soon] of [
    ["Moss Creek", ["water on the land"]],
    ["Lake Junaluska", ["water on the land"]],
    ["creek frontage", ["water on the land"]],
    ["2 car garage", ["garage"]],
  ]) {
    const p = app.parse(q);
    assert.equal(p.query, q, q);
    assert.deepEqual(plain(p.soon), soon, q);
    assert.equal(p.understood, false, q);
  }
});

test("understood sentences with concepts keep filters and the concept, no text", () => {
  const p = app.parse("3 bed cabin with a creek");
  assert.equal(p.query, "");
  assert.equal(p.beds, "3");
  assert.equal(p.type, "Cabin");
  assert.deepEqual(plain(p.soon), ["water on the land"]);
});

test("looser retries drop the last word, at most twice, keeping two words", () => {
  assert.deepEqual(plain(app.looser("32 Moss Creek Road Sylva NC")), ["32 Moss Creek Road Sylva", "32 Moss Creek Road"]);
  assert.deepEqual(plain(app.looser("32 Moss Creek Rdd")), ["32 Moss Creek", "32 Moss"]);
  assert.deepEqual(plain(app.looser("32 Moss Creek Rd, Sylva, NC")), ["32 Moss Creek Rd, Sylva", "32 Moss Creek Rd"]);
  assert.deepEqual(plain(app.looser("32 Moss")), []);
  assert.deepEqual(plain(app.looser("CAR4123456")), []);
  assert.deepEqual(plain(app.looser("")), []);
});

test("concept words keep two words that are not numbers", () => {
  assert.deepEqual(plain(app.looser("Lake Forest Drive", true)), ["Lake Forest"]);
  assert.deepEqual(plain(app.looser("Moss Creek", true)), []);
  assert.deepEqual(plain(app.looser("2 car garage", true)), []);
});
