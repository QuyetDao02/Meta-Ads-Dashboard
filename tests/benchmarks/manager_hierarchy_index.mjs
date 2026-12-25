#!/usr/bin/env node
/**
 * Compare full monthly-file scans with a cached hierarchy row-index.
 * The fixture models Campaign -> Ad Set -> Ad records in one account/month.
 * Run with Node; row visits and exact result order are asserted.
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

const ACCOUNT_ID = "123456";
const CAMPAIGNS = 8_000;
const ADSETS_PER_CAMPAIGN = 3;
const ADS_PER_ADSET = 3;

function buildRows() {
  const rows = [];
  for (let campaignIndex = 0; campaignIndex < CAMPAIGNS; campaignIndex++) {
    const campaignId = "cmp-" + String(campaignIndex).padStart(5, "0");
    rows.push({
      account_id: ACCOUNT_ID,
      level: "campaign",
      campaign_id: campaignId,
      date_start: "2026-12-01",
      spend: campaignIndex + 1
    });

    for (let adsetIndex = 0; adsetIndex < ADSETS_PER_CAMPAIGN; adsetIndex++) {
      const adsetId = campaignId + "-set-" + adsetIndex;
      rows.push({
        account_id: ACCOUNT_ID,
        level: "adset",
        campaign_id: campaignId,
        adset_id: adsetId,
        date_start: "2026-12-01",
        spend: adsetIndex + 1
      });

      for (let adIndex = 0; adIndex < ADS_PER_ADSET; adIndex++) {
        rows.push({
          account_id: ACCOUNT_ID,
          level: "ad",
          campaign_id: campaignId,
          adset_id: adsetId,
          ad_id: adsetId + "-ad-" + adIndex,
          date_start: "2026-12-01",
          spend: adIndex + 1
        });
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

function createEmptyIndex() {
  return {
    campaignRows: [],
    adsetsByCampaign: new Map(),
    adsByCampaign: new Map()
  };
}

function addIndexRow(index, row, rowIndex, accountId) {
  if (
    !row ||
    typeof row !== "object" ||
    String(row.account_id || "").trim() !== accountId ||
    !row.date_start ||
    !objectId(row)
  ) return;

  if (row.level === "campaign") {
    index.campaignRows.push(rowIndex);
  } else if (row.level === "adset") {
    let campaignRows = index.adsetsByCampaign.get(row.campaign_id);
    if (!campaignRows) {
      campaignRows = [];
      index.adsetsByCampaign.set(row.campaign_id, campaignRows);
    }
    campaignRows.push(rowIndex);
  } else if (row.level === "ad") {
    let byAdset = index.adsByCampaign.get(row.campaign_id);
    if (!byAdset) {
      byAdset = new Map();
      index.adsByCampaign.set(row.campaign_id, byAdset);
    }
    let adRows = byAdset.get(row.adset_id);
    if (!adRows) {
      adRows = [];
      byAdset.set(row.adset_id, adRows);
    }
    adRows.push(rowIndex);
  }
}

function createIndex(rows, accountId) {
  const index = createEmptyIndex();
  let visited = 0;
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    visited++;
    addIndexRow(index, rows[rowIndex], rowIndex, accountId);
  }
  return { index, visited };
}

function createIndexDuringCampaignScan(rows, accountId, query) {
  const index = createEmptyIndex();
  const result = [];
  let visited = 0;
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    visited++;
    const row = rows[rowIndex];
    addIndexRow(index, row, rowIndex, accountId);
    if (
      !row ||
      typeof row !== "object" ||
      row.account_id !== accountId ||
      !row.date_start ||
      row.level !== query.level ||
      !objectId(row)
    ) continue;
    result.push(row);
  }
  return { index, result, visited };
}

function indexedCandidates(index, level, campaignId, adsetId) {
  if (level === "campaign") return index.campaignRows;
  if (level === "adset") return index.adsetsByCampaign.get(campaignId) || [];
  if (level === "ad") {
    return index.adsByCampaign.get(campaignId)?.get(adsetId) || [];
  }
  return [];
}

function fullScan(rows, query) {
  const result = [];
  let visited = 0;
  for (const row of rows) {
    visited++;
    if (row.account_id !== ACCOUNT_ID || !row.date_start) continue;
    if (row.level !== query.level) continue;
    if (query.campaignId && row.campaign_id !== query.campaignId) continue;
    if (query.adsetId && row.adset_id !== query.adsetId) continue;
    if (!objectId(row)) continue;
    result.push(row);
  }
  return { result, visited };
}

function indexedScan(rows, index, query) {
  const candidates = indexedCandidates(
    index,
    query.level,
    query.campaignId || "",
    query.adsetId || ""
  );
  const result = [];
  for (const rowIndex of candidates) result.push(rows[rowIndex]);
  return { result, visited: candidates.length };
}

function rowKeys(rows) {
  return rows.map(row =>
    row.level + ":" + objectId(row) + ":" + row.date_start + ":" + row.spend
  );
}

const rows = buildRows();
const queries = [
  { level: "campaign", campaignId: "", adsetId: "" },
  { level: "adset", campaignId: "cmp-04242", adsetId: "" },
  {
    level: "ad",
    campaignId: "cmp-04242",
    adsetId: "cmp-04242-set-1"
  },
  { level: "campaign", campaignId: "", adsetId: "" },
  { level: "adset", campaignId: "cmp-07999", adsetId: "" },
  {
    level: "ad",
    campaignId: "cmp-07999",
    adsetId: "cmp-07999-set-2"
  }
];

let baselineVisits = 0;
let indexedVisits = 0;
const baselineTimes = [];
const indexedTimes = [];
let expectedCounts = [];

for (let iteration = 0; iteration < 5; iteration++) {
  const baselineStart = performance.now();
  const baseline = queries.map(query => {
    const result = fullScan(rows, query);
    baselineVisits += result.visited;
    return result.result;
  });
  baselineTimes.push(performance.now() - baselineStart);

  const indexedStart = performance.now();
  let index = null;
  const indexed = queries.map(query => {
    // Preserve the unindexed first Campaign load. Build the shared index only
    // when the first selected child level is requested.
    if (!index && query.level === "campaign") {
      const built = createIndexDuringCampaignScan(rows, ACCOUNT_ID, query);
      index = built.index;
      indexedVisits += built.visited;
      return built.result;
    }

    if (!index) {
      const built = createIndex(rows, ACCOUNT_ID);
      index = built.index;
      indexedVisits += built.visited;
    }
    const result = indexedScan(rows, index, query);
    indexedVisits += result.visited;
    return result.result;
  });
  indexedTimes.push(performance.now() - indexedStart);

  assert.equal(indexed.length, baseline.length);
  for (let index = 0; index < baseline.length; index++) {
    assert.deepEqual(
      rowKeys(indexed[index]),
      rowKeys(baseline[index]),
      "indexed query must preserve exact row order and membership"
    );
  }
  expectedCounts = baseline.map(result => result.length);
}

const baselineMs = baselineTimes.reduce((sum, value) => sum + value, 0) / baselineTimes.length;
const indexedMs = indexedTimes.reduce((sum, value) => sum + value, 0) / indexedTimes.length;
const reduction = (1 - indexedVisits / baselineVisits) * 100;

assert.equal(expectedCounts[0], CAMPAIGNS);
assert.equal(expectedCounts[1], ADSETS_PER_CAMPAIGN);
assert.equal(expectedCounts[2], ADS_PER_ADSET);
assert.equal(expectedCounts[3], CAMPAIGNS);
assert.equal(expectedCounts[4], ADSETS_PER_CAMPAIGN);
assert.equal(expectedCounts[5], ADS_PER_ADSET);
assert.ok(indexedVisits < baselineVisits);

console.log(JSON.stringify({
  benchmark: "ads_manager_cached_hierarchy_row_index",
  campaigns: CAMPAIGNS,
  adsets_per_campaign: ADSETS_PER_CAMPAIGN,
  ads_per_adset: ADS_PER_ADSET,
  monthly_source_rows: rows.length,
  navigation_queries: queries.length,
  rows_returned_per_query: expectedCounts,
  baseline_rows_visited: baselineVisits,
  indexed_rows_visited_including_rebuilds: indexedVisits,
  row_visits_reduction_percent: Number(reduction.toFixed(1)),
  baseline_mean_ms: Number(baselineMs.toFixed(2)),
  indexed_build_plus_query_mean_ms: Number(indexedMs.toFixed(2)),
  correctness: "Exact row membership and source ordering for Campaign, selected Campaign Ad Sets, and selected Ad Set Ads.",
  scope_note: "Synthetic in-memory row-index benchmark. Timing and visit counts are not production device or Meta API measurements."
}, null, 2));
