#!/usr/bin/env node
/**
 * Compare the retained daily-row Ads Manager path with the monthly-summary
 * path on a synthetic 365-day account. Run with --expose-gc.
 * Both scenarios use the same 96-file / 100,000-payload-row LRU.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const MONTHS = 12;
const CAMPAIGNS = 10_001;
const MAX_FILES = 96;
const MAX_ROWS = 100_000;
const GENERIC = ["unique_clicks", "inline_link_clicks", "outbound_clicks"];
const VIDEOS = ["video_play_actions", "video_p25_watched_actions"];
const ACTIONS = ["messaging_conversation_started_7d", "lead", "post_engagement", "landing_page_view", "purchase"];

function row(campaign, month, day, duplicate = false) {
  const id = "campaign-" + String(campaign).padStart(5, "0");
  const date = "2026-" + String(month + 1).padStart(2, "0") + "-" + String(day).padStart(2, "0");
  const scale = (campaign + 3) * (month + 5) * (day + 7);
  const results = (campaign * 2 + month + day + (duplicate ? 3 : 0)) % 13;
  const leads = (campaign + month + day + (duplicate ? 2 : 0)) % 9;
  return {
    account_id: "123456", account_name: "Synthetic VND Account", account_currency: "VND",
    level: "campaign", campaign_id: id, campaign_name: "Synthetic Campaign " + campaign,
    date_start: date, date_stop: date,
    spend: (scale * (duplicate ? 7 : 5)) % 900000,
    impressions: (scale * (duplicate ? 11 : 13)) % 1000000,
    clicks: (scale * (duplicate ? 3 : 2)) % 20000,
    unique_clicks: (scale * 5) % 5000,
    inline_link_clicks: (scale * 7) % 7000,
    outbound_clicks: (scale * 11) % 6000,
    action_totals: { messaging_conversation_started_7d: results, lead: leads },
    frequency: 1 + ((campaign + month + day) % 7) / 10,
    cost_per_thruplay: 1000 + ((campaign + month) % 50),
    raw_insights: {
      actions: ACTIONS.map((action_type, index) => ({
        action_type,
        value: String([results, leads, results + 4, results + 2, (campaign + month) % 4][index])
      })),
      video_play_actions: [{ action_type: "video_view", value: String((scale * 3) % 1000) }],
      video_p25_watched_actions: [{ action_type: "video_view", value: String((scale * 2) % 800) }],
      ...(campaign % 100 === 0 ? {
        purchase_roas: [{ action_type: "omni_purchase", value: String(1.1 + ((campaign + month) % 17) / 10) }]
      } : {})
    }
  };
}

function monthPayload(month) {
  const rows = [row(0, month, 1), row(0, month, 2)];
  for (let campaign = 1; campaign < CAMPAIGNS; campaign++) rows.push(row(campaign, month, 1));
  rows.push(row(0, month, 1, true)); // last-row-wins duplicate
  rows.push({ account_id: "123456", level: "adset", adset_id: "set-1", date_start: rows[0].date_start });
  rows.push({ account_id: "123456", level: "ad", ad_id: "ad-1", date_start: rows[0].date_start });
  return rows;
}

function dedupeCampaigns(payload) {
  const index = new Map();
  const rows = [];
  for (const source of payload) {
    if (source?.level !== "campaign" || !source.date_start) continue;
    let dates = index.get(source.campaign_id);
    if (!dates) index.set(source.campaign_id, dates = new Map());
    const existing = dates.get(source.date_start);
    if (existing === undefined) {
      dates.set(source.date_start, rows.length);
      rows.push(source);
    } else rows[existing] = source;
  }
  return rows;
}

function cacheMonth(cache, key, payload, count) {
  cache.set(key, { rows: payload, rowCount: payload.length });
  count += payload.length;
  for (const [oldest, entry] of cache) {
    if (cache.size <= MAX_FILES && count <= MAX_ROWS) break;
    cache.delete(oldest);
    count -= entry.rowCount;
  }
  return count;
}

function createReferenceAggregate(source) {
  return {
    id: source.campaign_id, campaign_name: source.campaign_name,
    account_name: source.account_name, account_currency: source.account_currency,
    spend: 0, impressions: 0, clicks: 0, results: 0, leads: 0,
    frequency: source.frequency, cost_per_thruplay: source.cost_per_thruplay,
    _source_rows: []
  };
}

function addReferenceRow(target, source) {
  target.spend += Number(source.spend) || 0;
  target.impressions += Number(source.impressions) || 0;
  target.clicks += Number(source.clicks) || 0;
  target.results += Number(source.action_totals?.messaging_conversation_started_7d) || 0;
  target.leads += Number(source.action_totals?.lead) || 0;
  if (source.campaign_name) target.campaign_name = source.campaign_name;
  if (source.account_name) target.account_name = source.account_name;
  if (source.account_currency) target.account_currency = source.account_currency;
  target._source_rows.push(source);
}

function addMetricMaps(sourceRows) {
  const generic = Object.create(null);
  const actions = Object.create(null);
  const videos = Object.create(null);
  const rankings = Object.create(null);
  for (const source of sourceRows) {
    for (const key of GENERIC) generic[key] = (generic[key] || 0) + (Number(source[key]) || 0);
    for (const action of source.raw_insights?.actions || []) {
      if (!action || action.action_type == null) continue;
      const type = String(action.action_type);
      actions[type] = (actions[type] || 0) + (Number(action.value) || 0);
    }
    for (const key of VIDEOS) {
      const values = source.raw_insights?.[key] || source[key] || [];
      if (!Array.isArray(values)) continue;
      let total = Object.hasOwn(videos, key) ? videos[key] : 0;
      for (const value of values) total += Number(value?.value) || 0;
      videos[key] = total;
    }
    if (!Object.hasOwn(rankings, "purchase_roas")) {
      const candidate = source.purchase_roas ?? source.raw_insights?.purchase_roas;
      if (candidate !== undefined && candidate !== null) {
        rankings.purchase_roas = Array.isArray(candidate) ? (candidate[0]?.value ?? null) : candidate;
      }
    }
  }
  return { generic, actions, videos, rankings };
}

function snapshotReference(item) {
  const m = addMetricMaps(item._source_rows);
  return {
    id: item.id, campaign_name: item.campaign_name, spend: item.spend,
    impressions: item.impressions, clicks: item.clicks, results: item.results,
    leads: item.leads, frequency: item.frequency, cost_per_thruplay: item.cost_per_thruplay,
    unique_clicks: m.generic.unique_clicks || 0,
    inline_link_clicks: m.generic.inline_link_clicks || 0,
    outbound_clicks: m.generic.outbound_clicks || 0,
    actionTotals: Object.fromEntries(Object.entries(m.actions).sort()),
    actionFound: Object.keys(m.actions).sort(),
    videoTotals: Object.fromEntries(Object.entries(m.videos).sort()),
    videoFound: Object.keys(m.videos).sort(),
    rankingValues: Object.fromEntries(Object.entries(m.rankings).sort())
  };
}

function createSummaryAggregate(source) {
  return {
    id: source.campaign_id, campaign_name: source.campaign_name,
    account_name: source.account_name, account_currency: source.account_currency,
    spend: 0, impressions: 0, clicks: 0, results: 0, leads: 0,
    frequency: source.frequency, cost_per_thruplay: source.cost_per_thruplay,
    unique_clicks: 0, inline_link_clicks: 0, outbound_clicks: 0,
    actionTotals: Object.create(null), videoTotals: Object.create(null),
    rankingValues: null
  };
}

function addSummaryRow(target, source) {
  target.spend += Number(source.spend) || 0;
  target.impressions += Number(source.impressions) || 0;
  target.clicks += Number(source.clicks) || 0;
  target.results += Number(source.action_totals?.messaging_conversation_started_7d) || 0;
  target.leads += Number(source.action_totals?.lead) || 0;
  if (source.campaign_name) target.campaign_name = source.campaign_name;
  if (source.account_name) target.account_name = source.account_name;
  if (source.account_currency) target.account_currency = source.account_currency;
  for (const key of GENERIC) target[key] = (target[key] || 0) + (Number(source[key]) || 0);
  for (const action of source.raw_insights?.actions || []) {
    if (!action || action.action_type == null) continue;
    const type = String(action.action_type);
    target.actionTotals[type] = (target.actionTotals[type] || 0) + (Number(action.value) || 0);
  }
  for (const key of VIDEOS) {
    const values = source.raw_insights?.[key] || source[key] || [];
    if (!Array.isArray(values)) continue;
    let total = Object.hasOwn(target.videoTotals, key) ? target.videoTotals[key] : 0;
    for (const value of values) total += Number(value?.value) || 0;
    target.videoTotals[key] = total;
  }
  if (!target.rankingValues || !Object.hasOwn(target.rankingValues, "purchase_roas")) {
    const candidate = source.purchase_roas ?? source.raw_insights?.purchase_roas;
    if (candidate !== undefined && candidate !== null) {
      if (!target.rankingValues) target.rankingValues = Object.create(null);
      target.rankingValues.purchase_roas = Array.isArray(candidate) ? (candidate[0]?.value ?? null) : candidate;
    }
  }
}

function mergeSummary(target, source) {
  for (const key of ["spend", "impressions", "clicks", "results", "leads"]) target[key] += source[key];
  for (const key of ["campaign_name", "account_name", "account_currency"]) if (source[key]) target[key] = source[key];
  for (const key of GENERIC) target[key] += source[key];
  for (const key of Object.keys(source.actionTotals)) target.actionTotals[key] = (target.actionTotals[key] || 0) + source.actionTotals[key];
  for (const key of Object.keys(source.videoTotals)) {
    const previous = Object.hasOwn(target.videoTotals, key) ? target.videoTotals[key] : 0;
    target.videoTotals[key] = previous + source.videoTotals[key];
  }
  if (source.rankingValues) {
    if (!target.rankingValues) target.rankingValues = Object.create(null);
    for (const key of Object.keys(source.rankingValues)) {
      if (!Object.hasOwn(target.rankingValues, key)) target.rankingValues[key] = source.rankingValues[key];
    }
  }
}

function snapshotSummary(item) {
  return {
    id: item.id, campaign_name: item.campaign_name, spend: item.spend,
    impressions: item.impressions, clicks: item.clicks, results: item.results,
    leads: item.leads, frequency: item.frequency, cost_per_thruplay: item.cost_per_thruplay,
    unique_clicks: item.unique_clicks || 0,
    inline_link_clicks: item.inline_link_clicks || 0,
    outbound_clicks: item.outbound_clicks || 0,
    actionTotals: Object.fromEntries(Object.entries(item.actionTotals).sort()),
    actionFound: Object.keys(item.actionTotals).sort(),
    videoTotals: Object.fromEntries(Object.entries(item.videoTotals).sort()),
    videoFound: Object.keys(item.videoTotals).sort(),
    rankingValues: Object.fromEntries(Object.entries(item.rankingValues || {}).sort())
  };
}

function build(mode) {
  const cache = new Map();
  let cachedRows = 0;
  const stateRows = [];
  const groups = new Map();

  for (let month = 0; month < MONTHS; month++) {
    let payload = monthPayload(month);
    let dailyRows = dedupeCampaigns(payload);
    if (mode === "reference") {
      stateRows.push(...dailyRows);
    } else {
      const monthGroups = new Map();
      for (const source of dailyRows) {
        let item = monthGroups.get(source.campaign_id);
        if (!item) monthGroups.set(source.campaign_id, item = createSummaryAggregate(source));
        addSummaryRow(item, source);
      }
      for (const [id, source] of monthGroups) {
        const target = groups.get(id);
        if (!target) groups.set(id, source);
        else mergeSummary(target, source);
      }
      monthGroups.clear();
    }
    cachedRows = cacheMonth(cache, "123456/" + month, payload, cachedRows);
    dailyRows = null;
    payload = null;
  }

  let aggregates;
  if (mode === "reference") {
    for (const source of stateRows) {
      let item = groups.get(source.campaign_id);
      if (!item) groups.set(source.campaign_id, item = createReferenceAggregate(source));
      addReferenceRow(item, source);
    }
    aggregates = [...groups.values()];
  } else {
    aggregates = [...groups.values()];
  }
  aggregates.sort((a, b) => b.spend - a.spend);
  return { cache, cachedRows, stateRows, aggregates };
}

function snapshot(result, mode) {
  return result.aggregates.map(mode === "reference" ? snapshotReference : snapshotSummary);
}
function gc() { for (let i = 0; i < 4; i++) global.gc(); }
function measure(mode) {
  gc();
  const base = process.memoryUsage().heapUsed;
  const result = build(mode);
  gc();
  const retained = process.memoryUsage().heapUsed - base;
  return {
    mode, retained,
    cacheFiles: result.cache.size, cacheRows: result.cachedRows,
    payloadRows: MONTHS * (CAMPAIGNS + 4),
    stateRows: result.stateRows.length,
    objectCount: result.aggregates.length,
    rankingSummaryObjects: mode === "candidate"
      ? result.aggregates.filter(item => item.rankingValues !== null).length
      : null,
    snapshot: snapshot(result, mode)
  };
}
function child(mode) {
  const proc = spawnSync(process.execPath, ["--expose-gc", fileURLToPath(import.meta.url), "--measure=" + mode], {
    encoding: "utf8", maxBuffer: 32 * 1024 * 1024
  });
  if (proc.error) throw proc.error;
  if (proc.status !== 0) throw new Error(proc.stderr || proc.stdout || "benchmark child failed");
  return JSON.parse(proc.stdout);
}

const arg = process.argv.find(x => x.startsWith("--measure="));
if (arg) {
  if (typeof global.gc !== "function") throw new Error("Use --expose-gc");
  const mode = arg.slice("--measure=".length);
  if (mode !== "reference" && mode !== "candidate") throw new Error("Unknown mode");
  console.log(JSON.stringify(measure(mode)));
} else {
  if (typeof global.gc !== "function") throw new Error("Use --expose-gc");
  const reference = child("reference");
  const candidate = child("candidate");
  assert.deepEqual(candidate.snapshot, reference.snapshot, "exact object/custom metrics must match");
  assert.equal(reference.payloadRows, 120060);
  assert.equal(reference.stateRows, 120024);
  assert.equal(candidate.stateRows, 0);
  assert.equal(reference.objectCount, 10001);
  assert.equal(candidate.objectCount, 10001);
  assert.equal(candidate.rankingSummaryObjects, 101,
    "only campaigns with actual ranking values should allocate ranking maps");
  assert.equal(reference.cacheFiles, candidate.cacheFiles);
  assert.equal(reference.cacheRows, candidate.cacheRows);
  const reduction = (1 - candidate.retained / reference.retained) * 100;
  console.log(JSON.stringify({
    benchmark: "ads_manager_365_day_row_retention",
    months: MONTHS,
    payload_rows: reference.payloadRows,
    selected_campaign_daily_rows: reference.stateRows,
    aggregated_campaign_objects: reference.objectCount,
    cached_files_after_load: candidate.cacheFiles,
    cached_payload_rows_after_load: candidate.cacheRows,
    retained_state_rows: { reference: reference.stateRows, candidate: candidate.stateRows },
    retained_heap_bytes_after_gc: { reference_daily_rows: reference.retained, candidate_monthly_aggregates: candidate.retained },
    retained_heap_reduction_percent: Number(reduction.toFixed(1)),
    correctness: "Exact ordered spend/KPI/action/video/generic metric totals, presence flags, ranking, metadata and stable spend-sort equality.",
    scope_note: "Synthetic isolated Node --expose-gc comparison. Both paths use the same 96-file/100,000-payload-row cache and compact Meta rows; excludes browser DOM, Chart.js, network buffers and live production data."
  }, null, 2));
}