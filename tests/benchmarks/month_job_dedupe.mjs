#!/usr/bin/env node
/**
 * Benchmark the account/month deduplication index used in loadRows().
 *
 * The current production task has one account and one insight level, so
 * (object_id, date_start) can be indexed either object -> date -> row index
 * or date -> object -> row index. The latter creates one inner Map per date
 * rather than one inner Map per object.
 *
 * Exact source-row identity, first-seen output order, and last-row-wins
 * duplicate behavior are asserted for 1, 7, and 30 daily dates. A second
 * 30-day ordering models object-major API payloads as well.
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

const OBJECTS = 10_001;
const RUNS = Math.max(3, Number(process.env.MONTH_DEDUPE_BENCH_RUNS || 7));
const WARMUPS = 2;

function makeRows(days, order) {
  const rows = [];
  const append = (objectIndex, day) => {
    const date = "2026-05-" + String(day + 1).padStart(2, "0");
    const id = "campaign-" + String(objectIndex).padStart(5, "0");
    rows.push({ id, date, spend: (objectIndex * 13 + day * 7) % 100_000 });
    if ((objectIndex * 31 + day * 17) % 997 === 0) {
      // Duplicate rows replace their value but retain the original slot.
      rows.push({
        id,
        date,
        spend: 100_000 + objectIndex * 13 + day * 7
      });
    }
  };

  if (order === "object_major") {
    for (let object = 0; object < OBJECTS; object++) {
      for (let day = 0; day < days; day++) append(object, day);
    }
  } else {
    for (let day = 0; day < days; day++) {
      for (let object = 0; object < OBJECTS; object++) append(object, day);
    }
  }
  return rows;
}

function dedupeByObject(rows) {
  const index = new Map();
  const output = [];
  for (const row of rows) {
    let dates = index.get(row.id);
    if (!dates) {
      dates = new Map();
      index.set(row.id, dates);
    }
    const existingIndex = dates.get(row.date);
    if (existingIndex === undefined) {
      dates.set(row.date, output.length);
      output.push(row);
    } else {
      output[existingIndex] = row;
    }
  }
  return { index, output, innerMapCount: index.size };
}

function dedupeByDate(rows) {
  const index = new Map();
  const output = [];
  for (const row of rows) {
    let objects = index.get(row.date);
    if (!objects) {
      objects = new Map();
      index.set(row.date, objects);
    }
    const existingIndex = objects.get(row.id);
    if (existingIndex === undefined) {
      objects.set(row.id, output.length);
      output.push(row);
    } else {
      output[existingIndex] = row;
    }
  }
  return { index, output, innerMapCount: index.size };
}

function assertSameRows(actual, expected, label) {
  assert.equal(actual.length, expected.length, label + ": row count differs");
  for (let index = 0; index < expected.length; index++) {
    assert.strictEqual(
      actual[index],
      expected[index],
      label + ": row identity/order differs at " + index
    );
  }
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
}

const scenarios = [
  { name: "one_day_per_month", days: 1, order: "date_major" },
  { name: "seven_days_per_month", days: 7, order: "date_major" },
  { name: "thirty_days_per_month", days: 30, order: "date_major" },
  { name: "thirty_days_object_major", days: 30, order: "object_major" }
];

const report = [];
for (const scenario of scenarios) {
  const rows = makeRows(scenario.days, scenario.order);
  const reference = dedupeByObject(rows);
  const samples = { object_index: [], date_index: [] };
  let dateInnerMaps = 0;

  for (let run = 0; run < WARMUPS + RUNS; run++) {
    const strategies = run % 2 === 0
      ? [["object_index", dedupeByObject], ["date_index", dedupeByDate]]
      : [["date_index", dedupeByDate], ["object_index", dedupeByObject]];

    for (const [name, strategy] of strategies) {
      const startedAt = performance.now();
      const actual = strategy(rows);
      const elapsedMs = performance.now() - startedAt;
      assertSameRows(actual.output, reference.output, name);
      if (name === "date_index") dateInnerMaps = actual.innerMapCount;
      if (run >= WARMUPS) samples[name].push(elapsedMs);
      actual.index.clear();
    }
  }

  const objectMedian = median(samples.object_index);
  const dateMedian = median(samples.date_index);
  report.push({
    scenario: scenario.name,
    ordering: scenario.order,
    days: scenario.days,
    source_rows: rows.length,
    unique_rows: reference.output.length,
    inner_map_containers: {
      object_index: OBJECTS,
      date_index: dateInnerMaps
    },
    median_ms: {
      object_index: Number(objectMedian.toFixed(2)),
      date_index: Number(dateMedian.toFixed(2))
    },
    date_index_time_change_percent: Number(
      ((dateMedian / objectMedian - 1) * 100).toFixed(1)
    ),
    exact_row_identity_order_and_last_wins: true
  });
}

console.log(JSON.stringify({
  benchmark: "monthly_load_deduplication_index",
  objects: OBJECTS,
  runs_per_strategy: RUNS,
  warmup_runs: WARMUPS,
  scenarios: report,
  scope_note: "Synthetic CPU-only comparison of temporary per-file deduplication indexes. Container counts represent Map objects, not measured heap bytes. Excludes JSON parsing, network, summary aggregation, browser rendering, and live production data."
}, null, 2));
