#!/usr/bin/env node
/**
 * Compare the existing monthly-summary-then-merge path with direct updates to
 * the final Manager Map for jobs that complete in deterministic order.
 * Out-of-order jobs must still wait in isolated summaries and merge by index.
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

const MONTHS = 12;
const INITIAL_OBJECTS = 10_000;
const FINAL_OBJECTS = 10_001;
const MESSAGE_PRIORITY = [
  "messaging_conversation_started_7d",
  "onsite_conversion.messaging_conversation_started"
];
const LEAD_PRIORITY = ["lead", "onsite_conversion.lead_grouped"];
const ACTION_KEYS = [
  "messaging_conversation_started_7d",
  "onsite_conversion.messaging_conversation_started",
  "lead",
  "onsite_conversion.lead_grouped",
  "post_engagement",
  "post_save",
  "purchase",
  "landing_page_view"
];
const VIDEO_KEYS = [
  "video_play_actions",
  "video_30_sec_watched_actions",
  "video_p25_watched_actions",
  "video_p50_watched_actions"
];
const RANKING_KEYS = [
  "purchase_roas",
  "quality_ranking",
  "engagement_rate_ranking"
];

function makeMetricMap(keys, objectId, month, seed) {
  const map = {};
  const count = 1 + ((objectId * 3 + month + seed) % Math.min(4, keys.length));
  for (let index = 0; index < count; index++) {
    const key = keys[(objectId * 5 + month * 3 + index * 2 + seed) % keys.length];
    const value = (objectId * 17 + month * 19 + index * 7 + seed) % 101 === 0
      ? 0
      : (objectId * 23 + month * 29 + index * 11 + seed) % 901;
    map[key] = value;
  }
  return map;
}

function makeSourceRow(objectId, month, day) {
  const results = (objectId + month * 3 + day) % 19;
  const leads = (objectId * 3 + month + day) % 13;
  const actionTotals = (objectId + month) % 5 === 0
    ? null
    : makeMetricMap(ACTION_KEYS, objectId, month, 1);
  const rawActions = [
    { action_type: "messaging_conversation_started_7d", value: String(results) },
    { action_type: "onsite_conversion.messaging_conversation_started", value: "999" },
    { action_type: "lead", value: String(leads) },
    { action_type: "onsite_conversion.lead_grouped", value: "888" },
    { action_type: "post_engagement", value: String((objectId + month) % 7) },
    { action_type: "post_engagement", value: String((objectId + day) % 5) }
  ];
  const rawInsights = { actions: rawActions };

  if ((objectId * 7 + month) % 97 === 0) {
    const key = VIDEO_KEYS[(objectId + month) % VIDEO_KEYS.length];
    rawInsights[key] = [{
      action_type: "video_view",
      value: String((objectId * 13 + month * 17) % 2000)
    }];
  }
  if (objectId % 100 === 0 && month >= 2) {
    rawInsights.purchase_roas = [{
      action_type: "omni_purchase",
      value: String(1.1 + ((objectId + month) % 17) / 10)
    }];
    rawInsights.quality_ranking = [{
      value: objectId % 2 ? "ABOVE_AVERAGE" : "AVERAGE"
    }];
  }

  return {
    account_id: "123456",
    account_name: "Synthetic account " + (objectId % 3),
    account_currency: "VND",
    level: "campaign",
    campaign_id: "campaign-" + objectId,
    campaign_name: "Campaign " + objectId + " / day " + day,
    date_start: "2026-" + String(month + 1).padStart(2, "0") + "-" + String(day).padStart(2, "0"),
    date_stop: "2026-" + String(month + 1).padStart(2, "0") + "-" + String(day).padStart(2, "0"),
    frequency: 1 + ((objectId + month + day) % 7) / 10,
    cost_per_thruplay: 300 + ((objectId + month) % 91),
    result_type: objectId % 2 ? "lead" : "message",
    spend: (objectId + 3) * (month + 5) + (day === 2 ? 0.17 : 0),
    impressions: (objectId + 7) * (month + 11) + (day === 2 ? 29 : 0),
    clicks: (objectId + 1) * (month + 2) + (day === 2 ? 3 : 0),
    unique_clicks: (objectId * 3 + month + day) % 97,
    inline_link_clicks: (objectId * 5 + month + day) % 113,
    outbound_clicks: (objectId * 7 + month + day) % 71,
    message_results: results,
    lead_results: leads,
    action_totals: actionTotals,
    raw_insights: rawInsights
  };
}

// The first monthly file lacks the final campaign. That campaign first appears
// in month two, which verifies new IDs retain their normal insertion position.
const monthlyRows = Array.from({ length: MONTHS }, (_, month) => {
  const maxObjectId = month === 0 ? INITIAL_OBJECTS - 1 : FINAL_OBJECTS - 1;
  const rows = [
    makeSourceRow(0, month, 1),
    makeSourceRow(0, month, 2)
  ];
  for (let objectId = 1; objectId <= maxObjectId; objectId++) {
    rows.push(makeSourceRow(objectId, month, 1));
  }
  return rows;
});

let aggregateRowsCreated = 0;

function createEmptyMetrics() {
  return {
    spend: Object.create(null),
    impressions: 0,
    clicks: 0,
    results: 0,
    leads: 0
  };
}

function createEmptySummary() {
  return { groups: new Map(), metrics: createEmptyMetrics() };
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function getPreferredActionValue(totals, actions, priority) {
  if (totals && typeof totals === "object" && !Array.isArray(totals)) {
    for (const type of priority) {
      if (hasOwn(totals, type)) return Number(totals[type]) || 0;
    }
    return null;
  }
  if (!Array.isArray(actions)) return null;
  const values = Object.create(null);
  for (const action of actions) {
    if (!action || action.action_type == null) continue;
    const type = String(action.action_type);
    if (!priority.includes(type)) continue;
    values[type] = (values[type] || 0) + (Number(action.value) || 0);
  }
  for (const type of priority) {
    if (hasOwn(values, type)) return values[type] || 0;
  }
  return null;
}

function getMetricValues(row, target) {
  target.results = getPreferredActionValue(
    row.action_totals,
    row.raw_insights?.actions,
    MESSAGE_PRIORITY
  );
  target.lead_results = getPreferredActionValue(
    row.action_totals,
    row.raw_insights?.actions,
    LEAD_PRIORITY
  );
  if (target.results === null) {
    target.results = Number(row.message_results ?? row.results) || 0;
  }
  if (target.lead_results === null) {
    target.lead_results = Number(row.lead_results) || 0;
  }
}

function addKpiRow(metrics, row, spend, impressions, clicks, actionMetrics) {
  const currency = row.account_currency || "UNKNOWN";
  metrics.spend[currency] = (metrics.spend[currency] || 0) + spend;
  metrics.impressions += impressions;
  metrics.clicks += clicks;
  metrics.results += actionMetrics.results;
  metrics.leads += actionMetrics.lead_results;
}

function createAggregateRow(row, objectId) {
  aggregateRowsCreated++;
  return {
    account_id: row.account_id,
    account_name: row.account_name,
    account_currency: row.account_currency,
    level: row.level,
    campaign_id: row.campaign_id,
    campaign_name: row.campaign_name,
    date_start: row.date_start,
    date_stop: row.date_stop,
    frequency: row.frequency,
    cost_per_thruplay: row.cost_per_thruplay,
    result_type: row.result_type,
    _object_id: objectId,
    spend: 0,
    impressions: 0,
    clicks: 0,
    results: 0,
    lead_results: 0,
    reach: null,
    ctr: 0,
    cpc: null,
    _managerMetricAccumulator: {
      unique_clicks: 0,
      inline_link_clicks: 0,
      outbound_clicks: 0,
      actionTotals: null,
      videoTotals: null,
      rankingValues: null
    }
  };
}

function addSourceRow(item, row, spend, impressions, clicks, actionMetrics) {
  item.spend += spend;
  item.impressions += impressions;
  item.clicks += clicks;
  item.results += actionMetrics.results;
  item.lead_results += actionMetrics.lead_results;
  if (row.account_name) item.account_name = row.account_name;
  if (row.campaign_name) item.campaign_name = row.campaign_name;
  if (row.account_currency) item.account_currency = row.account_currency;
  if (row.result_type) item.result_type = row.result_type;

  const summary = item._managerMetricAccumulator;
  const uniqueClicks = Number(row.unique_clicks) || 0;
  const inlineLinkClicks = Number(row.inline_link_clicks) || 0;
  const outboundClicks = Number(row.outbound_clicks) || 0;
  if (uniqueClicks) summary.unique_clicks += uniqueClicks;
  if (inlineLinkClicks) summary.inline_link_clicks += inlineLinkClicks;
  if (outboundClicks) summary.outbound_clicks += outboundClicks;

  const rawInsights = row.raw_insights;
  const actionTotals = row.action_totals;
  let accumulatedActions = summary.actionTotals;
  if (
    actionTotals &&
    typeof actionTotals === "object" &&
    !Array.isArray(actionTotals)
  ) {
    for (const type of Object.keys(actionTotals)) {
      if (!accumulatedActions) {
        accumulatedActions = summary.actionTotals = Object.create(null);
      }
      accumulatedActions[type] =
        (accumulatedActions[type] || 0) + (Number(actionTotals[type]) || 0);
    }
  } else {
    const actions = rawInsights?.actions || row.actions;
    if (Array.isArray(actions)) {
      for (const action of actions) {
        if (!action || action.action_type == null) continue;
        if (!accumulatedActions) {
          accumulatedActions = summary.actionTotals = Object.create(null);
        }
        const type = String(action.action_type);
        accumulatedActions[type] =
          (accumulatedActions[type] || 0) + (Number(action.value) || 0);
      }
    }
  }

  let videoTotals = summary.videoTotals;
  for (const key of VIDEO_KEYS) {
    const values = rawInsights?.[key] || row[key];
    if (!Array.isArray(values) || values.length === 0) continue;
    if (!videoTotals) {
      videoTotals = summary.videoTotals = Object.create(null);
    }
    let total = videoTotals[key] || 0;
    for (const value of values) total += Number(value?.value) || 0;
    videoTotals[key] = total;
  }

  let rankingValues = summary.rankingValues;
  for (const key of RANKING_KEYS) {
    if (rankingValues && hasOwn(rankingValues, key)) continue;
    const candidate = row[key] ?? rawInsights?.[key];
    if (candidate === undefined || candidate === null) continue;
    if (!rankingValues) {
      rankingValues = summary.rankingValues = Object.create(null);
    }
    rankingValues[key] = Array.isArray(candidate)
      ? (candidate[0]?.value ?? null)
      : candidate;
  }
}

function addManagerJobSummaryRow(summary, row, actionMetrics) {
  const spend = Number(row.spend) || 0;
  const impressions = Number(row.impressions) || 0;
  const clicks = Number(row.clicks) || 0;
  getMetricValues(row, actionMetrics);
  addKpiRow(summary.metrics, row, spend, impressions, clicks, actionMetrics);

  const objectId = row.campaign_id;
  if (!objectId) return;
  let item = summary.groups.get(objectId);
  if (!item) {
    item = createAggregateRow(row, objectId);
    summary.groups.set(objectId, item);
  }
  addSourceRow(item, row, spend, impressions, clicks, actionMetrics);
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
        if (!hasOwn(targetMap, key)) targetMap[key] = sourceMap[key];
      } else {
        targetMap[key] = (targetMap[key] || 0) + sourceMap[key];
      }
    }
  }
}

function mergeAggregateRow(target, source) {
  target.spend += source.spend;
  target.impressions += source.impressions;
  target.clicks += source.clicks;
  target.results += source.results;
  target.lead_results += source.lead_results;
  if (source.account_name) target.account_name = source.account_name;
  if (source.campaign_name) target.campaign_name = source.campaign_name;
  if (source.account_currency) target.account_currency = source.account_currency;
  if (source.result_type) target.result_type = source.result_type;
  mergeMetricAccumulator(
    target._managerMetricAccumulator,
    source._managerMetricAccumulator
  );
}

function mergeMetrics(target, source) {
  for (const [currency, value] of Object.entries(source.spend)) {
    target.spend[currency] = (target.spend[currency] || 0) + value;
  }
  target.impressions += source.impressions;
  target.clicks += source.clicks;
  target.results += source.results;
  target.leads += source.leads;
}

function mergeJobSummary(target, source) {
  mergeMetrics(target.metrics, source.metrics);
  if (target.groups.size === 0 && source.groups.size > 0) {
    target.groups = source.groups;
    return;
  }
  for (const [objectId, sourceRow] of source.groups) {
    const targetRow = target.groups.get(objectId);
    if (!targetRow) target.groups.set(objectId, sourceRow);
    else mergeAggregateRow(targetRow, sourceRow);
  }
  source.groups.clear();
}

function createManagerJobSummary(rows) {
  const summary = createEmptySummary();
  const actionMetrics = { results: 0, lead_results: 0 };
  for (const row of rows) addManagerJobSummaryRow(summary, row, actionMetrics);
  return summary;
}

function buildOld(completionOrder) {
  aggregateRowsCreated = 0;
  const combined = createEmptySummary();
  const pending = new Map();
  let nextIndex = 0;
  for (const jobIndex of completionOrder) {
    pending.set(jobIndex, createManagerJobSummary(monthlyRows[jobIndex]));
    while (pending.has(nextIndex)) {
      const next = pending.get(nextIndex);
      pending.delete(nextIndex);
      mergeJobSummary(combined, next);
      nextIndex++;
    }
  }
  return { summary: combined, aggregateRowsCreated };
}

function buildDirect(completionOrder) {
  aggregateRowsCreated = 0;
  const combined = createEmptySummary();
  const pending = new Map();
  let nextIndex = 0;
  for (const jobIndex of completionOrder) {
    if (jobIndex === nextIndex) {
      const directSummary = {
        groups: combined.groups,
        metrics: createEmptyMetrics()
      };
      const actionMetrics = { results: 0, lead_results: 0 };
      for (const row of monthlyRows[jobIndex]) {
        addManagerJobSummaryRow(directSummary, row, actionMetrics);
      }
      mergeMetrics(combined.metrics, directSummary.metrics);
      nextIndex++;
    } else {
      pending.set(jobIndex, createManagerJobSummary(monthlyRows[jobIndex]));
    }
    while (pending.has(nextIndex)) {
      const next = pending.get(nextIndex);
      pending.delete(nextIndex);
      mergeJobSummary(combined, next);
      nextIndex++;
    }
  }
  return { summary: combined, aggregateRowsCreated };
}

function roundCurrency(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function snapshot(summary) {
  return {
    metrics: {
      spend: Object.entries(summary.metrics.spend)
        .map(([currency, value]) => [currency, roundCurrency(value)])
        .sort((a, b) => a[0].localeCompare(b[0])),
      impressions: summary.metrics.impressions,
      clicks: summary.metrics.clicks,
      results: summary.metrics.results,
      leads: summary.metrics.leads
    },
    groups: [...summary.groups].map(([objectId, row]) => {
      const metrics = row._managerMetricAccumulator;
      return [
        objectId,
        row.account_name,
        row.campaign_name,
        row.account_currency,
        row.result_type,
        row.date_start,
        row.frequency,
        row.cost_per_thruplay,
        roundCurrency(row.spend),
        row.impressions,
        row.clicks,
        row.results,
        row.lead_results,
        metrics.unique_clicks,
        metrics.inline_link_clicks,
        metrics.outbound_clicks,
        Object.entries(metrics.actionTotals || {}).sort((a, b) => a[0].localeCompare(b[0])),
        Object.entries(metrics.videoTotals || {}).sort((a, b) => a[0].localeCompare(b[0])),
        Object.entries(metrics.rankingValues || {}).sort((a, b) => a[0].localeCompare(b[0]))
      ];
    })
  };
}

function completionOrders() {
  const chronological = Array.from({ length: MONTHS }, (_, index) => index);
  const pairSwapped = [];
  for (let index = 1; index < MONTHS; index += 2) {
    pairSwapped.push(index, index - 1);
  }
  const reverse = [...chronological].reverse();
  return [
    { name: "chronological", order: chronological },
    { name: "pair_swapped", order: pairSwapped },
    { name: "reverse", order: reverse }
  ];
}

function verifyOrder(testCase) {
  const oldResult = buildOld(testCase.order);
  const directResult = buildDirect(testCase.order);
  assert.deepEqual(
    snapshot(directResult.summary),
    snapshot(oldResult.summary),
    testCase.name + " must preserve exact ordered monthly results (currency rounded to 2 decimals)"
  );
  assert.equal(directResult.summary.groups.size, FINAL_OBJECTS);
  assert.equal(oldResult.summary.groups.size, FINAL_OBJECTS);
  return {
    name: testCase.name,
    oldAggregateRowsCreated: oldResult.aggregateRowsCreated,
    directAggregateRowsCreated: directResult.aggregateRowsCreated,
    aggregateRowsAvoided: oldResult.aggregateRowsCreated - directResult.aggregateRowsCreated
  };
}

function median(values) {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

function measure(mode, order, iterations = 7) {
  const samples = [];
  let rowsCreated = 0;
  for (let iteration = 0; iteration < iterations; iteration++) {
    const started = performance.now();
    const result = mode === "old" ? buildOld(order) : buildDirect(order);
    samples.push(performance.now() - started);
    rowsCreated = result.aggregateRowsCreated;
  }
  return {
    medianMs: median(samples),
    samplesMs: samples,
    aggregateRowsCreated: rowsCreated
  };
}

const orders = completionOrders();
const correctness = orders.map(verifyOrder);
const chronological = orders[0].order;
const pairSwapped = orders[1].order;
const oldChronological = measure("old", chronological);
const directChronological = measure("direct", chronological);
const oldPairSwapped = measure("old", pairSwapped);
const directPairSwapped = measure("direct", pairSwapped);
const reverseOld = correctness[2].oldAggregateRowsCreated;
const reverseDirect = correctness[2].directAggregateRowsCreated;
assert.equal(correctness[0].directAggregateRowsCreated, FINAL_OBJECTS,
  "chronological direct merge should create only the final campaign aggregates once");
assert.ok(correctness[1].directAggregateRowsCreated < correctness[1].oldAggregateRowsCreated,
  "pair-swapped direct merge should still avoid temporary rows on in-order jobs");
assert.equal(reverseDirect, reverseOld,
  "fully reverse completion should fall back to the same temporary monthly summaries");

console.log(JSON.stringify({
  benchmark: "ads_manager_ordered_direct_monthly_summary",
  months: MONTHS,
  initial_month_objects: INITIAL_OBJECTS,
  final_objects: FINAL_OBJECTS,
  deduplicated_source_rows: monthlyRows.reduce((total, monthRows) => total + monthRows.length, 0),
  correctness,
  chronological: {
    old_median_ms: Number(oldChronological.medianMs.toFixed(2)),
    direct_median_ms: Number(directChronological.medianMs.toFixed(2)),
    elapsed_reduction_percent: Number(((1 - directChronological.medianMs / oldChronological.medianMs) * 100).toFixed(1)),
    old_aggregate_rows_created: oldChronological.aggregateRowsCreated,
    direct_aggregate_rows_created: directChronological.aggregateRowsCreated,
    aggregate_rows_avoided: oldChronological.aggregateRowsCreated - directChronological.aggregateRowsCreated
  },
  pair_swapped: {
    old_median_ms: Number(oldPairSwapped.medianMs.toFixed(2)),
    direct_median_ms: Number(directPairSwapped.medianMs.toFixed(2)),
    elapsed_reduction_percent: Number(((1 - directPairSwapped.medianMs / oldPairSwapped.medianMs) * 100).toFixed(1)),
    old_aggregate_rows_created: oldPairSwapped.aggregateRowsCreated,
    direct_aggregate_rows_created: directPairSwapped.aggregateRowsCreated,
    aggregate_rows_avoided: oldPairSwapped.aggregateRowsCreated - directPairSwapped.aggregateRowsCreated
  },
  fully_reverse_completion: {
    old_aggregate_rows_created: reverseOld,
    direct_aggregate_rows_created: reverseDirect,
    note: "All jobs remain buffered, so the optimized path safely falls back to the normal monthly-summary merge."
  },
  scope_note: "Synthetic Node CPU-only benchmark with prebuilt deduplicated month rows. It exercises deterministic/pending summary ordering and row creation; it excludes JSON parsing, cache/network time, browser rendering, and live Meta data."
}, null, 2));
