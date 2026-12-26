#!/usr/bin/env node
/**
 * Compare Ads Manager's missing-array fallback with a no-allocation branch
 * over a synthetic 365-day, 120,060-row workload. Aggregates must be exact.
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

const ROWS = 120_060;
const RUNS = 7;
const WARMUPS = 2;
const VIDEO_KEYS = [
  "video_play_actions",
  "video_30_sec_watched_actions",
  "video_p25_watched_actions",
  "video_p50_watched_actions",
  "video_p75_watched_actions",
  "video_p95_watched_actions",
  "video_p100_watched_actions"
];
const RANKING_KEYS = [
  "quality_ranking",
  "engagement_rate_ranking",
  "conversion_rate_ranking",
  "purchase_roas"
];
let emptyFallbackArraysCreated = 0;

function makeRows() {
  return Array.from({ length: ROWS }, (_, index) => {
    const row = {
      campaign_id: "campaign-" + String(index % 10_001).padStart(5, "0"),
      spend: (index * 13) % 100_000,
      action_totals: index % 5 === 0
        ? undefined
        : { lead: index % 11, post_engagement: index % 17 },
      raw_insights: {}
    };

    if (index % 5 !== 0) {
      row.raw_insights.actions = [{
        action_type: "lead",
        value: String(index % 11)
      }];
    }

    if (index % 97 === 0) {
      const key = VIDEO_KEYS[(Math.floor(index / 97)) % VIDEO_KEYS.length];
      row.raw_insights[key] = [{
        action_type: "video_view",
        value: String(index % 123)
      }];
    } else if (index % 211 === 0) {
      const key = VIDEO_KEYS[(Math.floor(index / 211)) % VIDEO_KEYS.length];
      row[key] = [{
        action_type: "video_view",
        value: String(index % 77)
      }];
    }

    if (index % 101 === 0) {
      row.raw_insights.purchase_roas = [{
        action_type: "omni_purchase",
        value: String(1 + (index % 9) / 10)
      }];
    } else if (index % 307 === 0) {
      row.quality_ranking = "ABOVE_AVERAGE";
    }
    return row;
  });
}

function aggregate(rows, mode) {
  const actions = Object.create(null);
  const videos = Object.create(null);
  const rankings = Object.create(null);
  let actionItems = 0;
  let videoItems = 0;

  for (const row of rows) {
    const rawInsights = row.raw_insights;
    const actionTotals = row.action_totals;
    if (actionTotals && typeof actionTotals === "object" && !Array.isArray(actionTotals)) {
      for (const type of Object.keys(actionTotals)) {
        actions[type] = (actions[type] || 0) + (Number(actionTotals[type]) || 0);
        actionItems++;
      }
    } else {
      const sourceActions = mode === "legacy"
        ? rawInsights?.actions || row.actions || (emptyFallbackArraysCreated++, [])
        : rawInsights?.actions || row.actions;
      if (Array.isArray(sourceActions)) {
        for (const action of sourceActions) {
          if (!action || action.action_type == null) continue;
          const type = String(action.action_type);
          actions[type] = (actions[type] || 0) + (Number(action.value) || 0);
          actionItems++;
        }
      }
    }

    for (const key of VIDEO_KEYS) {
      const values = mode === "legacy"
        ? rawInsights?.[key] || row[key] || (emptyFallbackArraysCreated++, [])
        : rawInsights?.[key] || row[key];
      if (!Array.isArray(values) || values.length === 0) continue;
      let total = videos[key] || 0;
      for (const item of values) {
        total += Number(item?.value) || 0;
        videoItems++;
      }
      videos[key] = total;
    }

    for (const key of RANKING_KEYS) {
      if (Object.hasOwn(rankings, key)) continue;
      const candidate = row[key] ?? rawInsights?.[key];
      if (candidate === undefined || candidate === null) continue;
      rankings[key] = Array.isArray(candidate)
        ? (candidate[0]?.value ?? null)
        : candidate;
    }
  }

  return {
    actions: Object.entries(actions).sort(),
    videos: Object.entries(videos).sort(),
    rankings: Object.entries(rankings).sort(),
    actionItems,
    videoItems
  };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

const rows = makeRows();
const expected = aggregate(rows, "legacy");
const timings = { legacy: [], no_empty_fallback: [] };
let fallbackArraysPerLegacyScan = 0;

for (let run = 0; run < WARMUPS + RUNS; run++) {
  const modes = run % 2 === 0
    ? ["legacy", "no_empty_fallback"]
    : ["no_empty_fallback", "legacy"];
  for (const mode of modes) {
    const beforeFallbacks = emptyFallbackArraysCreated;
    const started = performance.now();
    const actual = aggregate(rows, mode);
    const elapsedMs = performance.now() - started;
    assert.deepEqual(
      actual,
      expected,
      mode + " must preserve exact action/video/ranking aggregation"
    );
    if (mode === "legacy") {
      fallbackArraysPerLegacyScan = emptyFallbackArraysCreated - beforeFallbacks;
    } else {
      assert.equal(
        emptyFallbackArraysCreated,
        beforeFallbacks,
        "the no-allocation path must not create fallback arrays"
      );
    }
    if (run >= WARMUPS) timings[mode].push(elapsedMs);
  }
}

const legacyMedian = median(timings.legacy);
const candidateMedian = median(timings.no_empty_fallback);
console.log(JSON.stringify({
  benchmark: "ads_manager_optional_metric_array_fallbacks",
  source_rows: rows.length,
  supported_video_keys: VIDEO_KEYS.length,
  supported_ranking_keys: RANKING_KEYS.length,
  action_items_aggregated: expected.actionItems,
  video_items_aggregated: expected.videoItems,
  empty_fallback_arrays_created_per_legacy_scan: fallbackArraysPerLegacyScan,
  empty_fallback_arrays_created_per_candidate_scan: 0,
  temporary_fallback_arrays_avoided_percent: 100,
  median_ms: {
    legacy_empty_array_fallback: Number(legacyMedian.toFixed(2)),
    no_empty_array_fallback: Number(candidateMedian.toFixed(2))
  },
  elapsed_time_change_percent: Number(
    ((candidateMedian / legacyMedian - 1) * 100).toFixed(1)
  ),
  correctness: "Exact action totals, seven video metric totals, first-available ranking values, action/video item counts and missing-value behavior match.",
  scope_note: "Synthetic Node CPU benchmark for the optional-metric loops on 120,060 rows. Temporary array counts are source-level allocation counts; elapsed time is measured in Node and is not a browser/device guarantee."
}, null, 2));
