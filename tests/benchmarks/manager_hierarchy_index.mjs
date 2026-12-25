#!/usr/bin/env node
/**
 * Compare full monthly-file scans with a cached child index for one selected
 * Campaign. The initial Campaign view stays on the original full scan; the
 * first Ad Set view builds a small index for that Campaign, then Ad queries
 * and breadcrumb revisits use only its cached child rows.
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

function createChildIndex(rows, accountId, campaignId) {
  const index = {
    campaignId,
    adsetRows: [],
    adsByAdset: new Map()
  };
  let visited = 0;

  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    visited++;
    const row = rows[rowIndex];
    if (
      !row ||
      typeof row !== "object" ||
      String(row.account_id || "").trim() !== accountId ||
      !row.date_start ||
      row.campaign_id !== campaignId ||
      !objectId(row)
    ) continue;

    if (row.level === "adset") {
      index.adsetRows.push(rowIndex);
    } else if (row.level === "ad") {
      const adsetId = row.adset_id || "";
      if (!adsetId) continue;
      let adRows = index.adsByAdset.get(adsetId);
      if (!adRows) {
        adRows = [];
        index.adsByAdset.set(adsetId, adRows);
      }
      adRows.push(rowIndex);
    }
  }
  return { index, visited };
}

function indexedCandidates(rows, index, query) {
  const indexes = query.level === "adset"
    ? index.adsetRows
    : (index.adsByAdset.get(query.adsetId) || []);
  return {
    result: indexes
      .map(rowIndex => rows[rowIndex])
      .filter(row =>
        row.campaign_id === query.campaignId &&
        (!query.adsetId || row.adset_id === query.adsetId)
      ),
    visited: indexes.length
  };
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
  { level: "ad", campaignId: "cmp-04242", adsetId: "cmp-04242-set-1" },
  { level: "adset", campaignId: "cmp-04242", adsetId: "" },
  { level: "ad", campaignId: "cmp-04242", adsetId: "cmp-04242-set-2" },
  { level: "campaign", campaignId: "", adsetId: "" },
  { level: "adset", campaignId: "cmp-07999", adsetId: "" },
  { level: "ad", campaignId: "cmp-07999", adsetId: "cmp-07999-set-2" }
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
  let childIndex = null;
  const indexed = queries.map(query => {
    // Campaign view retains the original full scan.
    if (query.level === "campaign") {
      const result = fullScan(rows, query);
      indexedVisits += result.visited;
      return result.result;
    }

    if (!childIndex || childIndex.campaignId !== query.campaignId) {
      const built = createChildIndex(rows, ACCOUNT_ID, query.campaignId);
      childIndex = built.index;
      indexedVisits += built.visited;
    }

    const result = indexedCandidates(rows, childIndex, query);
    indexedVisits += result.visited;
    return result.result;
  });
  indexedTimes.push(performance.now() - indexedStart);

  assert.equal(indexed.length, baseline.length);
  for (let index = 0; index < baseline.length; index++) {
    assert.deepEqual(
      rowKeys(indexed[index]),
      rowKeys(baseline[index]),
      "child index must preserve exact row order and membership"
    );
  }
  expectedCounts = baseline.map(result => result.length);
}

const baselineMs = baselineTimes.reduce((sum, value) => sum + value, 0) / baselineTimes.length;
const indexedMs = indexedTimes.reduce((sum, value) => sum + value, 0) / indexedTimes.length;
const reduction = (1 - indexedVisits / baselineVisits) * 100;

assert.deepEqual(
  expectedCounts,
  [
    CAMPAIGNS,
    ADSETS_PER_CAMPAIGN,
    ADS_PER_ADSET,
    ADSETS_PER_CAMPAIGN,
    ADS_PER_ADSET,
    CAMPAIGNS,
    ADSETS_PER_CAMPAIGN,
    ADS_PER_ADSET
  ]
);
assert.ok(indexedVisits < baselineVisits);

console.log(JSON.stringify({
  benchmark: "ads_manager_cached_campaign_child_index",
  campaigns: CAMPAIGNS,
  adsets_per_campaign: ADSETS_PER_CAMPAIGN,
  ads_per_adset: ADS_PER_ADSET,
  monthly_source_rows: rows.length,
  navigation_queries: queries.length,
  rows_returned_per_query: expectedCounts,
  baseline_rows_visited: baselineVisits,
  indexed_rows_visited_including_builds: indexedVisits,
  row_visits_reduction_percent: Number(reduction.toFixed(1)),
  baseline_mean_ms: Number(baselineMs.toFixed(2)),
  indexed_mean_ms: Number(indexedMs.toFixed(2)),
  correctness: "Exact row membership and source order for Campaign, selected Campaign Ad Sets and selected Ad Set Ads; only the most recently opened Campaign's child index is retained.",
  scope_note: "Synthetic in-memory child-index benchmark. Timing and row visits are not production device or Meta API measurements."
}, null, 2));
