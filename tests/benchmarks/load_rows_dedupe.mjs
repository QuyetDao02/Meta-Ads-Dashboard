#!/usr/bin/env node
/**
 * Synthetic benchmark for loadRows() daily-row deduplication.
 * Compares the composite account|level|object|date key with nested Maps.
 * Exact row references and order must match, including duplicate last-wins.
 * This measures in-memory indexing only, not fetch/JSON/DOM.
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

const ACCOUNTS = 134;
const OBJECTS_PER_ACCOUNT = 50;
const DAYS = 90;
const DUPLICATE_EVERY = 997;
const RUNS = Math.max(3, Number(process.env.LOAD_ROWS_BENCH_RUNS || 5));
const WARMUPS = 2;

function normalizeAccountId(value) {
  return String(value || "").trim().replace(/^act_/, "");
}

function makeAccessors() {
  const accountCache = new WeakMap();
  const objectCache = new WeakMap();
  return {
    getAccountId(row) {
      let value = accountCache.get(row);
      if (value === undefined) {
        value = normalizeAccountId(row.account_id);
        accountCache.set(row, value);
      }
      return value;
    },
    getObjectId(row) {
      let value = objectCache.get(row);
      if (value === undefined) {
        value = row.level === "campaign"
          ? String(row.campaign_id || "").trim()
          : row.level === "adset"
            ? String(row.adset_id || "").trim()
            : String(row.ad_id || "").trim();
        objectCache.set(row, value);
      }
      return value;
    }
  };
}

function makeRows() {
  const accountIds = Array.from(
    { length: ACCOUNTS },
    (_, index) => String(100000000 + index)
  );
  const campaignIds = Array.from(
    { length: OBJECTS_PER_ACCOUNT },
    (_, index) => String(6000000000000000 + index)
  );
  const dates = Array.from({ length: DAYS }, (_, index) => {
    const date = new Date(Date.UTC(2026, 0, index + 1));
    return date.toISOString().slice(0, 10);
  });

  const rows = [];
  for (let day = 0; day < DAYS; day++) {
    for (let account = 0; account < ACCOUNTS; account++) {
      for (let object = 0; object < OBJECTS_PER_ACCOUNT; object++) {
        rows.push({
          account_id: accountIds[account],
          level: "campaign",
          campaign_id: campaignIds[object],
          date_start: dates[day],
          spend: (account + object + day) % 100
        });
      }
    }
  }

  // Later duplicate rows win, but must keep the first occurrence's position.
  for (let index = DUPLICATE_EVERY - 1; index < rows.length; index += DUPLICATE_EVERY) {
    const row = rows[index];
    rows.push({ ...row, spend: row.spend + 1 });
  }
  return rows;
}

function dedupeComposite(rows) {
  const { getAccountId, getObjectId } = makeAccessors();
  const startedAt = performance.now();
  const dedupe = new Map();

  for (const row of rows) {
    const accountId = getAccountId(row);
    const objectId = getObjectId(row);
    const dateStart = String(row.date_start || "").trim();
    if (!accountId || !objectId || !dateStart) continue;
    const key = [accountId, row.level, objectId, dateStart].join("|");
    dedupe.set(key, row);
  }

  return {
    output: [...dedupe.values()],
    elapsedMs: performance.now() - startedAt
  };
}

function dedupeNested(rows) {
  const { getAccountId, getObjectId } = makeAccessors();
  const startedAt = performance.now();
  const byAccount = new Map();
  const output = [];

  for (const row of rows) {
    const accountId = getAccountId(row);
    const objectId = getObjectId(row);
    const dateStart = String(row.date_start || "").trim();
    if (!accountId || !objectId || !dateStart) continue;

    let byObject = byAccount.get(accountId);
    if (!byObject) {
      byObject = new Map();
      byAccount.set(accountId, byObject);
    }

    let byDate = byObject.get(objectId);
    if (!byDate) {
      byDate = new Map();
      byObject.set(objectId, byDate);
    }

    const existingIndex = byDate.get(dateStart);
    if (existingIndex === undefined) {
      byDate.set(dateStart, output.length);
      output.push(row);
    } else {
      output[existingIndex] = row;
    }
  }

  return { output, elapsedMs: performance.now() - startedAt };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function assertSameRows(actual, expected, strategy) {
  assert.equal(actual.length, expected.length, strategy + ": output length differs");
  for (let index = 0; index < expected.length; index++) {
    assert.strictEqual(
      actual[index],
      expected[index],
      strategy + ": row identity/order differs at index " + index
    );
  }
}

const rows = makeRows();
const reference = dedupeComposite(rows).output;
const measurements = { composite_key: [], nested_maps: [] };

for (let run = 0; run < WARMUPS + RUNS; run++) {
  const strategies = run % 2 === 0
    ? [["composite_key", dedupeComposite], ["nested_maps", dedupeNested]]
    : [["nested_maps", dedupeNested], ["composite_key", dedupeComposite]];

  for (const [name, strategy] of strategies) {
    const result = strategy(rows);
    assertSameRows(result.output, reference, name);
    if (run >= WARMUPS) measurements[name].push(result.elapsedMs);
  }
}

const compositeMedian = median(measurements.composite_key);
const nestedMedian = median(measurements.nested_maps);
console.log(JSON.stringify({
  benchmark: "load_rows_daily_deduplication",
  source_rows: rows.length,
  unique_rows: reference.length,
  accounts: ACCOUNTS,
  campaigns_per_account: OBJECTS_PER_ACCOUNT,
  days: DAYS,
  duplicate_every: DUPLICATE_EVERY,
  runs_per_strategy: RUNS,
  warmup_runs: WARMUPS,
  median_ms: {
    composite_key: Number(compositeMedian.toFixed(2)),
    nested_maps: Number(nestedMedian.toFixed(2))
  },
  nested_map_speedup_percent: Number(((1 - nestedMedian / compositeMedian) * 100).toFixed(1)),
  scope_note: "Synthetic in-memory JavaScript benchmark. Exact row-reference and ordering equality is asserted. Excludes JSON parsing, fetch/network, browser rendering, and production data distribution."
}, null, 2));
