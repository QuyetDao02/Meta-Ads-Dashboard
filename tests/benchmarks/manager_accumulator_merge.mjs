#!/usr/bin/env node
/**
 * Compare copying sparse Action/Video/Ranking maps with transferring the map
 * when the destination is empty, matching Ads Manager's monthly summary merge.
 * The benchmark preserves exact totals, zero presence and first-ranking-value
 * semantics. Run with --expose-gc; heap values are isolated Node measurements.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const MONTHS = 12;
const OBJECTS = 10_001;
const ACTION_KEYS = [
  "post_engagement", "post_save", "lead", "purchase",
  "landing_page_view", "comment", "post_reaction", "mobile_app_install"
];
const VIDEO_KEYS = [
  "video_play_actions", "video_30_sec_watched_actions",
  "video_p25_watched_actions", "video_p50_watched_actions",
  "video_p75_watched_actions", "video_p95_watched_actions",
  "video_p100_watched_actions"
];
const RANKING_KEYS = [
  "purchase_roas", "quality_ranking",
  "engagement_rate_ranking", "conversion_rate_ranking"
];

function makeMetricMap(keys, objectIndex, month, seed) {
  const map = Object.create(null);
  const first = (objectIndex * seed + month * (seed + 2)) % keys.length;
  const count = seed % 2 === 0 ? 2 : 1;
  for (let offset = 0; offset < count; offset++) {
    const key = keys[(first + offset) % keys.length];
    const raw = (objectIndex * (seed + 7) + month * (seed + 11) + offset * 3) % 19;
    map[key] = raw === 0 ? 0 : raw + 0.25;
  }
  return map;
}

function createMonthRow(objectIndex, month) {
  const row = {
    id: "campaign-" + objectIndex,
    spend: (objectIndex + 7) * (month + 3),
    impressions: (objectIndex + 11) * (month + 5),
    actionTotals: null,
    videoTotals: null,
    rankingValues: null
  };
  // Sparse monthly metric payloads; metrics begin in later months for many
  // objects so the combined row often has a null destination map.
  if ((objectIndex * 11 + month * 3) % 97 < 2) {
    row.actionTotals = makeMetricMap(ACTION_KEYS, objectIndex, month, 4);
  }
  if ((objectIndex * 7 + month) % 97 === 0) {
    row.videoTotals = makeMetricMap(VIDEO_KEYS, objectIndex, month, 7);
  }
  if (month > 0 && objectIndex % 100 === 0 && month === 2) {
    row.rankingValues = {
      purchase_roas: 1.1 + (objectIndex % 7) / 10,
      quality_ranking: "ABOVE_AVERAGE"
    };
  }
  return row;
}

function copyMap(source) {
  const copy = Object.create(null);
  for (const key of Object.keys(source)) copy[key] = source[key];
  return copy;
}

function mergeMetricMap(target, source, property, mode, additive, stats) {
  const sourceMap = source[property];
  if (!sourceMap) return;
  let targetMap = target[property];
  if (!targetMap) {
    if (mode === "transfer") {
      target[property] = sourceMap;
      stats.transferredMaps++;
    } else {
      target[property] = copyMap(sourceMap);
      stats.copiedMaps++;
    }
    return;
  }
  for (const key of Object.keys(sourceMap)) {
    if (additive) {
      targetMap[key] = (targetMap[key] || 0) + sourceMap[key];
    } else if (!Object.hasOwn(targetMap, key)) {
      targetMap[key] = sourceMap[key];
    }
  }
}

function mergeRow(target, source, mode, stats) {
  target.spend += source.spend;
  target.impressions += source.impressions;
  mergeMetricMap(target, source, "actionTotals", mode, true, stats);
  mergeMetricMap(target, source, "videoTotals", mode, true, stats);
  mergeMetricMap(target, source, "rankingValues", mode, false, stats);
}

function snapshot(rows) {
  return [...rows.values()].map(row => ({
    id: row.id,
    spend: row.spend,
    impressions: row.impressions,
    actions: Object.entries(row.actionTotals || {}).sort(),
    videos: Object.entries(row.videoTotals || {}).sort(),
    rankings: Object.entries(row.rankingValues || {}).sort()
  }));
}

function build(mode) {
  if (typeof global.gc !== "function") throw new Error("Run with --expose-gc");
  global.gc();
  const baseline = process.memoryUsage().heapUsed;
  const combined = new Map();
  const stats = { copiedMaps: 0, transferredMaps: 0 };
  let peakLiveHeapBytes = 0;

  for (let month = 0; month < MONTHS; month++) {
    const monthly = new Map();
    for (let objectIndex = 0; objectIndex < OBJECTS; objectIndex++) {
      monthly.set(objectIndex, createMonthRow(objectIndex, month));
    }

    if (month === 0) {
      for (const [id, source] of monthly) combined.set(id, source);
    } else {
      for (const [id, source] of monthly) {
        mergeRow(combined.get(id), source, mode, stats);
      }
    }

    // During this checkpoint both month-local summaries and the combined
    // aggregates are alive, just as in the real load/merge sequence.
    global.gc();
    peakLiveHeapBytes = Math.max(
      peakLiveHeapBytes,
      process.memoryUsage().heapUsed - baseline
    );
    monthly.clear();
    global.gc();
    peakLiveHeapBytes = Math.max(
      peakLiveHeapBytes,
      process.memoryUsage().heapUsed - baseline
    );
  }

  const result = {
    mode,
    peakLiveHeapBytes,
    retainedHeapBytes: process.memoryUsage().heapUsed - baseline,
    objects: combined.size,
    copiedMaps: stats.copiedMaps,
    transferredMaps: stats.transferredMaps,
    snapshot: snapshot(combined)
  };
  return result;
}

function runChild(mode) {
  const child = spawnSync(
    process.execPath,
    ["--expose-gc", fileURLToPath(import.meta.url), "--measure=" + mode],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }
  );
  if (child.error) throw child.error;
  if (child.status !== 0) {
    throw new Error(child.stderr || child.stdout || "benchmark child failed");
  }
  return JSON.parse(child.stdout);
}

const measureArg = process.argv.find(argument => argument.startsWith("--measure="));
if (measureArg) {
  const mode = measureArg.slice("--measure=".length);
  if (mode !== "copy" && mode !== "transfer") {
    throw new Error("Unknown mode: " + mode);
  }
  const result = build(mode);
  delete result.snapshot;
  console.log(JSON.stringify(result));
} else {
  const copy = runChild("copy");
  const transfer = runChild("transfer");
  assert.equal(copy.objects, OBJECTS);
  assert.equal(transfer.objects, OBJECTS);
  assert.deepEqual(
    transfer.snapshot,
    copy.snapshot,
    "map transfer must preserve exact numeric sums, explicit zeroes and first ranking values"
  );
  assert.ok(copy.copiedMaps > 0);
  assert.ok(transfer.transferredMaps > 0);
  assert.equal(transfer.copiedMaps, 0);
  const peakReduction = (1 - transfer.peakLiveHeapBytes / copy.peakLiveHeapBytes) * 100;
  console.log(JSON.stringify({
    benchmark: "ads_manager_sparse_metric_map_merge",
    months: MONTHS,
    objects_per_month: OBJECTS,
    object_month_rows: MONTHS * OBJECTS,
    map_copies_avoided: copy.copiedMaps,
    maps_transferred_without_copy: transfer.transferredMaps,
    peak_live_heap_bytes: {
      copy_then_discard: copy.peakLiveHeapBytes,
      transfer_then_discard: transfer.peakLiveHeapBytes
    },
    peak_live_heap_reduction_percent: Number(peakReduction.toFixed(1)),
    retained_heap_bytes: {
      copy_then_discard: copy.retainedHeapBytes,
      transfer_then_discard: transfer.retainedHeapBytes
    },
    correctness: "Exact ordered spend/impression totals, action/video sums, explicit-zero presence and first-available ranking values match.",
    scope_note: "Synthetic isolated Node --expose-gc comparison; not browser memory, process RSS, or a live Meta workload."
  }, null, 2));
}
