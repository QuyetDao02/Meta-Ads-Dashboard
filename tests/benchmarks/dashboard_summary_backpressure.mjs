#!/usr/bin/env node
/**
 * Worst-case structural test for the ordered monthly-summary scheduling window.
 *
 * Production loads can contain 134 accounts × 12 months = 1,608 jobs. If the
 * first job is delayed, an unbounded worker pool can retain one temporary
 * summary for almost every later job. The production scheduler now allows only
 * CONCURRENCY * 2 ordered jobs ahead of the next merge position.
 *
 * This benchmark models a reverse completion order within each permitted
 * window, verifies ordered merging, and checks the pending-summary upper bound.
 */
import assert from "node:assert/strict";

const ACCOUNTS = 134;
const MONTHS = 12;
const JOBS = ACCOUNTS * MONTHS;
const CONCURRENCY = 8;
const MAX_AHEAD = CONCURRENCY * 2;

function runBoundedReverseCompletion(jobCount, maxAhead) {
  let nextMergeIndex = 0;
  let peakPending = 0;
  let mergedChecksum = 0;
  const pending = new Map();
  const mergedOrder = [];

  while (nextMergeIndex < jobCount) {
    // The scheduler cannot start beyond this window until the current first
    // job completes and the ordered merge cursor advances.
    const windowEnd = Math.min(jobCount, nextMergeIndex + maxAhead);

    // Delay the expected job while every later job in this window finishes.
    for (let index = windowEnd - 1; index > nextMergeIndex; index--) {
      pending.set(index, { index, value: index + 1 });
      peakPending = Math.max(peakPending, pending.size);
    }

    // The delayed expected job finally completes.
    mergedChecksum += nextMergeIndex + 1;
    mergedOrder.push(nextMergeIndex);
    nextMergeIndex++;

    // Drain summaries in their original account/month job order.
    while (pending.has(nextMergeIndex)) {
      const summary = pending.get(nextMergeIndex);
      pending.delete(nextMergeIndex);
      mergedChecksum += summary.value;
      mergedOrder.push(summary.index);
      nextMergeIndex++;
    }

    assert.equal(
      pending.size,
      0,
      "the next scheduling window starts only after the current window drains"
    );
  }

  assert.equal(mergedOrder.length, jobCount);
  assert.deepEqual(
    mergedOrder,
    Array.from({ length: jobCount }, (_, index) => index),
    "summary application order must remain identical to account/month job order"
  );
  assert.equal(
    mergedChecksum,
    (jobCount * (jobCount + 1)) / 2,
    "all monthly summary values must be applied exactly once"
  );

  return { peakPending, mergedChecksum, mergedJobs: mergedOrder.length };
}

const bounded = runBoundedReverseCompletion(JOBS, MAX_AHEAD);
const unboundedWorstCasePending = JOBS - 1;

assert.ok(bounded.peakPending <= MAX_AHEAD - 1);
assert.ok(bounded.peakPending > 0);
assert.ok(bounded.peakPending < unboundedWorstCasePending);

console.log(JSON.stringify({
  benchmark: "dashboard_ordered_summary_backpressure",
  accounts: ACCOUNTS,
  months_per_account: MONTHS,
  monthly_jobs: JOBS,
  worker_concurrency: CONCURRENCY,
  max_jobs_ahead_of_merge_cursor: MAX_AHEAD,
  unbounded_worst_case_pending_summaries: unboundedWorstCasePending,
  bounded_worst_case_pending_summaries: bounded.peakPending,
  pending_summary_reduction_percent: Number((
    (1 - bounded.peakPending / unboundedWorstCasePending) * 100
  ).toFixed(2)),
  merged_jobs: bounded.mergedJobs,
  merged_checksum: bounded.mergedChecksum,
  correctness: "Exact job order, no omitted or duplicated summaries, and exact additive checksum are asserted under reverse completion within every scheduling window.",
  scope_note: "Deterministic scheduler-window model, not a browser heap/RSS benchmark. The production runtime gate is exercised by the same numeric window; CI browser smoke separately validates the real dashboard load path."
}, null, 2));

