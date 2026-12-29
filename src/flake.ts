/**
 * Flake-rate analysis over repeated suite runs.
 *
 * Definitions (pinned by test/flake.test.ts):
 * - A test is *flaky* when it both passed and failed across the runs.
 *   A test that failed every time is a stable failure (a real breakage),
 *   not a flake, and is never quarantined by this module.
 * - flakeRate = fails / (passes + fails) for flaky tests, else 0.
 * - A flaky test is quarantined when flakeRate > threshold (strictly
 *   greater; exactly at the threshold is not quarantined).
 * - Tests with fewer than minRuns non-skipped results are reported as
 *   "insufficient-data" and are never quarantined: the harness refuses
 *   to judge flakiness from a single observation.
 * - transitions counts outcome flips between consecutive non-skipped
 *   results in run order, which distinguishes alternating flakes from
 *   a single bad run.
 */

export type TestStatus = "passed" | "failed" | "skipped";

export interface TestRunResult {
  testId: string;
  title: string;
  status: TestStatus;
  durationMs?: number;
  /** Raw error message/stack for a failed result, when the reporter
   *  captured one. Failure clustering (src/cluster.ts) normalizes it;
   *  absent means the failure carried no message. */
  error?: string;
}

export type FlakeVerdict = "stable-pass" | "stable-fail" | "flaky" | "insufficient-data";

export interface TestFlakeStats {
  testId: string;
  title: string;
  /** Non-skipped observations. */
  runs: number;
  passes: number;
  fails: number;
  skips: number;
  passRate: number;
  flakeRate: number;
  transitions: number;
  verdict: FlakeVerdict;
  quarantined: boolean;
}

export interface FlakeOptions {
  /** Quarantine threshold on flakeRate, in [0, 1]. Default 0.1. */
  threshold?: number;
  /** Minimum non-skipped observations before a verdict. Default 2. */
  minRuns?: number;
}

export interface FlakeAnalysis {
  threshold: number;
  minRuns: number;
  totalRuns: number;
  tests: TestFlakeStats[];
  quarantined: TestFlakeStats[];
  stableFailures: TestFlakeStats[];
  summary: {
    totalTests: number;
    stablePass: number;
    stableFail: number;
    flaky: number;
    quarantined: number;
    insufficientData: number;
  };
}

const VALID_STATUSES: ReadonlySet<string> = new Set(["passed", "failed", "skipped"]);

export function analyzeRuns(runs: TestRunResult[][], options: FlakeOptions = {}): FlakeAnalysis {
  const threshold = options.threshold ?? 0.1;
  const minRuns = options.minRuns ?? 2;
  if (!Array.isArray(runs) || runs.length === 0) {
    throw new Error("analyzeRuns requires at least one run");
  }
  if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new Error(`invalid flake threshold: ${String(threshold)} (expected a finite number in [0, 1])`);
  }
  if (!Number.isInteger(minRuns) || minRuns < 1) {
    throw new Error(`invalid minRuns: ${String(minRuns)} (expected a positive integer)`);
  }

  const byId = new Map<string, { title: string; outcomes: TestStatus[]; skips: number }>();
  runs.forEach((run, runIndex) => {
    if (!Array.isArray(run)) throw new Error(`run ${runIndex} is not an array of results`);
    const seen = new Set<string>();
    for (const result of run) {
      if (!result || typeof result.testId !== "string" || result.testId.length === 0) {
        throw new Error(`run ${runIndex} contains a result without a testId`);
      }
      if (!VALID_STATUSES.has(result.status)) {
        throw new Error(`run ${runIndex} test ${result.testId} has invalid status: ${String(result.status)}`);
      }
      if (seen.has(result.testId)) {
        throw new Error(`duplicate testId in run ${runIndex}: ${result.testId}`);
      }
      seen.add(result.testId);
      let entry = byId.get(result.testId);
      if (!entry) {
        entry = { title: result.title ?? result.testId, outcomes: [], skips: 0 };
        byId.set(result.testId, entry);
      }
      if (result.status === "skipped") entry.skips += 1;
      else entry.outcomes.push(result.status);
    }
  });

  const tests: TestFlakeStats[] = [...byId.entries()]
    .map(([testId, entry]) => {
      const passes = entry.outcomes.filter((s) => s === "passed").length;
      const fails = entry.outcomes.length - passes;
      const observed = entry.outcomes.length;
      let transitions = 0;
      for (let i = 1; i < entry.outcomes.length; i += 1) {
        if (entry.outcomes[i] !== entry.outcomes[i - 1]) transitions += 1;
      }
      const flaky = passes > 0 && fails > 0;
      const flakeRate = flaky ? fails / observed : 0;
      let verdict: FlakeVerdict;
      if (observed < minRuns) verdict = "insufficient-data";
      else if (fails === 0) verdict = "stable-pass";
      else if (passes === 0) verdict = "stable-fail";
      else verdict = "flaky";
      return {
        testId,
        title: entry.title,
        runs: observed,
        passes,
        fails,
        skips: entry.skips,
        passRate: observed === 0 ? 0 : passes / observed,
        flakeRate,
        transitions,
        verdict,
        quarantined: verdict === "flaky" && flakeRate > threshold,
      };
    })
    .sort((a, b) => a.testId.localeCompare(b.testId));

  const quarantined = tests
    .filter((t) => t.quarantined)
    .sort((a, b) => b.flakeRate - a.flakeRate || a.testId.localeCompare(b.testId));
  const stableFailures = tests.filter((t) => t.verdict === "stable-fail");

  return {
    threshold,
    minRuns,
    totalRuns: runs.length,
    tests,
    quarantined,
    stableFailures,
    summary: {
      totalTests: tests.length,
      stablePass: tests.filter((t) => t.verdict === "stable-pass").length,
      stableFail: stableFailures.length,
      flaky: tests.filter((t) => t.verdict === "flaky").length,
      quarantined: quarantined.length,
      insufficientData: tests.filter((t) => t.verdict === "insufficient-data").length,
    },
  };
}

/**
 * CI gate semantics: stable failures (real breakage) fail the gate.
 * Quarantined flakes are isolated by the report and do not fail the
 * gate on their own; insufficient-data verdicts never fail it either.
 */
export function gateExitCode(analysis: FlakeAnalysis): 0 | 1 {
  return analysis.stableFailures.length > 0 ? 1 : 0;
}
