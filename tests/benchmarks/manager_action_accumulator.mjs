#!/usr/bin/env node
/**
 * Compare eagerly-created action maps with the lazy sparse representation
 * used by Ads Manager over a synthetic 365-day / 10,001-object workload.
 * Run with --expose-gc; measurements are isolated live-heap checkpoints.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const MONTHS = 12;
const OBJECTS = 10_001;
const ACTION_TYPES = [
  "messaging_conversation_started_7d", "lead", "post_engagement",
  "landing_page_view", "mobile_app_install", "purchase", "add_to_cart",
  "comment", "post_reaction", "post_save",
  "onsite_conversion.messaging_first_reply", "onsite_conversion.group_join"
];

function createAccumulator(mode) {
  return { actionTotals: mode === "eager" ? Object.create(null) : null };
}

function addSourceActionValues(summary, objectIndex, month, mode) {
  // Most object-month rows contain no action totals. A deterministic sparse
  // subset contains one or two distinct actions, including explicit zeroes.
  const pattern = (objectIndex * 11 + month * 3) % 97;
  if (pattern !== 0 && pattern !== 1) return;
  const count = pattern === 0 ? 2 : 1;
  if (mode === "lazy" && !summary.actionTotals) {
    summary.actionTotals = Object.create(null);
  }
  for (let offset = 0; offset < count; offset++) {
    const key = ACTION_TYPES[(objectIndex + month * 5 + offset) % ACTION_TYPES.length];
    const value = (objectIndex * 17 + month * 19 + offset * 7) % 13 === 0
      ? 0
      : (objectIndex * 23 + month * 29 + offset) % 500;
    summary.actionTotals[key] = (summary.actionTotals[key] || 0) + value;
  }
}

function mergeAccumulator(target, source) {
  if (!source.actionTotals) return;
  if (!target.actionTotals) target.actionTotals = Object.create(null);
  for (const key of Object.keys(source.actionTotals)) {
    target.actionTotals[key] =
      (target.actionTotals[key] || 0) + source.actionTotals[key];
  }
}

function build(mode) {
  if (typeof global.gc !== "function") throw new Error("Run with --expose-gc");
  global.gc();
  const baselineHeap = process.memoryUsage().heapUsed;
  const aggregates = new Map();
  let peakLiveHeapBytes = 0;

  for (let month = 0; month < MONTHS; month++) {
    const monthlyGroups = new Map();
    for (let objectIndex = 0; objectIndex < OBJECTS; objectIndex++) {
      const summary = createAccumulator(mode);
      addSourceActionValues(summary, objectIndex, month, mode);
      monthlyGroups.set(objectIndex, summary);
    }
    global.gc();
    peakLiveHeapBytes = Math.max(peakLiveHeapBytes, process.memoryUsage().heapUsed - baselineHeap);

    for (const [objectIndex, source] of monthlyGroups) {
      const target = aggregates.get(objectIndex);
      if (!target) aggregates.set(objectIndex, source);
      else mergeAccumulator(target, source);
    }
    monthlyGroups.clear();
    global.gc();
    peakLiveHeapBytes = Math.max(peakLiveHeapBytes, process.memoryUsage().heapUsed - baselineHeap);
  }

  const snapshot = Array.from(aggregates, ([objectIndex, summary]) => [
    objectIndex,
    ...ACTION_TYPES.map(key => summary.actionTotals &&
      Object.hasOwn(summary.actionTotals, key)
      ? summary.actionTotals[key]
      : null)
  ]);
  const allocatedActionMaps = Array.from(aggregates.values()).filter(
    summary => summary.actionTotals !== null
  ).length;

  return {
    mode, peakLiveHeapBytes,
    retainedHeapBytes: process.memoryUsage().heapUsed - baselineHeap,
    objectCount: aggregates.size, allocatedActionMaps, snapshot
  };
}

function runChild(mode) {
  const child = spawnSync(
    process.execPath,
    ["--expose-gc", fileURLToPath(import.meta.url), "--measure=" + mode],
    { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }
  );
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(child.stderr || child.stdout || "benchmark child failed");
  return JSON.parse(child.stdout);
}

const measureArg = process.argv.find(argument => argument.startsWith("--measure="));
if (measureArg) {
  const mode = measureArg.slice("--measure=".length);
  if (mode !== "eager" && mode !== "lazy") throw new Error("Unknown mode: " + mode);
  const result = build(mode);
  delete result.snapshot;
  console.log(JSON.stringify(result));
} else {
  const eager = runChild("eager");
  const lazy = runChild("lazy");
  assert.equal(eager.objectCount, OBJECTS);
  assert.equal(lazy.objectCount, OBJECTS);
  assert.deepEqual(lazy.snapshot, eager.snapshot);
  assert.ok(lazy.peakLiveHeapBytes < eager.peakLiveHeapBytes);
  assert.ok(lazy.retainedHeapBytes < eager.retainedHeapBytes);

  const peakReduction = (1 - lazy.peakLiveHeapBytes / eager.peakLiveHeapBytes) * 100;
  const retainedReduction = (1 - lazy.retainedHeapBytes / eager.retainedHeapBytes) * 100;
  console.log(JSON.stringify({
    benchmark: "ads_manager_sparse_action_metric_accumulators",
    months: MONTHS, objects_per_month: OBJECTS,
    object_month_accumulators: MONTHS * OBJECTS,
    supported_action_types: ACTION_TYPES.length,
    sparse_source_pattern: "one or two action types on approximately 2 of every 97 object-month rows",
    allocated_final_action_maps: { eager: eager.allocatedActionMaps, lazy: lazy.allocatedActionMaps },
    peak_live_heap_bytes: { eager: eager.peakLiveHeapBytes, lazy: lazy.peakLiveHeapBytes },
    peak_live_heap_reduction_percent: Number(peakReduction.toFixed(1)),
    retained_heap_bytes: { eager: eager.retainedHeapBytes, lazy: lazy.retainedHeapBytes },
    retained_heap_reduction_percent: Number(retainedReduction.toFixed(1)),
    correctness: "Exact totals and property-presence semantics for all 12 action types across all 10,001 objects, including explicit zero values.",
    scope_note: "Synthetic isolated Node benchmark with forced-GC live-heap checkpoints. It is not browser memory, process RSS, or live Meta workload."
  }, null, 2));
}
