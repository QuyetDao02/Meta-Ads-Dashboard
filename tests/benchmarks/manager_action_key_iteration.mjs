#!/usr/bin/env node
/**
 * Compare Object.keys() with for...in + hasOwn for the action_totals map scan
 * used by Ads Manager on a synthetic 365-day / 120,060-row workload.
 * The dataset is constructed outside the timed section.
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

const ROWS = 120_060;
const ACTION_TYPES = [
  "messaging_conversation_started_7d",
  "onsite_conversion.messaging_conversation_started",
  "lead",
  "onsite_conversion.lead_grouped",
  "post_engagement",
  "post_save",
  "purchase",
  "landing_page_view",
  "mobile_app_install",
  "add_to_cart",
  "comment",
  "post_reaction",
  "video_view",
  "link_click",
  "page_engagement",
  "onsite_conversion.messaging_first_reply",
  "onsite_conversion.group_join",
  "offsite_conversion.fb_pixel_lead",
  "omni_purchase",
  "omni_add_to_cart",
  "omni_view_content",
  "onsite_conversion.lead",
  "onsite_conversion.purchase",
  "onsite_conversion.add_to_cart"
];
const WARMUPS = 2;
const RUNS = 9;
const hasOwn = (object, key) =>
  Object.prototype.hasOwnProperty.call(object, key);

function makeRows() {
  return Array.from({ length: ROWS }, (_, rowIndex) => {
    const totals = {};
    const count = 2 + ((rowIndex * 7) % 13);
    const first = (rowIndex * 11) % ACTION_TYPES.length;
    for (let offset = 0; offset < count; offset++) {
      const actionType = ACTION_TYPES[(first + offset * 3) % ACTION_TYPES.length];
      const value = (rowIndex + offset * 17) % 31 === 0
        ? 0
        : ((rowIndex * 13 + offset * 19) % 10_000) / 10;
      totals[actionType] = value;
    }
    // Object.keys() and for...in + hasOwn must both ignore inherited fields.
    if (rowIndex % 97 === 0) {
      Object.setPrototypeOf(totals, { inherited_action_must_be_ignored: 123456 });
    }
    return totals;
  });
}

const rows = makeRows();

function scanObjectKeys() {
  const aggregate = Object.create(null);
  let scannedKeys = 0;
  for (const totals of rows) {
    const keys = Object.keys(totals);
    for (const key of keys) {
      aggregate[key] = (aggregate[key] || 0) + (Number(totals[key]) || 0);
      scannedKeys++;
    }
  }
  return { aggregate, scannedKeys };
}

function scanForInOwn() {
  const aggregate = Object.create(null);
  let scannedKeys = 0;
  for (const totals of rows) {
    for (const key in totals) {
      if (!hasOwn(totals, key)) continue;
      aggregate[key] = (aggregate[key] || 0) + (Number(totals[key]) || 0);
      scannedKeys++;
    }
  }
  return { aggregate, scannedKeys };
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
}

const expected = scanObjectKeys();
const candidate = scanForInOwn();
assert.equal(candidate.scannedKeys, expected.scannedKeys);
assert.deepEqual(candidate.aggregate, expected.aggregate);
assert.equal(
  Object.hasOwn(candidate.aggregate, "inherited_action_must_be_ignored"),
  false
);

const timings = { object_keys: [], for_in_own: [] };
for (let run = 0; run < WARMUPS + RUNS; run++) {
  const strategies = run % 2 === 0
    ? [["object_keys", scanObjectKeys], ["for_in_own", scanForInOwn]]
    : [["for_in_own", scanForInOwn], ["object_keys", scanObjectKeys]];
  for (const [name, strategy] of strategies) {
    const startedAt = performance.now();
    const result = strategy();
    const elapsedMs = performance.now() - startedAt;
    assert.equal(result.scannedKeys, expected.scannedKeys);
    assert.deepEqual(result.aggregate, expected.aggregate);
    if (run >= WARMUPS) timings[name].push(elapsedMs);
  }
}

const oldMedian = median(timings.object_keys);
const newMedian = median(timings.for_in_own);
console.log(JSON.stringify({
  benchmark: "ads_manager_action_totals_key_iteration",
  source_rows: rows.length,
  action_types: ACTION_TYPES.length,
  own_action_keys_scanned: expected.scannedKeys,
  average_own_keys_per_row: Number((expected.scannedKeys / ROWS).toFixed(2)),
  inherited_property_fixture_rows: Math.ceil(ROWS / 97),
  runs_per_strategy: RUNS,
  warmup_runs: WARMUPS,
  median_ms: {
    object_keys: Number(oldMedian.toFixed(2)),
    for_in_plus_has_own: Number(newMedian.toFixed(2))
  },
  elapsed_reduction_percent: Number(((1 - newMedian / oldMedian) * 100).toFixed(1)),
  temporary_key_arrays_created: {
    object_keys: ROWS,
    for_in_plus_has_own: 0
  },
  exact_aggregate_and_key_count_match: true,
  inherited_properties_ignored: true,
  scope_note: "Synthetic JavaScript CPU benchmark of the action_totals scan only; it excludes browser rendering, JSON parsing, network, monthly deduplication, and live Meta payload distribution."
}, null, 2));
