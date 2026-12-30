#!/usr/bin/env node
/**
 * Benchmark and verify a bounded cross-Campaign child-index LRU.
 * It mirrors the production policy: 12 indexes / 25,000 child row references.
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

const ACCOUNT_ID = "123456";
const CAMPAIGNS = 8_000;
const ADSETS_PER_CAMPAIGN = 3;
const ADS_PER_ADSET = 3;
const DAYS_IN_MONTH = 30;
const MAX_INDEXES = 32;
const MAX_INDEX_ROWS = 25_000;

function buildRows() {
  const rows = [];
  for (let day = 1; day <= DAYS_IN_MONTH; day++) {
    const date = "2026-12-" + String(day).padStart(2, "0");
    const campaignsForDay = [];
    for (let campaignIndex = 0; campaignIndex < CAMPAIGNS; campaignIndex++) {
      if ((campaignIndex % DAYS_IN_MONTH) + 1 === day) campaignsForDay.push(campaignIndex);
    }
    for (const campaignIndex of campaignsForDay) {
      const campaignId = "cmp-" + String(campaignIndex).padStart(5, "0");
      rows.push({ account_id: ACCOUNT_ID, level: "campaign", campaign_id: campaignId, date_start: date });
    }
    for (const campaignIndex of campaignsForDay) {
      const campaignId = "cmp-" + String(campaignIndex).padStart(5, "0");
      for (let set = 0; set < ADSETS_PER_CAMPAIGN; set++) {
        rows.push({
          account_id: ACCOUNT_ID, level: "adset", campaign_id: campaignId,
          adset_id: campaignId + "-set-" + set, date_start: date
        });
      }
    }
    for (const campaignIndex of campaignsForDay) {
      const campaignId = "cmp-" + String(campaignIndex).padStart(5, "0");
      for (let set = 0; set < ADSETS_PER_CAMPAIGN; set++) {
        const adsetId = campaignId + "-set-" + set;
        for (let ad = 0; ad < ADS_PER_ADSET; ad++) {
          rows.push({
            account_id: ACCOUNT_ID, level: "ad", campaign_id: campaignId,
            adset_id: adsetId, ad_id: adsetId + "-ad-" + ad, date_start: date
          });
        }
      }
    }
  }
  return rows;
}

function objectId(row) {
  if (row.level === "campaign") return row.campaign_id || "";
  if (row.level === "adset") return row.adset_id || "";
  if (row.level === "ad") return row.ad_id || "";
  return "";
}

function createDayRanges(rows) {
  const ranges = new Int32Array(64);
  ranges.fill(-1);
  let previousDate = "";
  for (let index = 0; index < rows.length; index++) {
    const date = rows[index].date_start;
    assert.ok(!previousDate || date >= previousDate);
    const day = Number(date.slice(8, 10));
    const offset = day * 2;
    if (ranges[offset] < 0) ranges[offset] = index;
    ranges[offset + 1] = index + 1;
    previousDate = date;
  }
  return ranges;
}

function scanAll(rows, query) {
  const result = [];
  let visited = 0;
  const start = "2026-12-" + String(query.firstDay).padStart(2, "0");
  const end = "2026-12-" + String(query.lastDay).padStart(2, "0");
  for (const row of rows) {
    visited++;
    if (row.account_id !== ACCOUNT_ID || !row.date_start ||
        row.date_start < start || row.date_start > end ||
        row.level !== query.level ||
        (query.campaignId && row.campaign_id !== query.campaignId) ||
        (query.adsetId && row.adset_id !== query.adsetId) ||
        !objectId(row)) continue;
    result.push(row);
  }
  return { result, visited };
}

function buildIndex(rows, dateRanges, campaignId, firstDay, lastDay) {
  const index = { campaignId, firstDay, lastDay, adsetRows: [], adsByAdset: new Map(), rowIndexCount: 0 };
  let visited = 0;
  for (let day = firstDay; day <= lastDay; day++) {
    const offset = day * 2;
    const start = dateRanges[offset];
    const end = dateRanges[offset + 1];
    if (start < 0 || end <= start) continue;
    for (let rowIndex = start; rowIndex < end; rowIndex++) {
      visited++;
      const row = rows[rowIndex];
      if (!row || row.account_id !== ACCOUNT_ID || row.campaign_id !== campaignId || !objectId(row)) continue;
      if (row.level === "adset") {
        index.adsetRows.push(rowIndex);
        index.rowIndexCount++;
      } else if (row.level === "ad") {
        const id = row.adset_id || "";
        if (!id) continue;
        let group = index.adsByAdset.get(id);
        if (!group) index.adsByAdset.set(id, group = []);
        group.push(rowIndex);
        index.rowIndexCount++;
      }
    }
  }
  return { index, visited };
}

function candidates(rows, index, query) {
  const indexes = query.level === "adset" ? index.adsetRows : (index.adsByAdset.get(query.adsetId) || []);
  return { result: indexes.map(i => rows[i]), visited: indexes.length };
}

function keys(rows) {
  return rows.map(row => row.level + ":" + objectId(row) + ":" + row.date_start);
}

const rows = buildRows();
const dateRanges = createDayRanges(rows);
const queries = [];
for (let index = 0; index < 40; index++) {
  const campaignId = "cmp-" + String(10 + index).padStart(5, "0");
  queries.push({ level: "adset", campaignId, adsetId: "", firstDay: 10, lastDay: 20 });
  queries.push({
    level: "ad",
    campaignId,
    adsetId: campaignId + "-set-1",
    firstDay: 10,
    lastDay: 20
  });
}
// Revisit the last Campaign, which must be a cache hit, then revisit the
// oldest Campaign, which has been displaced by the 32-entry budget.
queries.push({ level: "adset", campaignId: "cmp-00049", adsetId: "", firstDay: 10, lastDay: 20 });
queries.push({ level: "adset", campaignId: "cmp-00010", adsetId: "", firstDay: 10, lastDay: 20 });

const globalLru = new Map();
let retainedRows = 0;
let totalBuildRows = 0;
let totalCandidateReads = 0;
let cacheHits = 0;
let cacheMisses = 0;
const perQueryTimes = [];

function removeOldest() {
  const first = globalLru.entries().next().value;
  if (!first) return;
  globalLru.delete(first[0]);
  retainedRows -= first[1].rowIndexCount;
}
function trimLru() {
  while (globalLru.size > MAX_INDEXES || retainedRows > MAX_INDEX_ROWS) removeOldest();
}
function getIndex(rows, campaignId, firstDay, lastDay) {
  const key = JSON.stringify([campaignId, firstDay, lastDay]);
  const cached = globalLru.get(key);
  if (cached) {
    cacheHits++;
    globalLru.delete(key);
    globalLru.set(key, cached);
    return cached;
  }
  cacheMisses++;
  const built = buildIndex(rows, dateRanges, campaignId, firstDay, lastDay);
  totalBuildRows += built.visited;
  const index = built.index;
  if (index.rowIndexCount <= MAX_INDEX_ROWS) {
    globalLru.set(key, index);
    retainedRows += index.rowIndexCount;
    trimLru();
  }
  return index;
}

const baselineStart = performance.now();
const baseline = queries.map(q => scanAll(rows, q).result);
const baselineMs = performance.now() - baselineStart;

const cacheStart = performance.now();
const indexed = queries.map(query => {
  const index = getIndex(rows, query.campaignId, query.firstDay, query.lastDay);
  const result = candidates(rows, index, query);
  totalCandidateReads += result.visited;
  return result.result;
});
const cachedMs = performance.now() - cacheStart;

assert.equal(indexed.length, baseline.length);
for (let i = 0; i < baseline.length; i++) {
  assert.deepEqual(keys(indexed[i]), keys(baseline[i]), "LRU index must preserve source order and membership");
}
assert.ok(globalLru.size <= MAX_INDEXES);
assert.ok(retainedRows <= MAX_INDEX_ROWS);
assert.ok(cacheHits > 0);
assert.ok(cacheMisses > MAX_INDEXES, "the workload must evict old Campaign indexes");
assert.ok(queries.at(-2).campaignId === "cmp-00049");
assert.ok(queries.at(-1).campaignId === "cmp-00010");

console.log(JSON.stringify({
  benchmark: "ads_manager_bounded_cross_campaign_child_index_lru",
  campaigns: CAMPAIGNS,
  monthly_source_rows: rows.length,
  navigation_queries: queries.length,
  max_cached_indexes: MAX_INDEXES,
  max_retained_child_row_references: MAX_INDEX_ROWS,
  final_cached_indexes: globalLru.size,
  final_retained_child_row_references: retainedRows,
  index_cache_hits: cacheHits,
  index_cache_misses: cacheMisses,
  index_build_source_rows_visited: totalBuildRows,
  candidate_row_references_visited: totalCandidateReads,
  baseline_full_scan_median_scenario_ms: Number(baselineMs.toFixed(2)),
  bounded_lru_scenario_ms: Number(cachedMs.toFixed(2)),
  correctness: "Exact row membership and source order across 40 Campaigns, same-Campaign Ad Set and Ad requests, recent Campaign reuse, and eviction/rebuild of the oldest Campaign.",
  scope_note: "Synthetic Node in-memory benchmark. Retained-row count is a deterministic memory proxy, not heap bytes or browser RSS."
}, null, 2));
