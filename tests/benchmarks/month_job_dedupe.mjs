#!/usr/bin/env node
/**
 * Benchmark the adaptive account/month deduplication index used in loadRows().
 *
 * The short-prefix detector selects date -> object maps for date-major files
 * and object -> date maps for object-major files. Ambiguous input falls back
 * to object -> date, the previous production orientation.
 *
 * Exact source-row identity, first-seen output order, and last-row-wins
 * duplicate behavior are asserted for 1, 7, and 30 days, using date-major and
 * object-major orderings. Timing includes the prefix detector.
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

function prefersDateFirst(rows) {
  const objectKeys = new Set();
  const dateKeys = new Set();
  let inspected = 0;
  for (const row of rows) {
    if (!row?.id || !row.date) continue;
    objectKeys.add(row.id);
    dateKeys.add(row.date);
    inspected++;
    if (inspected >= 32) break;
  }
  return dateKeys.size < objectKeys.size;
}

function makeMixedRows() {
  const rows = [];
  const append = (objectIndex, day) => {
    const date = "2026-05-" + String(day + 1).padStart(2, "0");
    const id = "campaign-" + String(objectIndex).padStart(5, "0");
    rows.push({ id, date, spend: (objectIndex * 13 + day * 7) % 100_000 });
    if ((objectIndex * 31 + day * 17) % 997 === 0) {
      rows.push({ id, date, spend: 100_000 + objectIndex * 13 + day * 7 });
    }
  };

  // Reproduce the 365-day browser fixture: the first campaign has multiple
  // dates, then nearly every remaining campaign appears on only one date.
  append(0, 0);
  append(0, 1);
  for (let object = 1; object < OBJECTS; object++) append(object, 0);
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

function dedupeAdaptive(rows) {
  const dateFirst = prefersDateFirst(rows);
  const index = new Map();
  const output = [];
  for (const row of rows) {
    const outerKey = dateFirst ? row.date : row.id;
    const innerKey = dateFirst ? row.id : row.date;
    let inner = index.get(outerKey);
    if (!inner) {
      inner = new Map();
      index.set(outerKey, inner);
    }
    const existingIndex = inner.get(innerKey);
    if (existingIndex === undefined) {
      inner.set(innerKey, output.length);
      output.push(row);
    } else {
      output[existingIndex] = row;
    }
  }
  return {
    index,
    output,
    innerMapCount: index.size,
    selectedOrientation: dateFirst ? "date_index" : "object_index"
  };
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
  { name: "one_day_date_major", days: 1, order: "date_major" },
  { name: "seven_days_date_major", days: 7, order: "date_major" },
  { name: "thirty_days_date_major", days: 30, order: "date_major" },
  { name: "thirty_days_object_major", days: 30, order: "object_major" },
  { name: "mixed_first_object_multiple_days", days: 2, order: "mixed_first_object" }
];

const report = [];
for (const scenario of scenarios) {
  const rows = scenario.order === "mixed_first_object"
    ? makeMixedRows()
    : makeRows(scenario.days, scenario.order);
  const reference = dedupeByObject(rows);
  const samples = { object_index: [], adaptive_index: [] };
  let adaptiveInnerMaps = 0;
  let selectedOrientation = "object_index";

  for (let run = 0; run < WARMUPS + RUNS; run++) {
    const strategies = run % 2 === 0
      ? [["object_index", dedupeByObject], ["adaptive_index", dedupeAdaptive]]
      : [["adaptive_index", dedupeAdaptive], ["object_index", dedupeByObject]];

    for (const [name, strategy] of strategies) {
      const startedAt = performance.now();
      const actual = strategy(rows);
      const elapsedMs = performance.now() - startedAt;
      assertSameRows(actual.output, reference.output, name);
      if (name === "adaptive_index") {
        adaptiveInnerMaps = actual.innerMapCount;
        selectedOrientation = actual.selectedOrientation;
        if (scenario.name === "mixed_first_object_multiple_days") {
          assert.equal(selectedOrientation, "date_index",
            "the mixed fixture should choose the orientation with fewer date groups");
          assert.equal(adaptiveInnerMaps, 2,
            "two distinct dates should need only two inner Maps");
        }
      }
      if (run >= WARMUPS) samples[name].push(elapsedMs);
      actual.index.clear();
    }
  }

  const objectMedian = median(samples.object_index);
  const adaptiveMedian = median(samples.adaptive_index);
  report.push({
    scenario: scenario.name,
    ordering: scenario.order,
    days: scenario.days,
    source_rows: rows.length,
    unique_rows: reference.output.length,
    selected_orientation: selectedOrientation,
    inner_map_containers: {
      object_index: OBJECTS,
      adaptive_index: adaptiveInnerMaps
    },
    median_ms: {
      object_index: Number(objectMedian.toFixed(2)),
      adaptive_index: Number(adaptiveMedian.toFixed(2))
    },
    adaptive_time_change_percent: Number(
      ((adaptiveMedian / objectMedian - 1) * 100).toFixed(1)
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
  scope_note: "Synthetic CPU-only comparison of temporary per-file deduplication indexes. Container counts represent Map objects, not measured heap bytes. The detector scans at most 32 valid rows and chooses the dimension with fewer distinct keys. Excludes JSON parsing, network, summary aggregation, browser rendering, and live production data."
}, null, 2));
