#!/usr/bin/env node
/**
 * Synthetic benchmark for the dashboard's KPI + chart aggregation.
 * The reference path scans all rows once for KPIs and again for chart series.
 * The candidate computes both summaries in one pass. Exact output equality
 * is required before timings are recorded.
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

const ACCOUNTS = 134;
const OBJECTS_PER_ACCOUNT = 50;
const DAYS = 90;
const RUNS = Math.max(3, Number(process.env.DASHBOARD_METRICS_BENCH_RUNS || 5));
const WARMUPS = 2;
const CURRENCIES = ["VND", "USD", "EUR"];

function makeRows() {
  const rows = [];
  for (let day = 0; day < DAYS; day++) {
    const date = new Date(Date.UTC(2026, 0, day + 1))
      .toISOString()
      .slice(0, 10);
    for (let account = 0; account < ACCOUNTS; account++) {
      for (let object = 0; object < OBJECTS_PER_ACCOUNT; object++) {
        rows.push({
          account_id: String(100000 + account),
          level: "campaign",
          campaign_id: String(6000000000000000 + object),
          date_start: date,
          account_currency: CURRENCIES[account % CURRENCIES.length],
          spend: ((account + 3) * (object + 7) * (day + 11)) % 500000 / 100,
          impressions: (account + object + day + 1) * 17,
          clicks: (account * 2 + object + day + 1) % 100,
          action_totals: {
            messaging_conversation_started_7d: (account + object + day) % 6,
            lead: (account + object + day) % 4
          }
        });
      }
    }
  }
  return rows;
}

// Match the dashboard's per-source-row metric cache: the first pass computes
// the action totals, while the legacy chart pass reuses the cached value.
function createMetricGetter() {
  const cache = new WeakMap();
  return row => {
    let values = cache.get(row);
    if (!values) {
      values = {
        results: Number(row.action_totals?.messaging_conversation_started_7d) || 0,
        lead_results: Number(row.action_totals?.lead) || 0
      };
      cache.set(row, values);
    }
    return values;
  };
}

function collectKpis(rows, metricValues) {
  const spend = {};
  let impressions = 0;
  let clicks = 0;
  let results = 0;
  let leads = 0;
  for (const row of rows) {
    const currency = row.account_currency || "UNKNOWN";
    spend[currency] = (spend[currency] || 0) + (Number(row.spend) || 0);
    impressions += Number(row.impressions) || 0;
    clicks += Number(row.clicks) || 0;
    const values = metricValues(row);
    results += values.results;
    leads += values.lead_results;
  }
  return { spend, impressions, clicks, results, leads };
}

function collectCharts(rows, metricValues) {
  const dateSet = new Set();
  const currencySet = new Set();
  const spendByCurrencyDate = new Map();
  const resultsByDate = new Map();
  for (const row of rows) {
    const currency = row.account_currency || "UNKNOWN";
    const date = row.date_start;
    dateSet.add(date);
    currencySet.add(currency);
    resultsByDate.set(
      date,
      (resultsByDate.get(date) || 0) + metricValues(row).results
    );
    if (!date) continue;
    let daily = spendByCurrencyDate.get(currency);
    if (!daily) {
      daily = new Map();
      spendByCurrencyDate.set(currency, daily);
    }
    daily.set(date, (daily.get(date) || 0) + (Number(row.spend) || 0));
  }
  return { dateSet, currencySet, spendByCurrencyDate, resultsByDate };
}

function collectCombined(rows, metricValues) {
  const spend = {};
  let impressions = 0;
  let clicks = 0;
  let results = 0;
  let leads = 0;
  const dateSet = new Set();
  const currencySet = new Set();
  const spendByCurrencyDate = new Map();
  const resultsByDate = new Map();

  for (const row of rows) {
    const currency = row.account_currency || "UNKNOWN";
    const date = row.date_start;
    const spendValue = Number(row.spend) || 0;
    const values = metricValues(row);

    spend[currency] = (spend[currency] || 0) + spendValue;
    impressions += Number(row.impressions) || 0;
    clicks += Number(row.clicks) || 0;
    results += values.results;
    leads += values.lead_results;

    dateSet.add(date);
    currencySet.add(currency);
    resultsByDate.set(date, (resultsByDate.get(date) || 0) + values.results);
    if (!date) continue;

    let daily = spendByCurrencyDate.get(currency);
    if (!daily) {
      daily = new Map();
      spendByCurrencyDate.set(currency, daily);
    }
    daily.set(date, (daily.get(date) || 0) + spendValue);
  }
  return {
    kpis: { spend, impressions, clicks, results, leads },
    chart: { dateSet, currencySet, spendByCurrencyDate, resultsByDate }
  };
}

function chartComparable(chart) {
  return {
    dates: [...chart.dateSet],
    currencies: [...chart.currencySet],
    spendByCurrencyDate: Object.fromEntries(
      [...chart.spendByCurrencyDate].map(([currency, values]) => [
        currency,
        Object.fromEntries(values)
      ])
    ),
    resultsByDate: Object.fromEntries(chart.resultsByDate)
  };
}

function assertEquivalent(oldKpis, oldChart, combined) {
  assert.deepEqual(combined.kpis, oldKpis);
  assert.deepEqual(
    chartComparable(combined.chart),
    chartComparable(oldChart)
  );
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

const rows = makeRows();
const oldTimes = [];
const combinedTimes = [];

for (let run = 0; run < WARMUPS + RUNS; run++) {
  const oldMetricValues = createMetricGetter();
  let started = performance.now();
  const oldKpis = collectKpis(rows, oldMetricValues);
  const oldChart = collectCharts(rows, oldMetricValues);
  const oldElapsed = performance.now() - started;

  const combinedMetricValues = createMetricGetter();
  started = performance.now();
  const combined = collectCombined(rows, combinedMetricValues);
  const combinedElapsed = performance.now() - started;

  assertEquivalent(oldKpis, oldChart, combined);
  if (run >= WARMUPS) {
    oldTimes.push(oldElapsed);
    combinedTimes.push(combinedElapsed);
  }
}

const oldMedian = median(oldTimes);
const combinedMedian = median(combinedTimes);
console.log(JSON.stringify({
  benchmark: "dashboard_kpi_chart_single_pass",
  source_rows: rows.length,
  accounts: ACCOUNTS,
  objects_per_account: OBJECTS_PER_ACCOUNT,
  days: DAYS,
  runs_per_strategy: RUNS,
  warmup_runs: WARMUPS,
  median_ms: {
    separate_kpi_and_chart_passes: Number(oldMedian.toFixed(2)),
    combined_single_pass: Number(combinedMedian.toFixed(2))
  },
  elapsed_time_reduction_percent: Number(
    ((1 - combinedMedian / oldMedian) * 100).toFixed(1)
  ),
  scope_note: "Synthetic in-memory aggregation benchmark. KPI totals, currency totals, date labels, daily spend series, and daily result series are checked for exact equality. Excludes DOM, Chart.js rendering, API and network."
}, null, 2));
