#!/usr/bin/env node
/**
 * Compare eager seven-key video accumulators with the lazy representation
 * used by Ads Manager. Synthetic 365-day / 10,001-object workload.
 * Run with --expose-gc; reports live-heap checkpoints, not process RSS.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const MONTHS = 12;
const OBJECTS = 10_001;
const VIDEO_KEYS = [
  "video_play_actions",
  "video_30_sec_watched_actions",
  "video_p25_watched_actions",
  "video_p50_watched_actions",
  "video_p75_watched_actions",
  "video_p95_watched_actions",
  "video_p100_watched_actions"
];

function createAccumulator(mode) {
  let videoTotals = null;
  if (mode === "eager") {
    videoTotals = Object.create(null);
    for (const key of VIDEO_KEYS) videoTotals[key] = 0;
  }
  return { videoTotals };
}

function addSourceVideoValues(summary, objectIndex, month, mode) {
  // Most rows have no video arrays. A small deterministic subset has exactly
  // one supported metric, matching the sparse shape seen in common campaigns.
  if ((objectIndex * 7 + month) % 97 !== 0) return;
  const key = VIDEO_KEYS[(objectIndex + month) % VIDEO_KEYS.length];
  const value = (objectIndex * 13 + month * 17) % 1000;
  if (mode === "eager" || !summary.videoTotals) {
    summary.videoTotals ||= Object.create(null);
  }
  summary.videoTotals[key] = (summary.videoTotals[key] || 0) + value;
}

function mergeAccumulator(target, source, mode) {
  if (!source.videoTotals) return;
  if (mode === "eager") {
    for (const key of VIDEO_KEYS) {
      target.videoTotals[key] += source.videoTotals[key];
    }
    return;
  }
  if (!target.videoTotals) target.videoTotals = Object.create(null);
  for (const key of Object.keys(source.videoTotals)) {
    target.videoTotals[key] =
      (target.videoTotals[key] || 0) + source.videoTotals[key];
  }
}

function build(mode) {
  if (typeof global.gc !== "function") {
    throw new Error("Run with node --expose-gc");
  }
  global.gc();
  const baselineHeap = process.memoryUsage().heapUsed;
  const aggregates = new Map();
  let peakLiveHeapBytes = 0;

  for (let month = 0; month < MONTHS; month++) {
    const monthlyGroups = new Map();
    for (let objectIndex = 0; objectIndex < OBJECTS; objectIndex++) {
      const summary = createAccumulator(mode);
      addSourceVideoValues(summary, objectIndex, month, mode);
      monthlyGroups.set(objectIndex, summary);
    }

    // Force collection before sampling so the measurement represents live
    // summary state (previous aggregates + the current month's object groups).
    global.gc();
    peakLiveHeapBytes = Math.max(
      peakLiveHeapBytes,
      process.memoryUsage().heapUsed - baselineHeap
    );

    for (const [objectIndex, source] of monthlyGroups) {
      const target = aggregates.get(objectIndex);
      if (!target) aggregates.set(objectIndex, source);
      else mergeAccumulator(target, source, mode);
    }
    monthlyGroups.clear();
    global.gc();
    peakLiveHeapBytes = Math.max(
      peakLiveHeapBytes,
      process.memoryUsage().heapUsed - baselineHeap
    );
  }

  const snapshot = Array.from(aggregates, ([objectIndex, summary]) => [
    objectIndex,
    ...VIDEO_KEYS.map(key => summary.videoTotals?.[key] || 0)
  ]);
  const allocatedVideoMaps = Array.from(aggregates.values()).filter(
    summary => summary.videoTotals !== null
  ).length;

  return {
    mode,
    peakLiveHeapBytes,
    retainedHeapBytes: process.memoryUsage().heapUsed - baselineHeap,
    objectCount: aggregates.size,
    allocatedVideoMaps,
    snapshot
  };
}

function runChild(mode) {
  const child = spawnSync(
    process.execPath,
    [ "--expose-gc", fileURLToPath(import.meta.url), "--measure=" + mode ],
    { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }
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
  if (mode !== "eager" && mode !== "lazy") {
    throw new Error("Unknown accumulator mode: " + mode);
  }
  const result = build(mode);
  delete result.snapshot;
  console.log(JSON.stringify(result));
} else {
  const eager = runChild("eager");
  const lazy = runChild("lazy");
  assert.equal(eager.objectCount, OBJECTS);
  assert.equal(lazy.objectCount, OBJECTS);
  assert.deepEqual(lazy.snapshot, eager.snapshot);
  assert.ok(
    lazy.peakLiveHeapBytes < eager.peakLiveHeapBytes,
    "lazy video accumulators must reduce peak live heap"
  );
  assert.ok(
    lazy.retainedHeapBytes < eager.retainedHeapBytes,
    "lazy video accumulators must reduce retained heap"
  );

  const peakReduction = (1 - lazy.peakLiveHeapBytes / eager.peakLiveHeapBytes) * 100;
  const retainedReduction = (1 - lazy.retainedHeapBytes / eager.retainedHeapBytes) * 100;
  console.log(JSON.stringify({
    benchmark: "ads_manager_sparse_video_metric_accumulators",
    months: MONTHS,
    objects_per_month: OBJECTS,
    object_month_accumulators: MONTHS * OBJECTS,
    supported_video_metric_keys: VIDEO_KEYS.length,
    sparse_source_pattern: "one supported video metric on approximately 1 of every 97 object-month rows",
    allocated_final_video_maps: {
      eager: eager.allocatedVideoMaps,
      lazy: lazy.allocatedVideoMaps
    },
    peak_live_heap_bytes: {
      eager: eager.peakLiveHeapBytes,
      lazy: lazy.peakLiveHeapBytes
    },
    peak_live_heap_reduction_percent: Number(peakReduction.toFixed(1)),
    retained_heap_bytes: {
      eager: eager.retainedHeapBytes,
      lazy: lazy.retainedHeapBytes
    },
    retained_heap_reduction_percent: Number(retainedReduction.toFixed(1)),
    correctness: "Exact totals for all seven supported video metrics and all 10,001 objects; missing video metrics resolve to zero.",
    scope_note: "Synthetic isolated Node benchmark with forced-GC live-heap checkpoints. It is not browser memory, process RSS, or a live Meta workload."
  }, null, 2));
}
