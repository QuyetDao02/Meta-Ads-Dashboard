#!/usr/bin/env node
/**
 * Compare Object.keys() with own-property for...in iteration in the two
 * Ads Manager hot paths: source action_totals accumulation and monthly
 * action/ranking accumulator merges.
 *
 * The fixture models 12 monthly partitions and 10,001 campaign objects.
 * Exact aggregates (including first-available ranking values) are asserted
 * before benchmark timings are reported. Synthetic CPU-only benchmark.
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

const MONTHS = 12;
const CAMPAIGNS = 10_001;
const RUNS = Math.max(3, Number(process.env.MANAGER_METRIC_BENCH_RUNS || 7));
const WARMUPS = 2;
const ACTION_KEYS = [
  "messaging_conversation_started_7d",
  "lead",
  "post_engagement",
  "link_click",
  "landing_page_view"
];
const RANKING_KEYS = [
  "quality_ranking",
  "engagement_rate_ranking",
  "conversion_rate_ranking",
  "purchase_roas"
];
const hasOwn = (object, key) =>
  Object.prototype.hasOwnProperty.call(object, key);

function makeMonthlyRows() {
  return Array.from({ length: MONTHS }, (_, month) =>
    Array.from({ length: CAMPAIGNS }, (_, campaign) => {
      const actionTotals = {};
      for (let index = 0; index < ACTION_KEYS.length; index++) {
        actionTotals[ACTION_KEYS[index]] =
          (campaign * (index + 3) + month * (index + 7)) % 997;
      }

      const rankingValues = {};
      if ((campaign + month) % 3 !== 0) {
        rankingValues.purchase_roas =
          1 + ((campaign + month) % 17) / 10;
      }
      if ((campaign + month) % 5 === 0) {
        rankingValues.quality_ranking =
          (campaign + month) % 2 ? "ABOVE_AVERAGE" : "AVERAGE";
      }
      if ((campaign + month) % 7 === 0) {
        rankingValues.engagement_rate_ranking = "ABOVE_AVERAGE";
      }

      return {
        objectId: "campaign-" + String(campaign).padStart(5, "0"),
        actionTotals,
        rankingValues
      };
    })
  );
}

function createMonthlySummary(rows, useForIn) {
  const groups = new Map();

  for (const row of rows) {
    let target = groups.get(row.objectId);
    if (!target) {
      target = {
        actionTotals: Object.create(null),
        rankingValues: Object.create(null)
      };
      groups.set(row.objectId, target);
    }

    if (useForIn) {
      for (const key in row.actionTotals) {
        if (!hasOwn(row.actionTotals, key)) continue;
        target.actionTotals[key] =
          (target.actionTotals[key] || 0) + (Number(row.actionTotals[key]) || 0);
      }
    } else {
      for (const key of Object.keys(row.actionTotals)) {
        target.actionTotals[key] =
          (target.actionTotals[key] || 0) + (Number(row.actionTotals[key]) || 0);
      }
    }

    // Match the production rule: retain the first available ranking value
    // in source order, independently of the action-total iteration strategy.
    for (const key of RANKING_KEYS) {
      if (hasOwn(target.rankingValues, key)) continue;
      const value = row.rankingValues[key];
      if (value === undefined || value === null) continue;
      target.rankingValues[key] = value;
    }
  }

  return groups;
}

function mergeMonthlySummaries(target, source, useForIn) {
  for (const [objectId, sourceRow] of source) {
    let targetRow = target.get(objectId);
    if (!targetRow) {
      target.set(objectId, sourceRow);
      continue;
    }

    if (useForIn) {
      for (const key in sourceRow.actionTotals) {
        if (!hasOwn(sourceRow.actionTotals, key)) continue;
        targetRow.actionTotals[key] =
          (targetRow.actionTotals[key] || 0) + sourceRow.actionTotals[key];
      }
      for (const key in sourceRow.rankingValues) {
        if (!hasOwn(sourceRow.rankingValues, key)) continue;
        if (!hasOwn(targetRow.rankingValues, key)) {
          targetRow.rankingValues[key] = sourceRow.rankingValues[key];
        }
      }
    } else {
      for (const key of Object.keys(sourceRow.actionTotals)) {
        targetRow.actionTotals[key] =
          (targetRow.actionTotals[key] || 0) + sourceRow.actionTotals[key];
      }
      for (const key of Object.keys(sourceRow.rankingValues)) {
        if (!hasOwn(targetRow.rankingValues, key)) {
          targetRow.rankingValues[key] = sourceRow.rankingValues[key];
        }
      }
    }
  }
}

function runStrategy(monthlyRows, useForIn) {
  const combined = new Map();
  for (const rows of monthlyRows) {
    const monthlySummary = createMonthlySummary(rows, useForIn);
    mergeMonthlySummaries(combined, monthlySummary, useForIn);
    monthlySummary.clear();
  }
  return combined;
}

function assertSame(actual, expected) {
  assert.equal(actual.size, expected.size, "object count differs");
  for (const [objectId, expectedRow] of expected) {
    const actualRow = actual.get(objectId);
    assert.ok(actualRow, "missing object " + objectId);
    for (const key of ACTION_KEYS) {
      assert.equal(
        actualRow.actionTotals[key],
        expectedRow.actionTotals[key],
        objectId + " action total differs: " + key
      );
    }
    for (const key of RANKING_KEYS) {
      assert.equal(
        hasOwn(actualRow.rankingValues, key),
        hasOwn(expectedRow.rankingValues, key),
        objectId + " ranking presence differs: " + key
      );
      assert.equal(
        actualRow.rankingValues[key],
        expectedRow.rankingValues[key],
        objectId + " ranking value differs: " + key
      );
    }
  }
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
}

const monthlyRows = makeMonthlyRows();
const expected = runStrategy(monthlyRows, false);
const timings = {
  object_keys: [],
  for_in_own: []
};

for (let run = 0; run < WARMUPS + RUNS; run++) {
  const strategies = run % 2 === 0
    ? [["object_keys", false], ["for_in_own", true]]
    : [["for_in_own", true], ["object_keys", false]];

  for (const [name, useForIn] of strategies) {
    const startedAt = performance.now();
    const actual = runStrategy(monthlyRows, useForIn);
    const elapsedMs = performance.now() - startedAt;
    assertSame(actual, expected);
    if (run >= WARMUPS) timings[name].push(elapsedMs);
  }
}

const objectKeysMedian = median(timings.object_keys);
const forInMedian = median(timings.for_in_own);
const totalRows = MONTHS * CAMPAIGNS;

console.log(JSON.stringify({
  benchmark: "ads_manager_metric_accumulator_iteration",
  source_rows: totalRows,
  monthly_partitions: MONTHS,
  campaign_objects: CAMPAIGNS,
  action_keys_per_row: ACTION_KEYS.length,
  ranking_keys: RANKING_KEYS.length,
  runs_per_strategy: RUNS,
  warmup_runs: WARMUPS,
  median_ms: {
    object_keys: Number(objectKeysMedian.toFixed(2)),
    for_in_own: Number(forInMedian.toFixed(2))
  },
  elapsed_time_reduction_percent: Number(
    ((1 - forInMedian / objectKeysMedian) * 100).toFixed(1)
  ),
  exact_aggregate_equality: true,
  scope_note: "Synthetic CPU-only benchmark of the two Ads Manager accumulator loops. It excludes JSON parsing, fetch/network, DOM rendering, browser memory, Meta API latency, and live production data."
}, null, 2));
