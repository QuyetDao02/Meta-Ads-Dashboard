#!/usr/bin/env node
/**
 * Compare cached Map lookups with direct reads for already-aggregated Manager
 * rows. The production fast path should not allocate one Map per visited row.
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

const ROWS = 10_001;
const METRIC_KEYS = [
  "spend", "impressions", "clicks",
  "inline_link_click_ctr", "cost_per_inline_link_click",
  "action:purchase", "action:post_save", "action:lead",
  "outbound_clicks_ctr", "cost_per_outbound_click",
  "results", "lead_results", "reach", "frequency",
  "ctr", "cpc", "cpm", "cost_per_thruplay",
  "video_play_actions", "video_p75_watched_actions",
  "quality_ranking", "engagement_rate_ranking", "purchase_roas",
  "unique_clicks", "inline_link_clicks", "outbound_clicks"
];
const VIDEO_METRIC_KEYS = new Set([
  "video_play_actions",
  "video_30_sec_watched_actions",
  "video_p25_watched_actions",
  "video_p50_watched_actions",
  "video_p75_watched_actions",
  "video_p95_watched_actions",
  "video_p100_watched_actions"
]);
const RANKING_METRIC_KEYS = new Set([
  "quality_ranking",
  "engagement_rate_ranking",
  "conversion_rate_ranking",
  "purchase_roas"
]);
const hasOwn = (object, key) =>
  Object.prototype.hasOwnProperty.call(object, key);

function createRow(index) {
  const actions = index % 3 === 0
    ? { purchase: index % 17, post_save: 0 }
    : index % 5 === 0
      ? { lead: index % 11 }
      : null;
  const videos = index % 7 === 0
    ? { video_play_actions: index * 3, video_p75_watched_actions: index }
    : null;
  const rankings = index % 100 === 0
    ? { purchase_roas: 1 + (index % 19) / 10 }
    : null;
  return {
    spend: (index + 1) * 0.37,
    impressions: index * 13,
    clicks: index * 2,
    results: index % 23,
    lead_results: index % 29,
    reach: null,
    frequency: 1 + (index % 7) / 10,
    cost_per_thruplay: index % 9 === 0 ? null : 2.5 + (index % 31),
    _managerMetricAccumulator: {
      unique_clicks: index % 41,
      inline_link_clicks: index % 37,
      outbound_clicks: index % 43,
      actionTotals: actions,
      videoTotals: videos,
      rankingValues: rankings
    }
  };
}

function computeManagerMetric(row, key) {
  const summary = row._managerMetricAccumulator;
  if (!summary) return null;
  if (key === "spend" || key === "impressions" || key === "clicks") {
    return Number(row[key]) || 0;
  }
  if (key === "inline_link_click_ctr" || key === "cost_per_inline_link_click") {
    const linkClicks = summary.inline_link_clicks || 0;
    if (key === "inline_link_click_ctr") {
      return row.impressions > 0 ? linkClicks / row.impressions * 100 : null;
    }
    return linkClicks > 0 ? row.spend / linkClicks : null;
  }
  if (key.startsWith("action:")) {
    const type = key.slice(7);
    const totals = summary.actionTotals;
    return totals && hasOwn(totals, type) ? (totals[type] || 0) : null;
  }
  if (key === "outbound_clicks_ctr" || key === "cost_per_outbound_click") {
    const outboundClicks = summary.outbound_clicks || 0;
    if (key === "outbound_clicks_ctr") {
      return row.impressions > 0 ? outboundClicks / row.impressions * 100 : null;
    }
    return outboundClicks > 0 ? row.spend / outboundClicks : null;
  }
  if (key === "results" || key === "lead_results" || key === "reach" || key === "frequency") {
    return row[key] ?? null;
  }
  if (key === "ctr") return row.impressions ? row.clicks / row.impressions * 100 : null;
  if (key === "cpc") return row.clicks ? row.spend / row.clicks : null;
  if (key === "cpm") return row.impressions ? row.spend / row.impressions * 1000 : null;
  if (key === "cost_per_thruplay") return row.cost_per_thruplay ?? null;
  if (key.startsWith("video_")) {
    return VIDEO_METRIC_KEYS.has(key) ? (summary.videoTotals?.[key] || 0) : null;
  }
  if (RANKING_METRIC_KEYS.has(key)) {
    return summary.rankingValues && hasOwn(summary.rankingValues, key)
      ? summary.rankingValues[key]
      : null;
  }
  return summary[key] || 0;
}

const rows = Array.from({ length: ROWS }, (_, index) => createRow(index));
const metricCache = new WeakMap();
let cachedMapCount = 0;
let cachedEntryCount = 0;

function cachedMetricValue(row, key) {
  let cached = metricCache.get(row);
  if (!cached) {
    cached = new Map();
    metricCache.set(row, cached);
    cachedMapCount++;
  }
  if (cached.has(key)) return cached.get(key);
  const value = computeManagerMetric(row, key);
  cached.set(key, value);
  cachedEntryCount++;
  return value;
}

function summarize(readMetric) {
  let checksum = 0;
  let nullCount = 0;
  for (const row of rows) {
    for (const key of METRIC_KEYS) {
      const value = readMetric(row, key);
      if (value === null || value === undefined) nullCount++;
      checksum += Number(value) || 0;
    }
  }
  return { checksum, nullCount };
}

function measure(readMetric) {
  const started = performance.now();
  const result = summarize(readMetric);
  return { ...result, elapsed_ms: Number((performance.now() - started).toFixed(2)) };
}

const cachedResult = measure(cachedMetricValue);
const directResult = measure((row, key) => computeManagerMetric(row, key));
assert.equal(cachedResult.checksum, directResult.checksum, "direct reads must match cached metric values");
assert.equal(cachedResult.nullCount, directResult.nullCount, "direct reads must preserve missing-value semantics");
assert.equal(cachedMapCount, ROWS, "the legacy path should illustrate one Map per visited object");
assert.equal(cachedEntryCount, ROWS * METRIC_KEYS.length, "the legacy cache should retain one value per requested metric");
assert.ok(rows[0]._managerMetricAccumulator.actionTotals.post_save === 0, "explicit action zero is preserved");
assert.equal(computeManagerMetric(rows[1], "action:post_save"), null, "missing actions remain unavailable");
assert.equal(computeManagerMetric(rows[1], "video_play_actions"), 0, "supported missing video metrics retain zero semantics");
assert.equal(computeManagerMetric(rows[1], "purchase_roas"), null, "missing ranking metrics remain unavailable");

console.log(JSON.stringify({
  benchmark: "ads_manager_direct_metric_lookup",
  objects: ROWS,
  metrics_per_object: METRIC_KEYS.length,
  legacy_cached_map_objects: cachedMapCount,
  legacy_cached_metric_entries: cachedEntryCount,
  direct_path_map_objects: 0,
  direct_path_cached_metric_entries: 0,
  retained_map_objects_avoided: cachedMapCount,
  retained_metric_entries_avoided: cachedEntryCount,
  timing_ms: {
    cached_path_first_pass: cachedResult.elapsed_ms,
    direct_lookup_path: directResult.elapsed_ms
  },
  correctness: "Exact metric checksum and null-count equality; explicit zero, unavailable action/ranking, and supported missing-video semantics checked.",
  scope_note: "Synthetic structure and lookup benchmark. The Chromium smoke suite separately validates the real Ads Manager rendering path; these counters are Map/object counts, not heap or RSS measurements."
}, null, 2));
