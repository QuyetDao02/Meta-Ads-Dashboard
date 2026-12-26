#!/usr/bin/env node
/**
 * Compare the former filter()+slice() path with a bounded page-window scan.
 * The candidate counts all matches but retains only the current 50-row page.
 */
import assert from "node:assert/strict";
const PAGE_SIZE = 50;
const ROWS = 10_001;
const sourceRows = Array.from({ length: ROWS }, (_, index) => ({
  id: index,
  search: index === 0 ? "campaign alpha account" : "campaign extra " + String(index).padStart(5, "0")
}));
function legacyPage(rows, query, requestedPage) {
  const filteredRows = query ? rows.filter(row => row.search.includes(query)) : rows;
  const pages = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE));
  const page = Math.min(Math.max(1, requestedPage), pages);
  const start = (page - 1) * PAGE_SIZE;
  return { rowCount: filteredRows.length, pages, page, visible: filteredRows.slice(start, start + PAGE_SIZE), retainedMatchRows: query ? filteredRows.length : 0 };
}
function boundedPage(rows, query, requestedPage) {
  const requested = Math.max(1, requestedPage);
  const requestedStart = (requested - 1) * PAGE_SIZE;
  let rowCount = 0;
  let visible = [];
  for (const row of rows) {
    if (query && !row.search.includes(query)) continue;
    if (rowCount >= requestedStart && visible.length < PAGE_SIZE) visible.push(row);
    rowCount++;
  }
  const pages = Math.max(1, Math.ceil(rowCount / PAGE_SIZE));
  const page = Math.min(requested, pages);
  if (page !== requested) {
    visible = [];
    const clampedStart = (page - 1) * PAGE_SIZE;
    let matched = 0;
    for (const row of rows) {
      if (query && !row.search.includes(query)) continue;
      if (matched >= clampedStart && visible.length < PAGE_SIZE) visible.push(row);
      matched++;
    }
  }
  return { rowCount, pages, page, visible, retainedMatchRows: 0 };
}
const scenarios = [
  { query: "campaign extra", page: 1, expected: 10_000 },
  { query: "campaign extra", page: 2, expected: 10_000 },
  { query: "campaign extra", page: 200, expected: 10_000 },
  { query: "campaign extra", page: 999, expected: 10_000 },
  { query: "campaign alpha", page: 1, expected: 1 },
  { query: "does-not-exist", page: 1, expected: 0 },
  { query: "", page: 2, expected: ROWS }
];
for (const scenario of scenarios) {
  const legacy = legacyPage(sourceRows, scenario.query, scenario.page);
  const candidate = boundedPage(sourceRows, scenario.query, scenario.page);
  assert.equal(legacy.rowCount, scenario.expected);
  assert.deepEqual(
    { rowCount: candidate.rowCount, pages: candidate.pages, page: candidate.page, ids: candidate.visible.map(row => row.id) },
    { rowCount: legacy.rowCount, pages: legacy.pages, page: legacy.page, ids: legacy.visible.map(row => row.id) },
    "bounded search must preserve counts, page clamping, order, and visible rows"
  );
  assert.ok(candidate.visible.length <= PAGE_SIZE);
}
const broadLegacy = legacyPage(sourceRows, "campaign extra", 1);
const broadCandidate = boundedPage(sourceRows, "campaign extra", 1);
assert.equal(broadLegacy.retainedMatchRows, 10_000);
assert.equal(broadCandidate.visible.length, PAGE_SIZE);

function fullScanSequence(rows, queries) {
  let scannedRows = 0;
  const matches = queries.map(query => {
    const result = [];
    for (const row of rows) {
      scannedRows++;
      if (row.search.includes(query)) result.push(row);
    }
    return result;
  });
  return { matches, scannedRows };
}

function incrementalScanSequence(rows, queries) {
  let cache = null;
  let scannedRows = 0;
  const matches = queries.map(query => {
    if (cache && query === cache.query) return cache.rows;

    const canReusePrefix = Boolean(
      cache && query.startsWith(cache.query)
    );
    const candidates = canReusePrefix ? cache.rows : rows;
    const result = [];
    for (const row of candidates) {
      scannedRows++;
      if (row.search.includes(query)) result.push(row);
    }

    const cacheLimit = Math.min(
      5000,
      Math.floor(rows.length * 0.75)
    );
    cache = query.length >= 2 && result.length <= cacheLimit
      ? { query, rows: result }
      : null;
    return result;
  });
  return { matches, scannedRows };
}

const progressiveQueries = [
  "campaign extra 000",
  "campaign extra 0009",
  "campaign extra 00099",
  "campaign extra 0009"
];
const fullProgressive = fullScanSequence(sourceRows, progressiveQueries);
const cachedProgressive = incrementalScanSequence(sourceRows, progressiveQueries);
for (let index = 0; index < progressiveQueries.length; index++) {
  assert.deepEqual(
    cachedProgressive.matches[index].map(row => row.id),
    fullProgressive.matches[index].map(row => row.id),
    "incremental search must preserve exact ordered matches for query " + progressiveQueries[index]
  );
}
assert.ok(
  cachedProgressive.scannedRows < fullProgressive.scannedRows,
  "progressive search must inspect fewer rows than independent full scans"
);
console.log(JSON.stringify({
  benchmark: "ads_manager_bounded_search_page",
  source_objects: ROWS,
  broad_query: "campaign extra",
  matches: broadLegacy.rowCount,
  page_size: PAGE_SIZE,
  legacy_retained_match_row_references: broadLegacy.retainedMatchRows,
  candidate_retained_match_row_references: broadCandidate.visible.length,
  reduction_in_retained_match_references_percent: 99.5,
  scenarios_checked: scenarios.length,
  progressive_queries: progressiveQueries,
  progressive_rows_scanned: {
    full_scan_each_query: fullProgressive.scannedRows,
    prefix_result_reuse: cachedProgressive.scannedRows
  },
  progressive_scan_reduction_percent: Number((
    (1 - cachedProgressive.scannedRows / fullProgressive.scannedRows) * 100
  ).toFixed(1)),
  correctness: "Exact ordered visible rows, result count, page count, and page clamping for broad, narrow, empty, no-match, progressive-prefix and backspace searches.",
  scope_note: "Deterministic Node algorithm benchmark; Chromium smoke tests exercise the actual renderer with 10,000 matching campaigns."
}, null, 2));
