import assert from "node:assert/strict";
import { test } from "node:test";

import { sanitizePostgrestLike } from "./finance.js";

test("strips the comma that would inject an extra PostgREST OR-condition", () => {
  const injected = "coffee,amount_cents.gte.0,category.eq.rent";
  const cleaned = sanitizePostgrestLike(injected);
  // The comma is what lets a value smuggle in a second filter condition.
  assert.ok(!cleaned.includes(","));
  // Dots are legal inside merchant names and inside the ilike value segment,
  // so they are deliberately preserved.
  assert.ok(cleaned.includes("coffee"));
});

test("removes parentheses, quotes, backslashes and ilike wildcards", () => {
  const injected = `x%')--,foo.eq.(bar`;
  const cleaned = sanitizePostgrestLike(injected);
  for (const bad of [",", "(", ")", "%", "*", "'", '"', "\\"]) {
    assert.ok(!cleaned.includes(bad), `expected ${bad} to be removed`);
  }
});

test("preserves an ordinary merchant substring", () => {
  assert.equal(sanitizePostgrestLike("  Blue Bottle  "), "Blue Bottle");
});
