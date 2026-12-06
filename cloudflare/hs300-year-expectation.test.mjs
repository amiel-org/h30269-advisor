import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { DEFAULT_CONFIG } from "./lib/hs300-model.js";
import { buildYearExpectation } from "./hs300-year-expectation.mjs";

const committed = JSON.parse(readFileSync(new URL("../static/v2/hs300-year-expectation.json", import.meta.url), "utf8"));

test("the shipped one-year expectation matches a fresh computation", () => {
  assert.deepEqual(committed, buildYearExpectation());
});

test("the expectation stays internally consistent and honestly labelled", () => {
  const y = committed.one_year_from_empty;
  assert.equal(committed.config_version, DEFAULT_CONFIG.version);
  // The page loader unwraps a top-level data key, so this payload must not use one.
  assert.ok(!("data" in committed));
  assert.equal(committed.kind, "hs300-one-year-expectation");
  assert.equal(committed.account.start_state, "100% 现金、0 仓位");
  assert.ok(committed.full_sample.years > 1);
  assert.ok(y.windows > 100);
  assert.ok(y.min <= y.p25 && y.p25 <= y.median && y.median <= y.p75 && y.p75 <= y.max);
  for (const key of ["share_negative", "share_below_cash", "share_at_or_above_full_cagr", "share_no_trade"]) {
    assert.ok(y[key] >= 0 && y[key] <= 1, key);
  }
  // A single year from an empty account must never be presented as reaching the
  // full-sample CAGR; that is the whole point of this block.
  assert.ok(y.median < committed.full_sample.cagr);
  assert.ok(committed.yearly.length >= 10);
  assert.ok(committed.yearly.every((row) => row.avg_exposure >= 0 && row.avg_exposure <= 1));
  assert.ok(committed.latest_window && committed.model_first_year);
});
