#!/usr/bin/env node
/**
 * Measure whether adopting the first non-empty monthly aggregate Map avoids
 * the initial 10k-entry copy in Ads Manager's deterministic month merge.
 * Exact Map order, aggregate values and later-month updates must match.
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

const MONTHS = 12;
const OBJECTS = 10_001;
const ITERATIONS = 9;

function createMetricMap(objectIndex, month, offset) {
  const result = Object.create(null);
  const key = "action_" + ((objectIndex + month + offset) % 8);
  result[key] = ((objectIndex * 13 + month * 7 + offset) % 19) === 0
    ? 0
    : (objectIndex * 17 + month * 23 + offset) % 701;
  if ((objectIndex + month + offset) % 3 === 0) {
    result["secondary_" + ((objectIndex + month) % 4)] =
      (objectIndex * 11 + month * 5) % 89;
  }
  return result;
}

function createMonthlySummaries() {
  const summaries = [];
  for (let month = 0; month < MONTHS; month++) {
    const groups = new Map();
    const start = month === 0 ? 0 : 0;
    const end = month === 0 ? OBJECTS - 1 : OBJECTS;
    for (let objectIndex = start; objectIndex < end; objectIndex++) {
      const actionTotals = createMetricMap(objectIndex, month, 1);
      const videoTotals = objectIndex % 7 === 0
        ? createMetricMap(objectIndex, month, 2)
        : null;
      const rankingValues = objectIndex % 100 === 0 && month >= 2
        ? { purchase_roas: 1.1 + ((objectIndex + month) % 17) / 10 }
        : null;
      groups.set("campaign-" + objectIndex, {
        id: "campaign-" + objectIndex,
        campaign_name: "Campaign " + objectIndex + " / month " + month,
        account_name: "Account " + (objectIndex % 3),
        account_currency: "VND",
        result_type: objectIndex % 2 ? "lead" : "message",
        spend: (objectIndex + 7) * (month + 3),
        impressions: (objectIndex + 11) * (month + 5),
        clicks: (objectIndex + 13) * (month + 2),
        results: (objectIndex + month) % 23,
        lead_results: (objectIndex * 3 + month) % 17,
        frequency: 1 + ((objectIndex + month) % 9) / 10,
        cost_per_thruplay: 300 + ((objectIndex + month) % 91),
        _managerMetricAccumulator: {
          unique_clicks: (objectIndex + month) % 71,
          inline_link_clicks: (objectIndex * 3 + month) % 101,
          outbound_clicks: (objectIndex * 5 + month) % 67,
          actionTotals,
          videoTotals,
          rankingValues
        }
      });
    }
    summaries.push({ groups });
  }
  return summaries;
}

function mergeMetricAccumulator(target, source) {
  target.unique_clicks += source.unique_clicks;
  target.inline_link_clicks += source.inline_link_clicks;
  target.outbound_clicks += source.outbound_clicks;
  for (const property of ["actionTotals", "videoTotals", "rankingValues"]) {
    const sourceMap = source[property];
    if (!sourceMap) continue;
    let targetMap = target[property];
    if (!targetMap) {
      target[property] = sourceMap;
      continue;
    }
    for (const key of Object.keys(sourceMap)) {
      if (property === "rankingValues") {
        if (!Object.hasOwn(targetMap, key)) targetMap[key] = sourceMap[key];
      } else {
        targetMap[key] = (targetMap[key] || 0) + sourceMap[key];
      }
    }
  }
}

function mergeAggregateRow(target, source) {
  for (const key of ["spend", "impressions", "clicks", "results", "lead_results"]) {
    target[key] += source[key];
  }
  for (const key of [
    "account_name", "campaign_name", "account_currency", "result_type"
  ]) {
    if (source[key]) target[key] = source[key];
  }
  mergeMetricAccumulator(
    target._managerMetricAccumulator,
    source._managerMetricAccumulator
  );
}

function mergeMonths(mode, summaries) {
  let combined = new Map();
  let copiedEntries = 0;
  let adoptedMaps = 0;

  for (const source of summaries) {
    if (mode === "adopt" && combined.size === 0 && source.groups.size > 0) {
      combined = source.groups;
      adoptedMaps++;
      continue;
    }
    for (const [objectId, sourceRow] of source.groups) {
      const targetRow = combined.get(objectId);
      if (!targetRow) {
        combined.set(objectId, sourceRow);
        copiedEntries++;
      } else {
        mergeAggregateRow(targetRow, sourceRow);
      }
    }
    source.groups.clear();
  }
  return { groups: combined, copiedEntries, adoptedMaps };
}

function snapshot(groups) {
  return [...groups].map(([id, row]) => {
    const metric = row._managerMetricAccumulator;
    return [
      id,
      row.account_name,
      row.campaign_name,
      row.account_currency,
      row.result_type,
      row.spend,
      row.impressions,
      row.clicks,
      row.results,
      row.lead_results,
      row.frequency,
      row.cost_per_thruplay,
      metric.unique_clicks,
      metric.inline_link_clicks,
      metric.outbound_clicks,
      Object.entries(metric.actionTotals || {}).sort(),
      Object.entries(metric.videoTotals || {}).sort(),
      Object.entries(metric.rankingValues || {}).sort()
    ];
  });
}

function measure(mode) {
  const times = [];
  let referenceSnapshot = null;
  let counters = null;
  for (let iteration = 0; iteration < ITERATIONS; iteration++) {
    const summaries = createMonthlySummaries();
    const started = performance.now();
    const result = mergeMonths(mode, summaries);
    const elapsed = performance.now() - started;
    times.push(elapsed);
    const currentSnapshot = snapshot(result.groups);
    if (referenceSnapshot === null) referenceSnapshot = currentSnapshot;
    else assert.deepEqual(currentSnapshot, referenceSnapshot);
    assert.equal(result.groups.size, OBJECTS);
    counters = {
      copiedEntries: result.copiedEntries,
      adoptedMaps: result.adoptedMaps
    };
  }
  return { times, medianMs: [...times].sort((a,b)=>a-b)[Math.floor(times.length / 2)], snapshot: referenceSnapshot, counters };
}

const legacy = measure("copy");
const adopt = measure("adopt");
assert.deepEqual(adopt.snapshot, legacy.snapshot,
  "Map adoption must preserve exact insertion order, metadata, metrics and first-ranking values");
assert.equal(legacy.counters.copiedEntries, OBJECTS,
  "the legacy path copies all first-month entries plus the one later campaign");
assert.equal(adopt.counters.copiedEntries, 1,
  "the adoption path inserts only the one campaign first appearing after month zero");
assert.equal(legacy.counters.adoptedMaps, 0);
assert.equal(adopt.counters.adoptedMaps, 1);

const reduction = (1 - adopt.medianMs / legacy.medianMs) * 100;
console.log(JSON.stringify({
  benchmark: "ads_manager_first_month_group_map_adoption",
  months: MONTHS,
  objects_per_month: OBJECTS,
  initial_month_objects: OBJECTS - 1,
  iterations: ITERATIONS,
  legacy_merge_median_ms: Number(legacy.medianMs.toFixed(2)),
  adopted_merge_median_ms: Number(adopt.medianMs.toFixed(2)),
  elapsed_reduction_percent: Number(reduction.toFixed(1)),
  initial_month_map_entries_copied: OBJECTS - 1,
  initial_month_map_entries_adopted: OBJECTS - 1,
  later_new_object_entries_inserted: 1,
  exact_correctness: "Map insertion order and complete aggregate snapshots match across all 10,001 objects, including additive metrics, metadata overwrite rules, sparse maps and first-available rankings.",
  scope_note: "Synthetic Node CPU-only merge-phase benchmark; month summaries are prebuilt outside the timed section. It excludes JSON parsing, deduplication, browser rendering, network and live Meta data."
}, null, 2));
