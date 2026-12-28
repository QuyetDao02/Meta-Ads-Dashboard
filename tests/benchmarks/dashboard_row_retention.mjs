#!/usr/bin/env node
/**
 * Measures retained heap after a full Dashboard range load.
 *
 * The reference keeps every selected daily row in state.rows after the
 * monthly cache evicts older payload files. The candidate keeps only small
 * per-file KPI/chart summaries and the same bounded monthly cache.
 *
 * Node must run with --expose-gc. This script starts isolated child processes
 * for each scenario so the V8 heap from the first measurement cannot distort
 * the second measurement.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ACCOUNTS = 134;
const CAMPAIGNS_PER_ACCOUNT = 20;
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const DAYS = MONTH_DAYS.reduce((sum, value) => sum + value, 0);
const MONTHS = MONTH_DAYS.length;
const DAY_OFFSETS = MONTH_DAYS.map((_, index) =>
  MONTH_DAYS.slice(0, index).reduce((sum, value) => sum + value, 0)
);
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

  for (let dayInMonth = 0; dayInMonth < MONTH_DAYS[monthIndex]; dayInMonth++) {
    const dayIndex = DAY_OFFSETS[monthIndex] + dayInMonth;
    const dateStart = new Date(Date.UTC(2026, monthIndex, dayInMonth + 1))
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
  const summary = makeEmptySummary();
  let sourceRows = 0;

  for (let account = 0; account < ACCOUNTS; account++) {
    for (let month = 0; month < MONTHS; month++) {
      const rows = makeMonthRows(account, month);
      sourceRows += rows.length;

      // Apply each completed account/month summary in deterministic task order.
      // This models the production ordered merge: only the final summary and
      // the bounded monthly payload cache remain after a job is processed.
      const jobSummary = summarizeRows(rows);
      mergeSummary(summary, jobSummary);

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
    summary,
    sourceRows
  };
}

function collectGarbage() {
  for (let i = 0; i < 3; i++) global.gc();
}

function runChild(mode) {
  collectGarbage();
  const baseline = process.memoryUsage().heapUsed;

  if (mode === "reference") {
    const retained = runReferenceRetention();
    collectGarbage();
    const retainedHeapBytes = process.memoryUsage().heapUsed - baseline;
    const snapshot = summarySnapshot(summarizeRows(retained.stateRows));
    return {
      mode,
      retainedHeapBytes,
      sourceRows: retained.sourceRows,
      retainedStateRows: retained.stateRows.length,
      cacheFiles: retained.cache.size,
      cacheRows: retained.cacheRowCount,
      snapshot
    };
  }

  const retained = runSummaryRetention();
  collectGarbage();
  const retainedHeapBytes = process.memoryUsage().heapUsed - baseline;
  return {
    mode: "summary",
    retainedHeapBytes,
    sourceRows: retained.sourceRows,
    retainedStateRows: 0,
    cacheFiles: retained.cache.size,
    cacheRows: retained.cacheRowCount,
    snapshot: summarySnapshot(retained.summary)
  };
}

function runIsolatedChild(mode) {
  const child = spawnSync(
    process.execPath,
    ["--expose-gc", fileURLToPath(import.meta.url), "--measure=" + mode],
    {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024
    }
  );
  if (child.error) throw child.error;
  if (child.status !== 0) {
    throw new Error(
      "Retention benchmark child failed (" + mode + "):\n" +
      (child.stderr || child.stdout || "no child output")
    );
  }
  return JSON.parse(child.stdout);
}

const measureArg = process.argv.find(arg => arg.startsWith("--measure="));
if (measureArg) {
  if (typeof global.gc !== "function") {
    throw new Error("Run this benchmark with --expose-gc");
  }
  const mode = measureArg.slice("--measure=".length);
  if (mode !== "reference" && mode !== "summary") {
    throw new Error("Unknown benchmark mode: " + mode);
  }
  console.log(JSON.stringify(runChild(mode)));
} else {
  const reference = runIsolatedChild("reference");
  const summarized = runIsolatedChild("summary");

  assert.deepEqual(
    summarized.snapshot,
    reference.snapshot,
    "summary-only path must match source-row KPI and daily chart results"
  );
  assert.equal(summarized.sourceRows, reference.sourceRows);
  assert.equal(summarized.cacheRows, reference.cacheRows);
  assert.equal(summarized.cacheFiles, reference.cacheFiles);
  assert.equal(reference.sourceRows, ACCOUNTS * CAMPAIGNS_PER_ACCOUNT * DAYS);
  assert.equal(reference.retainedStateRows, reference.sourceRows);
  assert.equal(summarized.retainedStateRows, 0);
  assert.ok(reference.retainedHeapBytes > 0);
  assert.ok(summarized.retainedHeapBytes > 0);

  const reduction = (
    1 - summarized.retainedHeapBytes / reference.retainedHeapBytes
  ) * 100;

  console.log(JSON.stringify({
    benchmark: "dashboard_daily_row_retention",
    source_rows: reference.sourceRows,
    accounts: ACCOUNTS,
    campaigns_per_account: CAMPAIGNS_PER_ACCOUNT,
    days: DAYS,
    monthly_files: ACCOUNTS * MONTHS,
    cached_files_after_load: summarized.cacheFiles,
    cached_rows_after_load: summarized.cacheRows,
    retained_state_rows: {
      reference: reference.retainedStateRows,
      summarized: summarized.retainedStateRows
    },
    retained_heap_bytes_after_gc: {
      reference_state_rows: reference.retainedHeapBytes,
      summarized_metrics_only: summarized.retainedHeapBytes
    },
    retained_heap_reduction_percent: Number(reduction.toFixed(1)),
    equality: "Exact KPI totals, currencies, dates, daily spend series, and daily result series.",
    scope_note: "Synthetic Node heap-retention comparison in isolated --expose-gc processes. Both paths use the same 96-file/100,000-row LRU cache. Excludes browser DOM/Chart.js objects, network buffers, and live production data."
  }, null, 2));
}
