#!/usr/bin/env node
/**
 * Compare the Ads Manager's dedupe-then-summary pipeline with the fused
 * unique-row path used by the browser. Duplicate inputs exercise the safe
 * fallback and verify last-row-wins/order and metadata semantics.
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

const MONTHS = 12;
const OBJECTS = 10_001;
const ACTION_TYPES = [
  "messaging_conversation_started_7d",
  "lead",
  "post_engagement",
  "purchase",
  "landing_page_view"
];
const VIDEO_KEYS = [
  "video_play_actions",
  "video_30_sec_watched_actions",
  "video_p25_watched_actions"
];

function makeRow(objectIndex, month, day, variant = 0) {
  const id = "campaign-" + String(objectIndex).padStart(5, "0");
  const scale = (objectIndex + 3) * (month + 5) * (day + 7) + variant * 19;
  const actionTotals = Object.create(null);
  actionTotals.messaging_conversation_started_7d = (scale * 3) % 17;
  actionTotals.lead = (scale * 5) % 13;
  actionTotals.post_engagement = (scale * 7) % 23;
  const rawActions = ACTION_TYPES.map((action_type, index) => ({
    action_type,
    value: String((scale * (index + 2) + variant) % 31)
  }));
  const rawInsights = { actions: rawActions };
  if (objectIndex % 4 === 0) {
    rawInsights.video_play_actions = [
      { action_type: "video_view", value: String((scale * 2) % 1000) }
    ];
  }
  if (objectIndex % 17 === 0) {
    rawInsights.video_30_sec_watched_actions = [
      { action_type: "video_view", value: String((scale * 3) % 500) }
    ];
  }
  if (objectIndex % 101 === 0 && month >= 2) {
    rawInsights.purchase_roas = [{
      action_type: "omni_purchase",
      value: String(1.1 + ((objectIndex + month + variant) % 19) / 10)
    }];
  }
  return {
    account_id: "123456",
    account_currency: "VND",
    account_name: "Synthetic account " + ((objectIndex % 3) + 1),
    level: "campaign",
    campaign_id: id,
    campaign_name: "Campaign " + objectIndex + (variant ? " revised" : ""),
    date_start: "2026-" + String(month + 1).padStart(2, "0") + "-" + String(day).padStart(2, "0"),
    spend: (scale * 11) % 900_000,
    impressions: (scale * 13) % 1_000_000,
    clicks: (scale * 7) % 20_000,
    unique_clicks: (scale * 5) % 8_000,
    inline_link_clicks: (scale * 3) % 10_000,
    outbound_clicks: (scale * 2) % 6_000,
    frequency: 1 + ((objectIndex + month + day) % 9) / 10,
    cost_per_thruplay: 500 + ((objectIndex + month) % 300),
    result_type: objectIndex % 2 ? "messaging_conversation_started_7d" : "lead",
    action_totals: objectIndex % 5 === 0 ? null : actionTotals,
    raw_insights: rawInsights
  };
}

function makeDataset(includeDuplicates = false) {
  const months = [];
  for (let month = 0; month < MONTHS; month++) {
    const rows = [makeRow(0, month, 1), makeRow(0, month, 2)];
    for (let objectIndex = 1; objectIndex < OBJECTS; objectIndex++) {
      rows.push(makeRow(objectIndex, month, 1));
    }
    if (includeDuplicates) {
      // A later duplicate replaces the first slot without changing row order.
      rows.push(makeRow(0, month, 1, 1));
      rows.push(makeRow(500, month, 1, 2));
      rows.push(makeRow(OBJECTS - 1, month, 1, 3));
    }
    months.push(rows);
  }
  return months;
}

function createEmptySummary() {
  return {
    groups: new Map(),
    metrics: { spend: Object.create(null), impressions: 0, clicks: 0, results: 0, leads: 0 }
  };
}

function preferredActionValue(row, preferred, fallback) {
  const totals = row.action_totals;
  if (totals && typeof totals === "object" && !Array.isArray(totals)) {
    if (Object.hasOwn(totals, preferred)) return Number(totals[preferred]) || 0;
    if (Object.hasOwn(totals, fallback)) return Number(totals[fallback]) || 0;
    return 0;
  }
  let preferredTotal = null;
  let fallbackTotal = null;
  for (const action of row.raw_insights?.actions || []) {
    if (!action || action.action_type == null) continue;
    const value = Number(action.value) || 0;
    if (action.action_type === preferred) preferredTotal = (preferredTotal || 0) + value;
    else if (action.action_type === fallback) fallbackTotal = (fallbackTotal || 0) + value;
  }
  return preferredTotal ?? fallbackTotal ?? 0;
}

function createAggregate(row, objectId) {
  return {
    objectId,
    account_name: row.account_name,
    campaign_name: row.campaign_name,
    account_currency: row.account_currency,
    result_type: row.result_type,
    spend: 0,
    impressions: 0,
    clicks: 0,
    results: 0,
    lead_results: 0,
    frequency: row.frequency,
    cost_per_thruplay: row.cost_per_thruplay,
    unique_clicks: 0,
    inline_link_clicks: 0,
    outbound_clicks: 0,
    actionTotals: null,
    videoTotals: null,
    rankingValues: null
  };
}

function addSummaryRow(summary, row, objectId, scratch) {
  const spend = Number(row.spend) || 0;
  const impressions = Number(row.impressions) || 0;
  const clicks = Number(row.clicks) || 0;
  const results = preferredActionValue(
    row,
    "messaging_conversation_started_7d",
    "onsite_conversion.messaging_conversation_started"
  );
  const leads = preferredActionValue(row, "lead", "onsite_conversion.lead_grouped");
  scratch.results = results;
  scratch.lead_results = leads;
  const metrics = summary.metrics;
  const currency = row.account_currency || "UNKNOWN";
  metrics.spend[currency] = (metrics.spend[currency] || 0) + spend;
  metrics.impressions += impressions;
  metrics.clicks += clicks;
  metrics.results += results;
  metrics.leads += leads;

  let item = summary.groups.get(objectId);
  if (!item) {
    item = createAggregate(row, objectId);
    summary.groups.set(objectId, item);
  }
  item.spend += spend;
  item.impressions += impressions;
  item.clicks += clicks;
  item.results += results;
  item.lead_results += leads;
  if (row.account_name) item.account_name = row.account_name;
  if (row.campaign_name) item.campaign_name = row.campaign_name;
  if (row.account_currency) item.account_currency = row.account_currency;
  if (row.result_type) item.result_type = row.result_type;
  item.unique_clicks += Number(row.unique_clicks) || 0;
  item.inline_link_clicks += Number(row.inline_link_clicks) || 0;
  item.outbound_clicks += Number(row.outbound_clicks) || 0;

  const actionSource = row.action_totals && typeof row.action_totals === "object"
    ? row.action_totals
    : null;
  if (actionSource) {
    for (const type of Object.keys(actionSource)) {
      if (!item.actionTotals) item.actionTotals = Object.create(null);
      item.actionTotals[type] =
        (item.actionTotals[type] || 0) + (Number(actionSource[type]) || 0);
    }
  } else {
    for (const action of row.raw_insights?.actions || []) {
      if (!action || action.action_type == null) continue;
      if (!item.actionTotals) item.actionTotals = Object.create(null);
      const type = String(action.action_type);
      item.actionTotals[type] =
        (item.actionTotals[type] || 0) + (Number(action.value) || 0);
    }
  }

  const raw = row.raw_insights;
  for (const key of VIDEO_KEYS) {
    const values = raw?.[key] || row[key];
    if (!Array.isArray(values) || !values.length) continue;
    if (!item.videoTotals) item.videoTotals = Object.create(null);
    let total = item.videoTotals[key] || 0;
    for (const value of values) total += Number(value?.value) || 0;
    item.videoTotals[key] = total;
  }

  let rankingValues = item.rankingValues;
  if (!rankingValues || !Object.hasOwn(rankingValues, "purchase_roas")) {
    const candidate = row.purchase_roas ?? raw?.purchase_roas;
    if (candidate !== undefined && candidate !== null) {
      if (!rankingValues) rankingValues = item.rankingValues = Object.create(null);
      rankingValues.purchase_roas = Array.isArray(candidate)
        ? (candidate[0]?.value ?? null)
        : candidate;
    }
  }
}

function summarizeRows(rows) {
  const summary = createEmptySummary();
  const scratch = { results: 0, lead_results: 0 };
  for (const row of rows) {
    const objectId = row.campaign_id;
    if (!objectId) continue;
    addSummaryRow(summary, row, objectId, scratch);
  }
  return summary;
}

function dedupeRows(rows) {
  const index = new Map();
  const selected = [];
  for (const row of rows) {
    if (!row || row.level !== "campaign" || !row.date_start || !row.campaign_id) continue;
    let perDate = index.get(row.date_start);
    if (!perDate) index.set(row.date_start, perDate = new Map());
    const existing = perDate.get(row.campaign_id);
    if (existing === undefined) {
      perDate.set(row.campaign_id, selected.length);
      selected.push(row);
    } else {
      selected[existing] = row;
    }
  }
  return selected;
}

function dedupeAndSummarize(rows) {
  const index = new Map();
  const selected = [];
  let summary = null;
  let foundDuplicate = false;
  const scratch = { results: 0, lead_results: 0 };

  for (const row of rows) {
    if (!row || row.level !== "campaign" || !row.date_start || !row.campaign_id) continue;
    let perDate = index.get(row.date_start);
    if (!perDate) index.set(row.date_start, perDate = new Map());
    const existing = perDate.get(row.campaign_id);
    if (existing === undefined) {
      perDate.set(row.campaign_id, selected.length);
      selected.push(row);
      if (!foundDuplicate) {
        if (!summary) summary = createEmptySummary();
        addSummaryRow(summary, row, row.campaign_id, scratch);
      }
    } else {
      selected[existing] = row;
      if (!foundDuplicate) {
        foundDuplicate = true;
        summary = null;
      }
    }
  }

  return foundDuplicate
    ? summarizeRows(selected)
    : (summary || createEmptySummary());
}

function mergeMetricMap(target, source, additive = true) {
  if (!source) return;
  if (!target) return source;
  for (const key of Object.keys(source)) {
    if (additive) target[key] = (target[key] || 0) + source[key];
    else if (!Object.hasOwn(target, key)) target[key] = source[key];
  }
  return target;
}

function mergeSummary(target, source) {
  for (const [currency, value] of Object.entries(source.metrics.spend)) {
    target.metrics.spend[currency] = (target.metrics.spend[currency] || 0) + value;
  }
  target.metrics.impressions += source.metrics.impressions;
  target.metrics.clicks += source.metrics.clicks;
  target.metrics.results += source.metrics.results;
  target.metrics.leads += source.metrics.leads;
  for (const [id, sourceRow] of source.groups) {
    let targetRow = target.groups.get(id);
    if (!targetRow) {
      target.groups.set(id, sourceRow);
      continue;
    }
    targetRow.spend += sourceRow.spend;
    targetRow.impressions += sourceRow.impressions;
    targetRow.clicks += sourceRow.clicks;
    targetRow.results += sourceRow.results;
    targetRow.lead_results += sourceRow.lead_results;
    if (sourceRow.account_name) targetRow.account_name = sourceRow.account_name;
    if (sourceRow.campaign_name) targetRow.campaign_name = sourceRow.campaign_name;
    if (sourceRow.account_currency) targetRow.account_currency = sourceRow.account_currency;
    if (sourceRow.result_type) targetRow.result_type = sourceRow.result_type;
    targetRow.unique_clicks += sourceRow.unique_clicks;
    targetRow.inline_link_clicks += sourceRow.inline_link_clicks;
    targetRow.outbound_clicks += sourceRow.outbound_clicks;
    targetRow.actionTotals = mergeMetricMap(targetRow.actionTotals, sourceRow.actionTotals);
    targetRow.videoTotals = mergeMetricMap(targetRow.videoTotals, sourceRow.videoTotals);
    targetRow.rankingValues = mergeMetricMap(targetRow.rankingValues, sourceRow.rankingValues, false);
  }
  source.groups.clear();
}

function build(months, mode) {
  const total = createEmptySummary();
  for (const rows of months) {
    const monthSummary = mode === "old"
      ? summarizeRows(dedupeRows(rows))
      : dedupeAndSummarize(rows);
    mergeSummary(total, monthSummary);
  }
  return total;
}

function snapshot(summary) {
  return {
    metrics: {
      spend: Object.entries(summary.metrics.spend).sort(),
      impressions: summary.metrics.impressions,
      clicks: summary.metrics.clicks,
      results: summary.metrics.results,
      leads: summary.metrics.leads
    },
    groups: [...summary.groups].map(([id, row]) => ({
      id,
      account_name: row.account_name,
      campaign_name: row.campaign_name,
      account_currency: row.account_currency,
      result_type: row.result_type,
      spend: row.spend,
      impressions: row.impressions,
      clicks: row.clicks,
      results: row.results,
      lead_results: row.lead_results,
      frequency: row.frequency,
      cost_per_thruplay: row.cost_per_thruplay,
      unique_clicks: row.unique_clicks,
      inline_link_clicks: row.inline_link_clicks,
      outbound_clicks: row.outbound_clicks,
      actionTotals: row.actionTotals ? Object.entries(row.actionTotals).sort() : null,
      videoTotals: row.videoTotals ? Object.entries(row.videoTotals).sort() : null,
      rankingValues: row.rankingValues ? Object.entries(row.rankingValues).sort() : null
    }))
  };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function measure(months, mode, iterations = 5) {
  const samples = [];
  for (let i = 0; i < iterations; i++) {
    const started = performance.now();
    const result = build(months, mode);
    samples.push(performance.now() - started);
    if (i === 0) assert.equal(result.groups.size, OBJECTS);
  }
  return median(samples);
}

const uniqueMonths = makeDataset(false);
const duplicateMonths = makeDataset(true);
const oldUnique = build(uniqueMonths, "old");
const fusedUnique = build(uniqueMonths, "fused");
assert.deepEqual(snapshot(fusedUnique), snapshot(oldUnique),
  "unique-row fast path must exactly match dedupe-then-summary");
const oldDuplicates = build(duplicateMonths, "old");
const fusedDuplicates = build(duplicateMonths, "fused");
assert.deepEqual(snapshot(fusedDuplicates), snapshot(oldDuplicates),
  "duplicate fallback must preserve last-row-wins order and all aggregate fields");

const oldMs = measure(uniqueMonths, "old");
const fusedMs = measure(uniqueMonths, "fused");
const duplicateFallbackMs = measure(duplicateMonths, "fused");
console.log(JSON.stringify({
  benchmark: "ads_manager_dedupe_and_month_summary",
  months: MONTHS,
  unique_objects_per_month: OBJECTS,
  unique_payload_rows: uniqueMonths.reduce((sum, month) => sum + month.length, 0),
  duplicate_payload_rows: duplicateMonths.reduce((sum, month) => sum + month.length, 0),
  unique_rows_correctness: "Exact KPI totals, per-object spend/click/action/video/ranking aggregates and metadata match.",
  duplicate_rows_correctness: "Exact last-row-wins values, first-occurrence ordering, metadata and metric summaries match the existing path.",
  unique_path_median_ms: { dedupe_then_summary: Number(oldMs.toFixed(2)), fused: Number(fusedMs.toFixed(2)) },
  unique_path_elapsed_reduction_percent: Number(((1 - fusedMs / oldMs) * 100).toFixed(1)),
  duplicate_fallback_median_ms: Number(duplicateFallbackMs.toFixed(2)),
  scope_note: "Synthetic Node benchmark over prebuilt monthly objects; CPU-only. Does not measure browser render, network, JSON parsing or live Meta payloads."
}, null, 2));
