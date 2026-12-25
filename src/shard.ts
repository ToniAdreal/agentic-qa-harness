import type { TestRunResult, TestStatus } from "./flake.js";

/**
 * Parallel shard planning and shard-report aggregation.
 *
 * Planning (pinned by test/shard.test.ts):
 * - Tests are assigned greedily, longest estimated duration first, to
 *   the currently lightest shard (ties: fewer tests, then lower shard
 *   index). Sorting by testId on duration ties makes the plan
 *   deterministic regardless of input order.
 * - A test without a usable historical duration is estimated at the
 *   mean of the known durations; with no history at all every test
 *   weighs one unit, so unknown tests spread evenly by count.
 * - This module plans and merges; it does not execute anything in
 *   parallel. Running the shards is the CI system's job.
 *
 * Aggregation:
 * - Each shard report is one Playwright JSON document already parsed
 *   into flat results. A testId appearing in more than one shard is a
 *   named conflict (the plan should have placed it exactly once).
 * - A conflicted test that passed in one shard and failed in another
 *   is a cross-shard flake, reusing the flake semantics of flake.ts:
 *   it is reported, but does not fail the merged verdict on its own.
 *   A test that failed and never passed is a stable failure and
 *   fails the verdict, matching gateExitCode.
 * - A duplicate testId inside a single shard is a hard error, same
 *   as analyzeRuns: one shard must not report a test twice.
 */

export interface ShardTestInput {
  testId: string;
  title?: string;
  /** Historical mean duration; omit when unknown. */
  durationMs?: number;
}

export interface PlannedShard {
  index: number;
  testIds: string[];
  testCount: number;
  estimatedMs: number;
}

export interface ShardPlan {
  shardCount: number;
  totalTests: number;
  totalEstimatedMs: number;
  /** max shard estimate minus min shard estimate. */
  imbalanceMs: number;
  /** Tests whose duration was estimated rather than historical. */
  estimatedTestIds: string[];
  shards: PlannedShard[];
}

export function planShards(tests: ShardTestInput[], shardCount: number): ShardPlan {
  if (!Number.isInteger(shardCount) || shardCount < 1) {
    throw new Error(`invalid shardCount: ${String(shardCount)} (expected a positive integer)`);
  }
  if (!Array.isArray(tests)) throw new Error("planShards requires an array of tests");
  const seen = new Set<string>();
  for (const test of tests) {
    if (!test || typeof test.testId !== "string" || test.testId.length === 0) {
      throw new Error("planShards contains a test without a testId");
    }
    if (seen.has(test.testId)) throw new Error(`duplicate testId in shard plan input: ${test.testId}`);
    seen.add(test.testId);
    if (
      test.durationMs !== undefined &&
      (typeof test.durationMs !== "number" || !Number.isFinite(test.durationMs) || test.durationMs < 0)
    ) {
      throw new Error(`test ${test.testId} has invalid durationMs: ${String(test.durationMs)}`);
    }
  }

  const known = tests.filter((t) => t.durationMs !== undefined).map((t) => t.durationMs as number);
  const fallback = known.length > 0 ? known.reduce((a, b) => a + b, 0) / known.length : 1;
  const weighted = tests
    .map((t) => ({
      testId: t.testId,
      weight: t.durationMs ?? fallback,
      estimated: t.durationMs === undefined,
    }))
    .sort((a, b) => b.weight - a.weight || a.testId.localeCompare(b.testId));

  const shards: PlannedShard[] = Array.from({ length: shardCount }, (_, index) => ({
    index,
    testIds: [],
    testCount: 0,
    estimatedMs: 0,
  }));
  for (const item of weighted) {
    let target = shards[0] as PlannedShard;
    for (const shard of shards) {
      if (
        shard.estimatedMs < target.estimatedMs ||
        (shard.estimatedMs === target.estimatedMs && shard.testCount < target.testCount)
      ) {
        target = shard;
      }
    }
    target.testIds.push(item.testId);
    target.testCount += 1;
    target.estimatedMs += item.weight;
  }
  for (const shard of shards) shard.testIds.sort();

  const totals = shards.map((s) => s.estimatedMs);
  return {
    shardCount,
    totalTests: tests.length,
    totalEstimatedMs: totals.reduce((a, b) => a + b, 0),
    imbalanceMs: tests.length === 0 ? 0 : Math.max(...totals) - Math.min(...totals),
    estimatedTestIds: weighted.filter((w) => w.estimated).map((w) => w.testId).sort(),
    shards,
  };
}

/** Mean historical duration per test, from parsed past runs. */
export function historicalDurations(runs: TestRunResult[][]): ShardTestInput[] {
  const byId = new Map<string, { title: string; total: number; samples: number }>();
  for (const run of runs) {
    for (const result of run) {
      let entry = byId.get(result.testId);
      if (!entry) {
        entry = { title: result.title, total: 0, samples: 0 };
        byId.set(result.testId, entry);
      }
      if (typeof result.durationMs === "number" && Number.isFinite(result.durationMs) && result.durationMs >= 0) {
        entry.total += result.durationMs;
        entry.samples += 1;
      }
    }
  }
  return [...byId.entries()]
    .map(([testId, entry]) => {
      const input: ShardTestInput = { testId, title: entry.title };
      if (entry.samples > 0) input.durationMs = entry.total / entry.samples;
      return input;
    })
    .sort((a, b) => a.testId.localeCompare(b.testId));
}

export interface ShardConflict {
  testId: string;
  shardIndexes: number[];
  statuses: TestStatus[];
}

export interface ShardSummary {
  index: number;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  durationMs: number;
}

export interface MergedShardReport {
  verdict: "pass" | "fail";
  shardCount: number;
  totalResults: number;
  uniqueTests: number;
  passed: number;
  failed: number;
  skipped: number;
  shards: ShardSummary[];
  /** Same testId reported by more than one shard, named. */
  conflicts: ShardConflict[];
  /** Conflicted tests that both passed and failed across shards. */
  flakyTestIds: string[];
  /** Tests that failed and never passed in any shard. */
  stableFailureTestIds: string[];
  results: (TestRunResult & { shardIndex: number })[];
}

const VALID_STATUSES: ReadonlySet<string> = new Set(["passed", "failed", "skipped"]);

export function aggregateShardReports(shardReports: TestRunResult[][]): MergedShardReport {
  if (!Array.isArray(shardReports) || shardReports.length === 0) {
    throw new Error("aggregateShardReports requires at least one shard report");
  }
  const byId = new Map<string, { shardIndex: number; status: TestStatus }[]>();
  const results: MergedShardReport["results"] = [];
  const shards: ShardSummary[] = shardReports.map((report, shardIndex) => {
    if (!Array.isArray(report)) throw new Error(`shard ${shardIndex} is not an array of results`);
    const seen = new Set<string>();
    const summary: ShardSummary = { index: shardIndex, total: 0, passed: 0, failed: 0, skipped: 0, durationMs: 0 };
    for (const result of report) {
      if (!result || typeof result.testId !== "string" || result.testId.length === 0) {
        throw new Error(`shard ${shardIndex} contains a result without a testId`);
      }
      if (!VALID_STATUSES.has(result.status)) {
        throw new Error(`shard ${shardIndex} test ${result.testId} has invalid status: ${String(result.status)}`);
      }
      if (seen.has(result.testId)) {
        throw new Error(`duplicate testId in shard ${shardIndex}: ${result.testId}`);
      }
      seen.add(result.testId);
      summary.total += 1;
      summary[result.status] += 1;
      if (typeof result.durationMs === "number" && Number.isFinite(result.durationMs)) {
        summary.durationMs += result.durationMs;
      }
      results.push({ ...result, shardIndex });
      const occurrences = byId.get(result.testId) ?? [];
      occurrences.push({ shardIndex, status: result.status });
      byId.set(result.testId, occurrences);
    }
    return summary;
  });

  const conflicts: ShardConflict[] = [];
  const flakyTestIds: string[] = [];
  const stableFailureTestIds: string[] = [];
  for (const [testId, occurrences] of byId) {
    const statuses = occurrences.map((o) => o.status);
    if (occurrences.length > 1) {
      conflicts.push({
        testId,
        shardIndexes: occurrences.map((o) => o.shardIndex),
        statuses,
      });
    }
    const passes = statuses.filter((s) => s === "passed").length;
    const fails = statuses.filter((s) => s === "failed").length;
    if (passes > 0 && fails > 0) flakyTestIds.push(testId);
    else if (fails > 0) stableFailureTestIds.push(testId);
  }
  conflicts.sort((a, b) => a.testId.localeCompare(b.testId));
  flakyTestIds.sort();
  stableFailureTestIds.sort();
  results.sort((a, b) => a.testId.localeCompare(b.testId) || a.shardIndex - b.shardIndex);

  return {
    verdict: stableFailureTestIds.length > 0 ? "fail" : "pass",
    shardCount: shardReports.length,
    totalResults: results.length,
    uniqueTests: byId.size,
    passed: shards.reduce((a, s) => a + s.passed, 0),
    failed: shards.reduce((a, s) => a + s.failed, 0),
    skipped: shards.reduce((a, s) => a + s.skipped, 0),
    shards,
    conflicts,
    flakyTestIds,
    stableFailureTestIds,
    results,
  };
}
