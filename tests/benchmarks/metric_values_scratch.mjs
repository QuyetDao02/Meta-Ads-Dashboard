#!/usr/bin/env node
/**
 * Compare the existing per-row WeakMap result objects with a caller-owned
 * scratch object reused during the one-pass monthly summary. Source rows stay
 * alive in both modes, matching the browser's bounded monthly payload cache.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

const ROWS = 120_060;
const MESSAGE_PRIORITY = [
  "onsite_conversion.messaging_conversation_started_7d",
  "messaging_conversation_started_7d",
  "onsite_conversion.messaging_conversation_started",
  "messaging_conversation_started"
];
const LEAD_PRIORITY = [
  "lead",
  "onsite_conversion.lead_grouped",
  "onsite_conversion.lead",
  "offsite_conversion.fb_pixel_lead"
];
const MESSAGE_SET = new Set(MESSAGE_PRIORITY);
const LEAD_SET = new Set(LEAD_PRIORITY);
const ACTION_PRIORITY_INDEX = new Map([
  ...MESSAGE_PRIORITY.map((type, index) => [type, index]),
  ...LEAD_PRIORITY.map((type, index) => [type, index + 4])
]);
let actionMapsCreated = 0;
let fixedBuffersCreated = 0;
const LEGACY_ACTION_ROWS = Math.ceil(ROWS / 5);

function createActionTotalsMap() {
  actionMapsCreated++;
  return new Map();
}

function createRows() {
  return Array.from({ length: ROWS }, (_, index) => {
    const message = index % 13 === 0 ? 0 : index % 17;
    const lead = index % 19 === 0 ? 0 : index % 11;
    const row = {
      message_results: index % 7 === 0 ? index % 5 : 0,
      lead_results: index % 9 === 0 ? index % 3 : 0
    };
    if (index % 5 !== 0) {
      row.action_totals = index % 4 === 0
        ? { messaging_conversation_started_7d: message, lead }
        : index % 4 === 1
          ? { messaging_conversation_started_7d: message }
          : { messaging_conversation_started_7d: message, lead };
    } else {
      const messageType = index % 2 === 0
        ? "onsite_conversion.messaging_conversation_started_7d"
        : "messaging_conversation_started_7d";
      const leadType = index % 3 === 0
        ? "onsite_conversion.lead_grouped"
        : "lead";
      row.raw_insights = {
        actions: [
          { action_type: messageType, value: String(message) },
          { action_type: leadType, value: String(lead) },
          { action_type: "page_view", value: String(index % 31) }
        ]
      };
    }
    return row;
  });
}

function preferredValuesLegacy(actions) {
  if (!Array.isArray(actions)) return { results: null, lead_results: null };
  const totals = createActionTotalsMap();
  for (const item of actions) {
    if (!item) continue;
    const type = item.action_type;
    if (!MESSAGE_SET.has(type) && !LEAD_SET.has(type)) continue;
    totals.set(type, (totals.get(type) || 0) + (Number(item.value) || 0));
  }
  let results = null;
  for (const type of MESSAGE_PRIORITY) {
    if (totals.has(type)) { results = totals.get(type); break; }
  }
  let lead_results = null;
  for (const type of LEAD_PRIORITY) {
    if (totals.has(type)) { lead_results = totals.get(type); break; }
  }
  return { results, lead_results };
}

function legacyMetricValues(row, cache) {
  const cached = cache.get(row);
  if (cached) return cached;
  let messageResults = null;
  let leadResults = null;
  const totals = row.action_totals;
  if (totals && typeof totals === "object" && !Array.isArray(totals)) {
    for (const type of MESSAGE_PRIORITY) {
      if (Object.prototype.hasOwnProperty.call(totals, type)) {
        messageResults = Number(totals[type]) || 0;
        break;
      }
    }
    for (const type of LEAD_PRIORITY) {
      if (Object.prototype.hasOwnProperty.call(totals, type)) {
        leadResults = Number(totals[type]) || 0;
        break;
      }
    }
  } else {
    const values = preferredValuesLegacy(row.raw_insights?.actions);
    messageResults = values.results;
    leadResults = values.lead_results;
  }
  const result = {
    results: messageResults === null
      ? Number(row.message_results ?? row.results) || 0
      : messageResults,
    lead_results: leadResults === null
      ? Number(row.lead_results) || 0
      : leadResults
  };
  cache.set(row, result);
  return result;
}

function writePreferredValuesFixed(actions, target) {
  target.results = null;
  target.lead_results = null;
  if (!Array.isArray(actions) || actions.length === 0) return target;

  let values = target.actionPriorityValues;
  if (!values) {
    values = target.actionPriorityValues = new Float64Array(8);
    fixedBuffersCreated++;
  } else {
    values.fill(0);
  }

  let presenceMask = 0;
  for (const item of actions) {
    if (!item) continue;
    const index = ACTION_PRIORITY_INDEX.get(item.action_type);
    if (index === undefined) continue;
    values[index] += Number(item.value) || 0;
    presenceMask |= 1 << index;
  }

  for (let index = 0; index < 4; index++) {
    if (presenceMask & (1 << index)) {
      target.results = values[index];
      break;
    }
  }
  for (let index = 4; index < 8; index++) {
    if (presenceMask & (1 << index)) {
      target.lead_results = values[index];
      break;
    }
  }
  return target;
}

function writePreferredValues(actions, target, reuseMap = false) {
  target.results = null;
  target.lead_results = null;
  if (!Array.isArray(actions) || actions.length === 0) return target;
  let totals;
  if (reuseMap) {
    totals = target.actionTotalsScratch;
    if (!totals) {
      totals = target.actionTotalsScratch = createActionTotalsMap();
    } else {
      totals.clear();
    }
  } else {
    totals = createActionTotalsMap();
  }
  for (const item of actions) {
    if (!item) continue;
    const type = item.action_type;
    if (!MESSAGE_SET.has(type) && !LEAD_SET.has(type)) continue;
    totals.set(type, (totals.get(type) || 0) + (Number(item.value) || 0));
  }
  for (const type of MESSAGE_PRIORITY) {
    if (totals.has(type)) { target.results = totals.get(type); break; }
  }
  for (const type of LEAD_PRIORITY) {
    if (totals.has(type)) { target.lead_results = totals.get(type); break; }
  }
  return target;
}

function readMetricValuesInto(row, target, actionMode = "scratch") {
  const totals = row.action_totals;
  if (totals && typeof totals === "object" && !Array.isArray(totals)) {
    target.results = null;
    target.lead_results = null;
    for (const type of MESSAGE_PRIORITY) {
      if (Object.prototype.hasOwnProperty.call(totals, type)) {
        target.results = Number(totals[type]) || 0;
        break;
      }
    }
    for (const type of LEAD_PRIORITY) {
      if (Object.prototype.hasOwnProperty.call(totals, type)) {
        target.lead_results = Number(totals[type]) || 0;
        break;
      }
    }
  } else if (actionMode === "scratch-fixed") {
    writePreferredValuesFixed(row.raw_insights?.actions, target);
  } else {
    writePreferredValues(
      row.raw_insights?.actions,
      target,
      actionMode === "scratch-reuse"
    );
  }
  if (target.results === null) {
    target.results = Number(row.message_results ?? row.results) || 0;
  }
  if (target.lead_results === null) {
    target.lead_results = Number(row.lead_results) || 0;
  }
  return target;
}

function measure(mode) {
  if (typeof global.gc !== "function") throw new Error("Run with --expose-gc");
  actionMapsCreated = 0;
  fixedBuffersCreated = 0;
  const rows = createRows();
  global.gc();
  const beforeHeap = process.memoryUsage().heapUsed;
  const cache = mode === "weakmap" ? new WeakMap() : null;
  const scratch = mode === "weakmap" ? null : { results: 0, lead_results: 0 };
  const actionMode = mode;
  let results = 0;
  let leads = 0;
  const started = performance.now();
  for (const row of rows) {
    const metrics = mode === "weakmap"
      ? legacyMetricValues(row, cache)
      : readMetricValuesInto(row, scratch, actionMode);
    results += metrics.results;
    leads += metrics.lead_results;
  }
  const elapsed = performance.now() - started;
  global.gc();

  // Keep the WeakMap and its first value observably live across the heap
  // measurement. Without this read, V8 may collect a function-local WeakMap
  // after the scan even though the production cache is module-scoped.
  const retainedSample = mode === "weakmap" ? cache.get(rows[0]) : scratch;
  if (!retainedSample) throw new Error("Metric result keep-alive check failed");
  const retainedHeapBytes = process.memoryUsage().heapUsed - beforeHeap;
  return {
    mode,
    results,
    leads,
    elapsedMs: Number(elapsed.toFixed(2)),
    retainedHeapBytes: Math.max(0, retainedHeapBytes),
    retainedMetricValueObjects: mode === "weakmap" ? ROWS : 1,
    weakMapEntries: mode === "weakmap" ? ROWS : 0,
    actionMapsCreated,
    fixedBuffersCreated,
    retainedActionTotalsMaps: mode === "scratch-reuse" && scratch.actionTotalsScratch ? 1 : 0,
    retainedActionPriorityBuffers: mode === "scratch-fixed" && scratch.actionPriorityValues ? 1 : 0,
    retainedSampleChecksum: retainedSample.results + retainedSample.lead_results
  };
}

function child(mode) {
  const proc = spawnSync(
    process.execPath,
    ["--expose-gc", fileURLToPath(import.meta.url), "--measure=" + mode],
    { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }
  );
  if (proc.error) throw proc.error;
  if (proc.status !== 0) throw new Error(proc.stderr || proc.stdout || "Benchmark child failed");
  return JSON.parse(proc.stdout);
}

const argument = process.argv.find(value => value.startsWith("--measure="));
if (argument) {
  const mode = argument.slice("--measure=".length);
  if (mode !== "weakmap" && mode !== "scratch" && mode !== "scratch-reuse" && mode !== "scratch-fixed") throw new Error("Unknown mode");
  console.log(JSON.stringify(measure(mode), null, 2));
} else {
  const weakmap = child("weakmap");
  const scratch = child("scratch");
  const scratchReuse = child("scratch-reuse");
  const scratchFixed = child("scratch-fixed");
  for (const candidate of [scratch, scratchReuse, scratchFixed]) {
    assert.equal(weakmap.results, candidate.results, "results totals must be identical");
    assert.equal(weakmap.leads, candidate.leads, "lead totals must be identical");
    assert.equal(candidate.retainedMetricValueObjects, 1);
    assert.equal(candidate.weakMapEntries, 0);
  }
  assert.equal(weakmap.retainedMetricValueObjects, ROWS);
  assert.equal(weakmap.actionMapsCreated, LEGACY_ACTION_ROWS);
  assert.equal(scratch.actionMapsCreated, LEGACY_ACTION_ROWS);
  assert.equal(scratchReuse.actionMapsCreated, 1);
  assert.equal(scratchFixed.actionMapsCreated, 0);
  assert.equal(scratchFixed.fixedBuffersCreated, 1);
  assert.equal(scratchFixed.retainedActionPriorityBuffers, 1);
  assert.equal(scratchReuse.retainedActionTotalsMaps, 1);
  assert.equal(scratch.retainedActionTotalsMaps, 0);
  const heapReduction = weakmap.retainedHeapBytes > 0
    ? (1 - scratchFixed.retainedHeapBytes / weakmap.retainedHeapBytes) * 100
    : null;
  console.log(JSON.stringify({
    benchmark: "source_row_metric_values_fixed_action_priority_counters",
    source_rows: ROWS,
    legacy_action_rows: LEGACY_ACTION_ROWS,
    legacy_month_mix: "80% action_totals, 20% legacy raw_insights.actions",
    retained_metric_value_objects: {
      per_row_WeakMap: weakmap.retainedMetricValueObjects,
      caller_owned_scratch: scratch.retainedMetricValueObjects,
      caller_owned_scratch_and_map: scratchReuse.retainedMetricValueObjects,
      caller_owned_scratch_and_fixed_buffer: scratchFixed.retainedMetricValueObjects
    },
    action_maps_created: {
      per_row_WeakMap: weakmap.actionMapsCreated,
      caller_owned_scratch: scratch.actionMapsCreated,
      caller_owned_scratch_and_map: scratchReuse.actionMapsCreated,
      fixed_priority_counters: scratchFixed.actionMapsCreated
    },
    fixed_action_priority_buffers_created: scratchFixed.fixedBuffersCreated,
    retained_heap_bytes_after_gc: {
      per_row_WeakMap: weakmap.retainedHeapBytes,
      caller_owned_scratch: scratch.retainedHeapBytes,
      caller_owned_scratch_and_map: scratchReuse.retainedHeapBytes,
      fixed_priority_counters: scratchFixed.retainedHeapBytes
    },
    retained_heap_reduction_percent_vs_WeakMap: heapReduction === null ? null : Number(heapReduction.toFixed(1)),
    elapsed_ms: {
      per_row_WeakMap: weakmap.elapsedMs,
      caller_owned_scratch: scratch.elapsedMs,
      caller_owned_scratch_and_map: scratchReuse.elapsedMs,
      fixed_priority_counters: scratchFixed.elapsedMs
    },
    correctness: "Exact results and lead totals across all 120,060 rows, including duplicate action types, priority fallback, explicit zeros, absent totals, legacy arrays and top-level fallbacks.",
    scope_note: "Synthetic Node --expose-gc benchmark. Heap figures are retained V8 heap deltas in isolated child processes, not browser memory, RSS or live Meta workloads."
  }, null, 2));
}
