#!/usr/bin/env node
/**
 * Benchmark the monthly JSON row compaction hot path used by loadAccountMonth.
 *
 * The fixed-key strategy mirrors the previous implementation. The enumerable
 * strategy mirrors compactInsightRow after the optimization. Both strategies
 * use the same 45-field source allowlist and 12-field raw_insights allowlist.
 * The synthetic fixture models 120,060 daily rows (365-day Ads Manager scale).
 *
 * The output comparison ignores object property insertion order, but checks
 * every retained/dropped key and retained value reference for exact equality.
 * Timings are informational only; the benchmark never fails on a noisy ratio.
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

const SOURCE_FIELDS = new Set([
  "account_id", "account_name", "account_currency", "level",
  "campaign_id", "campaign_name", "adset_id", "adset_name",
  "ad_id", "ad_name", "date_start", "date_stop",
  "spend", "impressions", "clicks",
  "message_results", "results", "lead_results", "action_totals",
  "frequency", "cost_per_thruplay", "result_type", "actions",
  "ctr", "cpc", "cpm", "reach",
  "unique_clicks", "inline_link_clicks", "inline_link_click_ctr",
  "cost_per_inline_link_click", "outbound_clicks", "outbound_clicks_ctr",
  "cost_per_outbound_click",
  "video_play_actions", "video_30_sec_watched_actions",
  "video_p25_watched_actions", "video_p50_watched_actions",
  "video_p75_watched_actions", "video_p95_watched_actions",
  "video_p100_watched_actions", "purchase_roas", "quality_ranking",
  "engagement_rate_ranking", "conversion_rate_ranking"
]);
const RAW_FIELDS = new Set([
  "actions", "video_play_actions", "video_30_sec_watched_actions",
  "video_p25_watched_actions", "video_p50_watched_actions",
  "video_p75_watched_actions", "video_p95_watched_actions",
  "video_p100_watched_actions", "quality_ranking",
  "engagement_rate_ranking", "conversion_rate_ranking", "purchase_roas"
]);
const MONTHLY_PAYLOAD_ROWS = 120_060;
const RUNS = Math.max(3, Number(process.env.COMPACTION_BENCH_RUNS || 7));
const WARMUPS = 2;
const hasOwn = (object, key) =>
  Object.prototype.hasOwnProperty.call(object, key);

function makeRows() {
  return Array.from({ length: MONTHLY_PAYLOAD_ROWS }, (_, index) => ({
    account_id: "100001",
    account_name: "Synthetic account",
    account_currency: "VND",
    level: "campaign",
    campaign_id: "600000000000" + (index % 10_001),
    campaign_name: "Synthetic Campaign " + (index % 10_001),
    date_start: "2026-01-01",
    date_stop: "2026-01-01",
    spend: index % 10_000,
    impressions: index % 50_000,
    clicks: index % 500,
    action_totals: {
      lead: index % 7,
      post_engagement: index % 11,
      landing_page_view: index % 5
    },
    frequency: 1.2,
    cost_per_thruplay: 1500,
    result_type: "lead",
    unique_clicks: index % 300,
    inline_link_clicks: index % 250,
    outbound_clicks: index % 150,
    ctr: 2.3,
    cpc: 1200,
    cpm: 3500,
    account_unknown: "drop",
    internal_debug: { drop: true },
    raw_insights: {
      actions: [{ action_type: "lead", value: String(index % 7) }],
      video_play_actions: [{
        action_type: "video_view",
        value: String(index % 100)
      }],
      purchase_roas: [{
        action_type: "omni_purchase",
        value: String(1 + index % 4)
      }],
      unneeded: { payload: "drop" }
    }
  }));
}

function compactFixedKeys(row) {
  const compact = {};
  for (const key of SOURCE_FIELDS) {
    if (hasOwn(row, key)) compact[key] = row[key];
  }

  const rawInsights = row.raw_insights;
  if (
    rawInsights && typeof rawInsights === "object" &&
    !Array.isArray(rawInsights)
  ) {
    const raw = {};
    let found = false;
    for (const key of RAW_FIELDS) {
      if (hasOwn(rawInsights, key)) {
        raw[key] = rawInsights[key];
        found = true;
      }
    }
    if (found) compact.raw_insights = raw;
  }
  return compact;
}

function compactEnumerableFields(row) {
  const compact = {};
  for (const key in row) {
    if (hasOwn(row, key) && SOURCE_FIELDS.has(key)) {
      compact[key] = row[key];
    }
  }

  const rawInsights = row.raw_insights;
  if (
    rawInsights && typeof rawInsights === "object" &&
    !Array.isArray(rawInsights)
  ) {
    const raw = {};
    let found = false;
    for (const key in rawInsights) {
      if (hasOwn(rawInsights, key) && RAW_FIELDS.has(key)) {
        raw[key] = rawInsights[key];
        found = true;
      }
    }
    if (found) compact.raw_insights = raw;
  }
  return compact;
}

function assertEquivalent(actual, expected, rowIndex) {
  const actualKeys = Object.keys(actual).sort();
  const expectedKeys = Object.keys(expected).sort();
  assert.deepEqual(actualKeys, expectedKeys, "top-level fields at row " + rowIndex);

  for (const key of expectedKeys) {
    if (key !== "raw_insights") {
      assert.strictEqual(actual[key], expected[key], key + " at row " + rowIndex);
      continue;
    }
    const actualRaw = actual.raw_insights;
    const expectedRaw = expected.raw_insights;
    const actualRawKeys = Object.keys(actualRaw).sort();
    const expectedRawKeys = Object.keys(expectedRaw).sort();
    assert.deepEqual(
      actualRawKeys,
      expectedRawKeys,
      "raw_insights fields at row " + rowIndex
    );
    for (const rawKey of expectedRawKeys) {
      assert.strictEqual(
        actualRaw[rawKey],
        expectedRaw[rawKey],
        rawKey + " at row " + rowIndex
      );
    }
  }
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
}

const rows = makeRows();
const expected = rows.map(compactFixedKeys);
const timings = { fixed_whitelist: [], enumerate_own_fields: [] };

for (let run = 0; run < WARMUPS + RUNS; run++) {
  const strategies = run % 2 === 0
    ? [
        ["fixed_whitelist", compactFixedKeys],
        ["enumerate_own_fields", compactEnumerableFields]
      ]
    : [
        ["enumerate_own_fields", compactEnumerableFields],
        ["fixed_whitelist", compactFixedKeys]
      ];

  for (const [name, strategy] of strategies) {
    const startedAt = performance.now();
    const compacted = new Array(rows.length);
    for (let index = 0; index < rows.length; index++) {
      compacted[index] = strategy(rows[index]);
    }
    const elapsedMs = performance.now() - startedAt;

    for (let index = 0; index < compacted.length; index++) {
      assertEquivalent(compacted[index], expected[index], index);
    }
    if (run >= WARMUPS) timings[name].push(elapsedMs);
  }
}

const fixedMedian = median(timings.fixed_whitelist);
const enumerableMedian = median(timings.enumerate_own_fields);
console.log(JSON.stringify({
  benchmark: "monthly_json_row_compaction",
  source_rows: rows.length,
  source_whitelist_fields: SOURCE_FIELDS.size,
  raw_insights_whitelist_fields: RAW_FIELDS.size,
  runs_per_strategy: RUNS,
  warmup_runs: WARMUPS,
  median_ms: {
    fixed_whitelist: Number(fixedMedian.toFixed(2)),
    enumerate_own_fields: Number(enumerableMedian.toFixed(2))
  },
  elapsed_time_reduction_percent: Number(
    ((1 - enumerableMedian / fixedMedian) * 100).toFixed(1)
  ),
  exact_compacted_fields_and_values: true,
  scope_note: "Synthetic JavaScript CPU benchmark for the monthly JSON compaction loop. It excludes JSON.parse, network fetch, browser rendering, real-device performance, and actual production payload distribution."
}, null, 2));
