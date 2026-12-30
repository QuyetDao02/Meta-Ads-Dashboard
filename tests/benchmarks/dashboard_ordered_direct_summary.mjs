#!/usr/bin/env node
/**
 * Compare Dashboard monthly summary retention before/after ordered direct
 * collection. In-order jobs update the final summary; out-of-order jobs wait
 * in a pending Map and are merged strictly by account/month job index.
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

const ACCOUNTS = 134;
const MONTHS = 3;
const DAYS_PER_MONTH = 30;
const OBJECTS_PER_ACCOUNT = 50;
const CONCURRENCY = 8;
const RUNS = Math.max(3, Number(process.env.DASHBOARD_ORDERED_SUMMARY_RUNS || 5));
const WARMUPS = 2;
const CURRENCIES = ["VND", "USD", "EUR"];

function makeJobs() {
  const jobs = [];
  for (let account = 0; account < ACCOUNTS; account++) {
    const accountId = String(100000000 + account);
    const currency = CURRENCIES[account % CURRENCIES.length];
    for (let month = 0; month < MONTHS; month++) {
      const rows = [];
      for (let day = 0; day < DAYS_PER_MONTH; day++) {
        const date = new Date(Date.UTC(2026, month, day + 1)).toISOString().slice(0, 10);
        for (let object = 0; object < OBJECTS_PER_ACCOUNT; object++) {
          rows.push({
            account_id: accountId,
            account_currency: currency,
            date_start: date,
            spend: ((account + 3) * (object + 7) * (day + 11) * (month + 1)) % 500000 / 100,
            impressions: (account + object + day + month + 1) * 17,
            clicks: (account * 2 + object + day + month + 1) % 100,
            results: (account + object + day + month) % 6,
            leads: (account * 2 + object + day + month) % 4
          });
        }
      }
      jobs.push({ accountId, month, rows });
    }
  }
  return jobs;
}

function emptySummary() {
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

function collectMetrics(rows, target = null) {
  const summary = target || emptySummary();
  let impressions = summary.impressions;
  let clicks = summary.clicks;
  let results = summary.results;
  let leads = summary.leads;
  const spend = summary.spend;
  const dateSet = summary.dateSet;
  const currencySet = summary.currencySet;
  const spendByCurrencyDate = summary.spendByCurrencyDate;
  const resultsByDate = summary.resultsByDate;

  for (const row of rows) {
    const currency = row.account_currency || "UNKNOWN";
    const date = row.date_start;
    const spendValue = Number(row.spend) || 0;
    spend[currency] = (spend[currency] || 0) + spendValue;
    impressions += Number(row.impressions) || 0;
    clicks += Number(row.clicks) || 0;
    results += Number(row.results) || 0;
    leads += Number(row.leads) || 0;
    dateSet.add(date);
    currencySet.add(currency);
    resultsByDate.set(date, (resultsByDate.get(date) || 0) + (Number(row.results) || 0));
    if (!date) continue;
    let daily = spendByCurrencyDate.get(currency);
    if (!daily) {
      daily = new Map();
      spendByCurrencyDate.set(currency, daily);
    }
    daily.set(date, (daily.get(date) || 0) + spendValue);
  }

  summary.impressions = impressions;
  summary.clicks = clicks;
  summary.results = results;
  summary.leads = leads;
  return summary;
}

function mergeMetrics(target, source) {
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
    target.resultsByDate.set(date, (target.resultsByDate.get(date) || 0) + value);
  }
  return target;
}

function buildOld(jobs, completionOrder) {
  const summaries = new Array(jobs.length);
  for (const jobIndex of completionOrder) {
    summaries[jobIndex] = collectMetrics(jobs[jobIndex].rows);
  }
  const combined = emptySummary();
  for (const summary of summaries) {
    if (summary) mergeMetrics(combined, summary);
  }
  return {
    summary: combined,
    summaryObjectsCreated: summaries.filter(Boolean).length,
    peakUnmergedSummaries: summaries.filter(Boolean).length
  };
}

function buildOrderedIncremental(jobs, completionOrder) {
  let combined = null;
  const pending = new Map();
  let nextIndex = 0;
  let summaryObjectsCreated = 0;
  let peakPending = 0;
  let peakUnmergedSummaries = 0;

  for (const jobIndex of completionOrder) {
    const summary = collectMetrics(jobs[jobIndex].rows);
    summaryObjectsCreated++;
    peakUnmergedSummaries = Math.max(peakUnmergedSummaries, pending.size + 1);

    if (jobIndex === nextIndex) {
      combined = combined ? mergeMetrics(combined, summary) : summary;
      nextIndex++;
    } else {
      pending.set(jobIndex, summary);
      peakPending = Math.max(peakPending, pending.size);
    }

    while (pending.has(nextIndex)) {
      const nextSummary = pending.get(nextIndex);
      pending.delete(nextIndex);
      combined = combined ? mergeMetrics(combined, nextSummary) : nextSummary;
      nextIndex++;
    }
  }

  assert.equal(nextIndex, jobs.length, "all ordered summaries must be drained");
  assert.equal(pending.size, 0, "no pending summaries may remain");
  return {
    summary: combined || emptySummary(),
    summaryObjectsCreated,
    peakPending,
    peakUnmergedSummaries
  };
}

function completionOrders(count) {
  const ordered = Array.from({ length: count }, (_, index) => index);
  const waveReverse = [];
  for (let start = 0; start < count; start += CONCURRENCY) {
    const end = Math.min(start + CONCURRENCY, count);
    for (let index = end - 1; index >= start; index--) waveReverse.push(index);
  }
  return {
    ordered,
    reverse_within_concurrency_waves: waveReverse,
    fully_reversed: [...ordered].reverse()
  };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

const jobs = makeJobs();
const orders = completionOrders(jobs.length);
const resultsByScenario = {};

for (const [scenario, order] of Object.entries(orders)) {
  const oldTimes = [];
  const directTimes = [];
  let oldSummaryObjects = 0;
  let incrementalSummaryObjects = 0;
  let incrementalPeakPending = 0;
  let incrementalPeakUnmerged = 0;

  for (let run = 0; run < WARMUPS + RUNS; run++) {
    const startedOld = performance.now();
    const oldResult = buildOld(jobs, order);
    const oldElapsed = performance.now() - startedOld;

    const startedDirect = performance.now();
    const incrementalResult = buildOrderedIncremental(jobs, order);
    const incrementalElapsed = performance.now() - startedDirect;

    assert.deepEqual(
      incrementalResult.summary,
      oldResult.summary,
      "ordered incremental summary must exactly match the old result for " + scenario
    );

    if (run >= WARMUPS) {
      oldTimes.push(oldElapsed);
      directTimes.push(incrementalElapsed);
    }
    oldSummaryObjects = oldResult.summaryObjectsCreated;
    incrementalSummaryObjects = incrementalResult.summaryObjectsCreated;
    incrementalPeakPending = incrementalResult.peakPending;
    incrementalPeakUnmerged = incrementalResult.peakUnmergedSummaries;
  }

  const oldMedian = median(oldTimes);
  const directMedian = median(directTimes);
  resultsByScenario[scenario] = {
    old_median_ms: Number(oldMedian.toFixed(2)),
    ordered_incremental_median_ms: Number(directMedian.toFixed(2)),
    elapsed_reduction_percent: Number(((1 - directMedian / oldMedian) * 100).toFixed(1)),
    old_retained_month_summaries: oldSummaryObjects,
    incremental_month_summary_objects_created: incrementalSummaryObjects,
    incremental_peak_pending_summaries: incrementalPeakPending,
    incremental_peak_unmerged_month_summaries: incrementalPeakUnmerged
  };
}

console.log(JSON.stringify({
  benchmark: "dashboard_ordered_direct_month_summary",
  source_rows: ACCOUNTS * MONTHS * DAYS_PER_MONTH * OBJECTS_PER_ACCOUNT,
  accounts: ACCOUNTS,
  months_per_account: MONTHS,
  monthly_jobs: jobs.length,
  rows_per_month_file: DAYS_PER_MONTH * OBJECTS_PER_ACCOUNT,
  concurrency: CONCURRENCY,
  runs_per_strategy: RUNS,
  warmup_runs: WARMUPS,
  scenarios: resultsByScenario,
  correctness: "Exact deep equality for spend per currency, impressions, clicks, results, leads, ordered date/currency Sets, per-currency daily spend Maps, and daily result Maps in chronological, wave-reversed, and fully reversed completion orders. Monthly floating-point aggregation is preserved before ordered merging.",
  scope_note: "Synthetic Node CPU/allocation-proxy benchmark of monthly Dashboard KPI/chart summaries. Excludes JSON parsing, fetch/network, browser rendering, and real production payload order. Summary object counts are allocation proxies, not measured heap bytes."
}, null, 2));
