#!/usr/bin/env node
/**
 * Measures retained heap after a full Dashboard range load.
 *
 * The reference keeps every selected daily row in state.rows after the
 * monthly cache evicts older payload files. The candidate keeps only small
 * per-file KPI/chart summaries and the same bounded monthly cache.
 *
 * Node must run with --expose-gc. The benchmark uses 134 accounts,
 * 50 campaigns/account, and 90 days (603,000 daily rows).
 */
import assert from "node:assert/strict";

if (typeof global.gc !== "function") {
  throw new Error("Run this benchmark with node --expose-gc");
}

const ACCOUNTS = 134;
const CAMPAIGNS_PER_ACCOUNT = 50;
const DAYS = 90;
const DAYS_PER_MONTH = 30;
const MONTHS = 3;
const MAX_CACHED_FILES = 96;
const MAX_CACHED_ROWS = 100_000;

function makeEmptySummary() {
  return {
    spend: {},
    impressions: 0,
    clicks: 0,
    results: 0,
    leads: 0,
    dateSet: new Set(),
    currencySet: new Set(),
    spendByCurrencyDate: new Map(),
    resultsByDate: new Map()
  };
}

function addRow(summary, row) {
  const currency = row.account_currency || "UNKNOWN";
  const date = row.date_start;
  const spendValue = Number(row.spend) || 0;
  const results = Number(row.action_totals.messaging_conversation_started_7d) || 0;
  const leads = Number(row.action_totals.lead) || 0;

  summary.spend[currency] = (summary.spend[currency] || 0) + spendValue;
  summary.impressions += row.impressions;
  summary.clicks += row.clicks;
  summary.results += results;
  summary.leads += leads;

  summary.dateSet.add(date);
  summary.currencySet.add(currency);
  summary.resultsByDate.set(
    date,
    (summary.resultsByDate.get(date) || 0) + results
  );

  let daily = summary.spendByCurrencyDate.get(currency);
  if (!daily) {
    daily = new Map();
    summary.spendByCurrencyDate.set(currency, daily);
  }
  daily.set(date, (daily.get(date) || 0) + spendValue);
}

function summarizeRows(rows) {
  const summary = makeEmptySummary();
  for (const row of rows) addRow(summary, row);
  return summary;
}

function mergeSummary(target, source) {
  for (const [currency, value] of Object.entries(source.spend)) {
    target.spend[currency] = (target.spend[currency] || 0) + value;
  }
  target.impressions += source.impressions;
  target.clicks += source.clicks;
  target.results += source.results;
  target.leads += source.leads;

  for (const date of source.dateSet) target.dateSet.add(date);
  for (const currency of source.currencySet) target.currencySet.add(currency);

  for (const [currency, sourceDates] of source.spendByCurrencyDate) {
    let targetDates = target.spendByCurrencyDate.get(currency);
    if (!targetDates) {
      targetDates = new Map();
      target.spendByCurrencyDate.set(currency, targetDates);
    }
    for (const [date, value] of sourceDates) {
      targetDates.set(date, (targetDates.get(date) || 0) + value);
    }
  }

  for (const [date, value] of source.resultsByDate) {
    target.resultsByDate.set(
      date,
      (target.resultsByDate.get(date) || 0) + value
    );
  }
  return target;
}

function summarySnapshot(summary) {
  return {
    spend: Object.fromEntries(Object.entries(summary.spend).sort()),
    impressions: summary.impressions,
    clicks: summary.clicks,
    results: summary.results,
    leads: summary.leads,
    dates: [...summary.dateSet].sort(),
    currencies: [...summary.currencySet].sort(),
    spendByCurrencyDate: Object.fromEntries(
      [...summary.spendByCurrencyDate]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([currency, dates]) => [
          currency,
          Object.fromEntries([...dates].sort(([a], [b]) => a.localeCompare(b)))
        ])
    ),
    resultsByDate: Object.fromEntries(
      [...summary.resultsByDate].sort(([a], [b]) => a.localeCompare(b))
    )
  };
}

const CURRENCIES = ["VND", "USD", "EUR"];

function makeMonthRows(accountIndex, monthIndex) {
  const rows = [];
  const accountId = String(100000000 + accountIndex);
  const currency = CURRENCIES[accountIndex % CURRENCIES.length];

  for (let dayInMonth = 0; dayInMonth < DAYS_PER_MONTH; dayInMonth++) {
    const dayIndex = monthIndex * DAYS_PER_MONTH + dayInMonth;
    const dateStart = new Date(Date.UTC(2026, 0, dayIndex + 1))
      .toISOString()
      .slice(0, 10);

    for (let campaignIndex = 0; campaignIndex < CAMPAIGNS_PER_ACCOUNT; campaignIndex++) {
      const campaignId = String(6000000000000000 + campaignIndex);
      const spend = (
        (accountIndex + 5) *
        (campaignIndex + 11) *
        (dayIndex + 17)
      ) % 500000;

      rows.push({
        account_id: accountId,
        account_name: "Synthetic Account " + accountIndex,
        account_currency: currency,
        level: "campaign",
        campaign_id: campaignId,
        campaign_name: "Campaign " + campaignIndex,
        date_start: dateStart,
        date_stop: dateStart,
        spend,
        impressions: (accountIndex + campaignIndex + dayIndex + 1) * 31,
        clicks: (accountIndex * 3 + campaignIndex + dayIndex + 1) % 500,
        action_totals: {
          messaging_conversation_started_7d: (accountIndex + campaignIndex + dayIndex) % 7,
          lead: (accountIndex * 2 + campaignIndex + dayIndex) % 5
        },
        raw_insights: {
          actions: [
            { action_type: "messaging_conversation_started_7d", value: "3" },
            { action_type: "lead", value: "2" },
            { action_type: "post_engagement", value: "8" }
          ],
          video_play_actions: [
            { action_type: "video_view", value: "17" }
          ]
        },
        placement_breakdown: {
          publisher_platform: ["facebook", "instagram"],
          platform_position: ["feed", "story"]
        },
        targeting_snapshot: {
          age_min: 25,
          age_max: 55,
          genders: [1, 2],
          geo_locations: { countries: ["VN"] }
        }
      });
    }
  }
  return rows;
}

function cacheResolvedMonth(cache, key, rows, currentRowCount) {
  cache.set(key, { rows, rowCount: rows.length });
  let rowCount = currentRowCount + rows.length;

  for (const [oldestKey, entry] of cache) {
    if (
      cache.size <= MAX_CACHED_FILES &&
      rowCount <= MAX_CACHED_ROWS
    ) break;
    cache.delete(oldestKey);
    rowCount -= entry.rowCount;
  }
  return rowCount;
}

function runReferenceRetention() {
  const cache = new Map();
  let cacheRowCount = 0;
  const stateRows = [];

  for (let account = 0; account < ACCOUNTS; account++) {
    for (let month = 0; month < MONTHS; month++) {
      const rows = makeMonthRows(account, month);
      stateRows.push(...rows);
      cacheRowCount = cacheResolvedMonth(
        cache,
        account + "/" + month,
        rows,
        cacheRowCount
      );
    }
  }

  return {
    cache,
    cacheRowCount,
    stateRows,
    sourceRows: ACCOUNTS * CAMPAIGNS_PER_ACCOUNT * DAYS
  };
}

function runSummaryRetention() {
  const cache = new Map();
  let cacheRowCount = 0;
  const jobSummaries = [];
  let sourceRows = 0;

  for (let account = 0; account < ACCOUNTS; account++) {
    for (let month = 0; month < MONTHS; month++) {
      const rows = makeMonthRows(account, month);
      sourceRows += rows.length;

      // This is the bounded per-file working set in loadRows(). It is released
      // after the summary is created; the cache may still retain the payload.
      const jobSummary = summarizeRows(rows);
      jobSummaries.push(jobSummary);

      cacheRowCount = cacheResolvedMonth(
        cache,
        account + "/" + month,
        rows,
        cacheRowCount
      );
    }
  }

  const summary = makeEmptySummary();
  for (const jobSummary of jobSummaries) mergeSummary(summary, jobSummary);
  jobSummaries.length = 0;

  return {
    cache,
    cacheRowCount,
    summary,
    sourceRows
  };
}

function collectGarbage() {
  for (let i = 0; i < 3; i++) global.gc();
}

collectGarbage();
const referenceBaseline = process.memoryUsage().heapUsed;
let reference = runReferenceRetention();
collectGarbage();
const referenceHeap = process.memoryUsage().heapUsed;
const referenceRetainedBytes = referenceHeap - referenceBaseline;
const referenceSummary = summarizeRows(reference.stateRows);
const referenceSnapshot = summarySnapshot(referenceSummary);
const referenceRows = reference.stateRows.length;
const referenceCacheRows = reference.cacheRowCount;

reference = null;
collectGarbage();

const summaryBaseline = process.memoryUsage().heapUsed;
let summarized = runSummaryRetention();
collectGarbage();
const summaryHeap = process.memoryUsage().heapUsed;
const summarizedRetainedBytes = summaryHeap - summaryBaseline;
const summarizedSnapshot = summarySnapshot(summarized.summary);

assert.deepEqual(
  summarizedSnapshot,
  referenceSnapshot,
  "summary-only path must match the source-row KPI and daily chart results"
);
assert.equal(summarized.sourceRows, referenceRows);
assert.equal(summarized.cacheRowCount, referenceCacheRows);

const reduction = referenceRetainedBytes > 0
  ? (1 - summarizedRetainedBytes / referenceRetainedBytes) * 100
  : 0;

console.log(JSON.stringify({
  benchmark: "dashboard_daily_row_retention",
  source_rows: referenceRows,
  accounts: ACCOUNTS,
  campaigns_per_account: CAMPAIGNS_PER_ACCOUNT,
  days: DAYS,
  monthly_files: ACCOUNTS * MONTHS,
  cached_files_after_load: summarized.cache.size,
  cached_rows_after_load: summarized.cacheRowCount,
  retained_state_rows: {
    reference: referenceRows,
    summarized: 0
  },
  retained_heap_bytes_after_gc: {
    reference_state_rows: referenceRetainedBytes,
    summarized_metrics_only: summarizedRetainedBytes
  },
  retained_heap_reduction_percent: Number(reduction.toFixed(1)),
  equality: "Exact KPI totals, currencies, dates, daily spend series, and daily result series.",
  scope_note: "Synthetic Node heap-retention model using --expose-gc. Models the same 96-file/100,000-row LRU cache in both paths; excludes browser DOM/Chart.js objects, network buffers, and live production data."
}, null, 2));
