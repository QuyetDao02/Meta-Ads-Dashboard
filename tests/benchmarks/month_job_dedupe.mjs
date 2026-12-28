#!/usr/bin/env node
/**
 * Benchmark the large-month dense day-slot deduplication path used by loadRows().
 *
 * The baseline is the current adaptive nested-Map index. The candidate uses a
 * small per-object array keyed by day-of-month only for a complete calendar
 * month with at least 50,000 selected rows for the requested insight level.
 * Partial-month and sparse selections retain the adaptive Map path. Rows
 * outside the current month use a Map fallback.
 *
 * The fixture includes all days in a monthly source file, while the selected
 * range may cover only part of that file, matching the production filter order.
 * Exact source-row identity, first-seen order, and duplicate last-row-wins are
 * asserted for every scenario.
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

const OBJECTS = 10_001;
const DENSE_MIN_SELECTED_ROWS = 50_000;
const RUNS = Math.max(3, Number(process.env.MONTH_DEDUPE_BENCH_RUNS || 7));
const WARMUPS = 2;

function makeRows(fileDays, order, options = {}) {
  const objectCount = options.objects || OBJECTS;
  const month = options.month || "2026-05";
  const rows = [];
  const dayCounts = new Uint32Array(32);
  const append = (objectIndex, day) => {
    const date = `${month}-${String(day).padStart(2, "0")}`;
    const id = "campaign-" + String(objectIndex).padStart(5, "0");
    rows.push({ id, date, spend: (objectIndex * 13 + day * 7) % 100_000 });
    dayCounts[day]++;
    if ((objectIndex * 31 + day * 17) % 997 === 0) {
      rows.push({
        id,
        date,
        spend: 100_000 + objectIndex * 13 + day * 7
      });
      dayCounts[day]++;
    }
  };

  if (order === "object_major") {
    for (let object = 0; object < objectCount; object++) {
      for (let day = 1; day <= fileDays; day++) append(object, day);
    }
  } else {
    for (let day = 1; day <= fileDays; day++) {
      for (let object = 0; object < objectCount; object++) append(object, day);
    }
  }

  return { rows, dayCounts, month };
}

function makeMixedRows() {
  const rows = [];
  const dayCounts = new Uint32Array(32);
  const append = (objectIndex, day) => {
    const date = "2026-05-" + String(day).padStart(2, "0");
    const id = "campaign-" + String(objectIndex).padStart(5, "0");
    rows.push({ id, date, spend: (objectIndex * 13 + day * 7) % 100_000 });
    dayCounts[day]++;
    if ((objectIndex * 31 + day * 17) % 997 === 0) {
      rows.push({ id, date, spend: 100_000 + objectIndex * 13 + day * 7 });
      dayCounts[day]++;
    }
  };

  append(0, 1);
  append(0, 2);
  for (let object = 1; object < OBJECTS; object++) append(object, 1);
  return { rows, dayCounts, month: "2026-05" };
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

function selectedRowsInRange(dayCounts, firstDay, lastDay) {
  let total = 0;
  for (let day = firstDay; day <= lastDay; day++) total += dayCounts[day];
  return total;
}

function dedupeAdaptive(rows, start, end, knownDateFirst = undefined) {
  const dateFirst = knownDateFirst === undefined
    ? prefersDateFirst(rows)
    : knownDateFirst;
  const index = new Map();
  const output = [];
  for (const row of rows) {
    if (row.date < start || row.date > end) continue;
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
    containers: index.size,
    selected_orientation: dateFirst ? "date_index" : "object_index",
    mode: "adaptive_map"
  };
}

function dedupeDenseCandidate(rows, options) {
  const {
    month,
    start,
    end,
    firstDay,
    lastDay,
    dayCounts,
    fullMonth
  } = options;
  const selectedRows = fullMonth
    ? selectedRowsInRange(dayCounts, firstDay, lastDay)
    : 0;
  if (!fullMonth || selectedRows < DENSE_MIN_SELECTED_ROWS) {
    return {
      ...dedupeAdaptive(rows, start, end),
      dense_array_count: 0,
      fallback_map_count: 0,
      selected_rows: selectedRows
    };
  }

  // Keep date-first files on their existing optimized path. Dense day arrays
  // are only considered when the existing detector chooses object-first.
  const dateFirst = prefersDateFirst(rows);
  if (dateFirst) {
    return {
      ...dedupeAdaptive(rows, start, end, dateFirst),
      dense_array_count: 0,
      fallback_map_count: 0,
      selected_rows: selectedRows
    };
  }

  const monthPrefix = `${month}-`;
  const denseIndex = new Map();
  const fallbackIndex = new Map();
  const output = [];
  for (const row of rows) {
    const dateStart = row.date;
    if (dateStart < start || dateStart > end) continue;

    const dayTens = dateStart.charCodeAt(8) - 48;
    const dayOnes = dateStart.charCodeAt(9) - 48;
    const dayOfMonth = dayTens * 10 + dayOnes;
    const isDenseDate =
      dateStart.length === 10 &&
      dateStart.startsWith(monthPrefix) &&
      dayTens >= 0 && dayTens <= 9 &&
      dayOnes >= 0 && dayOnes <= 9 &&
      dayOfMonth >= 1 && dayOfMonth <= 31;

    if (isDenseDate) {
      let dayIndexes = denseIndex.get(row.id);
      if (!dayIndexes) {
        dayIndexes = new Array(32);
        denseIndex.set(row.id, dayIndexes);
      }
      const existingIndex = dayIndexes[dayOfMonth];
      if (existingIndex === undefined) {
        dayIndexes[dayOfMonth] = output.length;
        output.push(row);
      } else {
        output[existingIndex] = row;
      }
    } else {
      let dates = fallbackIndex.get(row.id);
      if (!dates) {
        dates = new Map();
        fallbackIndex.set(row.id, dates);
      }
      const existingIndex = dates.get(dateStart);
      if (existingIndex === undefined) {
        dates.set(dateStart, output.length);
        output.push(row);
      } else {
        output[existingIndex] = row;
      }
    }
  }

  return {
    index: denseIndex,
    fallbackIndex,
    output,
    dense_array_count: denseIndex.size,
    fallback_map_count: fallbackIndex.size,
    selected_rows: selectedRows,
    mode: "dense_day_array"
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
  { name: "one_day_date_major", month: "2026-05", file_days: 31, order: "date_major", first_day: 1, last_day: 1 },
  { name: "seven_days_date_major", month: "2026-05", file_days: 31, order: "date_major", first_day: 1, last_day: 7 },
  { name: "fourteen_days_date_major", month: "2026-05", file_days: 31, order: "date_major", first_day: 1, last_day: 14 },
  { name: "fourteen_days_object_major", month: "2026-05", file_days: 31, order: "object_major", first_day: 1, last_day: 14 },
  { name: "thirty_one_days_date_major", month: "2026-05", file_days: 31, order: "date_major", first_day: 1, last_day: 31 },
  { name: "thirty_one_days_object_major", month: "2026-05", file_days: 31, order: "object_major", first_day: 1, last_day: 31 },
  { name: "thirty_one_days_object_major_cross_month", month: "2026-05", file_days: 31, order: "object_major", first_day: 1, last_day: 31 },
  { name: "february_28_days", month: "2026-02", file_days: 28, order: "date_major", first_day: 1, last_day: 28 },
  { name: "sparse_50_objects_full_month", month: "2026-05", file_days: 31, order: "date_major", first_day: 1, last_day: 31, objects: 50 },
  { name: "mixed_first_object_multiple_days", month: "2026-05", file_days: 2, order: "mixed_first_object", first_day: 1, last_day: 2 }
];

const report = [];
for (const scenario of scenarios) {
  const fixture = scenario.order === "mixed_first_object"
    ? makeMixedRows()
    : makeRows(scenario.file_days, scenario.order, {
        objects: scenario.objects,
        month: scenario.month
      });
  const { rows, dayCounts, month } = fixture;
  const start = `${month}-${String(scenario.first_day).padStart(2, "0")}`;
  const end = `${month}-${String(scenario.last_day).padStart(2, "0")}`;
  const options = {
    month,
    start,
    end,
    firstDay: scenario.first_day,
    lastDay: scenario.last_day,
    dayCounts,
    fullMonth: scenario.first_day === 1 && scenario.last_day === scenario.file_days
  };

  if (scenario.name === "thirty_one_days_object_major_cross_month") {
    const outOfMonth = { id: "campaign-00000", date: "2026-06-01", spend: 9 };
    rows.push(outOfMonth, { ...outOfMonth, spend: 10 });
    options.end = "2026-06-01";
  }

  const reference = dedupeAdaptive(rows, start, options.end);
  const samples = { adaptive_map: [], dense_candidate: [] };
  let candidateMode = "";
  let denseArrayCount = 0;
  let fallbackMapCount = 0;
  let selectedRows = 0;

  for (let run = 0; run < WARMUPS + RUNS; run++) {
    const strategies = run % 2 === 0
      ? [
          ["adaptive_map", dedupeAdaptive],
          ["dense_candidate", dedupeDenseCandidate]
        ]
      : [
          ["dense_candidate", dedupeDenseCandidate],
          ["adaptive_map", dedupeAdaptive]
        ];

    for (const [name, strategy] of strategies) {
      const startedAt = performance.now();
      const actual = name === "adaptive_map"
        ? strategy(rows, start, options.end)
        : strategy(rows, options);
      const elapsedMs = performance.now() - startedAt;
      assertSameRows(actual.output, reference.output, name);
      if (name === "dense_candidate") {
        candidateMode = actual.mode;
        denseArrayCount = actual.dense_array_count;
        fallbackMapCount = actual.fallback_map_count;
        selectedRows = actual.selected_rows;
        if (scenario.name === "thirty_one_days_object_major_cross_month") {
          assert.equal(fallbackMapCount, 1,
            "cross-month rows should be isolated in one fallback Map");
        }
        if (
          scenario.name === "sparse_50_objects_full_month" ||
          scenario.name === "thirty_one_days_date_major" ||
          scenario.name === "february_28_days"
        ) {
          assert.equal(candidateMode, "adaptive_map",
            "sparse files and date-first full months must retain the adaptive Map path");
        }
      }
      if (run >= WARMUPS) samples[name].push(elapsedMs);
      actual.index.clear();
      actual.fallbackIndex?.clear();
    }
  }

  const adaptiveMedian = median(samples.adaptive_map);
  const candidateMedian = median(samples.dense_candidate);
  report.push({
    scenario: scenario.name,
    ordering: scenario.order,
    selected_days: scenario.last_day - scenario.first_day + 1,
    full_month_selection: options.fullMonth,
    selected_level_rows: selectedRows,
    source_rows: rows.length,
    unique_selected_rows: reference.output.length,
    candidate_mode: candidateMode,
    dense_day_arrays: denseArrayCount,
    fallback_maps: fallbackMapCount,
    median_ms: {
      adaptive_map: Number(adaptiveMedian.toFixed(2)),
      candidate: Number(candidateMedian.toFixed(2))
    },
    candidate_time_change_percent: Number(
      ((candidateMedian / adaptiveMedian - 1) * 100).toFixed(1)
    ),
    exact_row_identity_order_and_last_wins: true
  });
}

console.log(JSON.stringify({
  benchmark: "monthly_load_dense_day_deduplication",
  objects: OBJECTS,
  runs_per_strategy: RUNS,
  warmup_runs: WARMUPS,
  dense_threshold: {
    selected_rows: DENSE_MIN_SELECTED_ROWS,
    condition: "complete calendar month"
  },
  scenarios: report,
  scope_note: "Synthetic JavaScript CPU comparison of per-file dedupe indexes. The benchmark precomputes level/day counts as loadAccountMonth does, then measures the row-filter/dedupe phase. It excludes JSON.parse, compaction, network, summary aggregation, DOM rendering, and live production data. Timing is diagnostic; exact source-row identity/order and last-row-wins are asserted."
}, null, 2));
