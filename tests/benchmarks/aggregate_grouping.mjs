#!/usr/bin/env node
/**
 * Synthetic benchmark of the object-group index used by the Ads Manager.
 *
 * It compares:
 *  1. The existing composite key: account|level|object.
 *  2. A compact composite key: account|object (level is constant per call).
 *  3. Nested Maps: account -> object.
 *
 * Grouping and sorting are timed separately. All strategies must produce
 * exactly the same ordered aggregate output before timings are reported.
 * This intentionally excludes DOM rendering, Meta API, and storage I/O.
 */

import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

const RUNS = Math.max(3, Number(process.env.AGGREGATE_BENCH_RUNS || 5));
const WARMUPS = 2;
const LEVEL = "campaign";

function makeRows({ accounts, objectsPerAccount, days }) {
  const rows = [];
  for (let accountIndex = 0; accountIndex < accounts; accountIndex++) {
    const accountId = String(100000000 + accountIndex);
    for (let objectIndex = 0; objectIndex < objectsPerAccount; objectIndex++) {
      const objectId = String(6000000000000000 + objectIndex);
      for (let day = 0; day < days; day++) {
        rows.push({
          account_id: accountId,
          level: LEVEL,
          object_id: objectId,
          spend: ((accountIndex + 3) * (objectIndex + 11) * (day + 5)) % 200000 / 100
        });
      }
    }
  }
  return rows;
}

function finishGroups(groups, startedAt) {
  const groupedAt = performance.now();
  const output = [...groups.values()];
  const flattenedAt = performance.now();
  output.sort((a, b) => b.spend - a.spend);
  const sortedAt = performance.now();
  return {
    output,
    groupAndFlattenMs: groupedAt - startedAt + (flattenedAt - groupedAt),
    sortMs: sortedAt - flattenedAt
  };
}

function aggregateComposite(rows, includeLevel) {
  const startedAt = performance.now();
  const groups = new Map();
  for (const row of rows) {
    const key = includeLevel
      ? `${row.account_id}|${row.level}|${row.object_id}`
      : `${row.account_id}|${row.object_id}`;
    let item = groups.get(key);
    if (!item) {
      item = {
        account_id: row.account_id,
        object_id: row.object_id,
        spend: 0,
        rows: 0
      };
      groups.set(key, item);
    }
    item.spend += row.spend;
    item.rows++;
  }
  return finishGroups(groups, startedAt);
}

function aggregateNested(rows) {
  const startedAt = performance.now();
  const accounts = new Map();
  let groupCount = 0;
  for (const row of rows) {
    let objects = accounts.get(row.account_id);
    if (!objects) {
      objects = new Map();
      accounts.set(row.account_id, objects);
    }
    let item = objects.get(row.object_id);
    if (!item) {
      item = {
        account_id: row.account_id,
        object_id: row.object_id,
        spend: 0,
        rows: 0
      };
      objects.set(row.object_id, item);
      groupCount++;
    }
    item.spend += row.spend;
    item.rows++;
  }

  const groupedAt = performance.now();
  const output = [];
  for (const objects of accounts.values()) {
    for (const item of objects.values()) output.push(item);
  }
  const flattenedAt = performance.now();
  output.sort((a, b) => b.spend - a.spend);
  const sortedAt = performance.now();
  assert.equal(output.length, groupCount);
  return {
    output,
    groupAndFlattenMs: groupedAt - startedAt + (flattenedAt - groupedAt),
    sortMs: sortedAt - flattenedAt
  };
}

const strategies = [
  ["composite_account_level_object", rows => aggregateComposite(rows, true)],
  ["composite_account_object", rows => aggregateComposite(rows, false)],
  ["nested_account_object_maps", aggregateNested]
];

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function summarize(rows, scenario) {
  const expected = aggregateComposite(rows, true).output;
  const results = {};
  const strategyOrder = [...strategies];

  for (let run = 0; run < WARMUPS + RUNS; run++) {
    // Rotate run order to reduce systematic first/last strategy bias.
    const rotated = strategyOrder.map((_, index) =>
      strategyOrder[(index + run) % strategyOrder.length]
    );
    for (const [name, fn] of rotated) {
      const measured = fn(rows);
      assert.equal(measured.output.length, expected.length);
      assert.deepEqual(
        measured.output.map(item => [
          item.account_id,
          item.object_id,
          item.spend,
          item.rows
        ]),
        expected.map(item => [
          item.account_id,
          item.object_id,
          item.spend,
          item.rows
        ]),
        `${name} output differs from the existing composite-key strategy`
      );
      if (run >= WARMUPS) {
        (results[name] ||= { group: [], sort: [], total: [] }).group.push(
          measured.groupAndFlattenMs
        );
        results[name].sort.push(measured.sortMs);
        results[name].total.push(
          measured.groupAndFlattenMs + measured.sortMs
        );
      }
    }
  }

  return {
    scenario,
    source_rows: rows.length,
    accounts: new Set(rows.map(row => row.account_id)).size,
    aggregate_objects: expected.length,
    median_ms: Object.fromEntries(
      Object.entries(results).map(([name, values]) => [
        name,
        {
          group_and_flatten: Number(median(values.group).toFixed(3)),
          sort: Number(median(values.sort).toFixed(3)),
          total: Number(median(values.total).toFixed(3))
        }
      ])
    )
  };
}

const scenarios = [
  {
    name: "one_account_10k_objects_7_days",
    accounts: 1,
    objectsPerAccount: 10000,
    days: 7
  },
  {
    name: "134_accounts_100_objects_each_7_days",
    accounts: 134,
    objectsPerAccount: 100,
    days: 7
  }
];

const report = {
  benchmark: "dashboard_object_aggregation_index",
  runs_per_strategy: RUNS,
  warmup_runs: WARMUPS,
  scenarios: scenarios.map(scenario =>
    summarize(makeRows(scenario), scenario.name)
  ),
  scope_note:
    "Synthetic JavaScript Map-index benchmark. Compares grouping/flattening and sorting separately; output equality is required. Does not measure real dashboard DOM rendering, actual Meta data shape, API/network, storage, browser memory, or production workload."
};

console.log(JSON.stringify(report, null, 2));
