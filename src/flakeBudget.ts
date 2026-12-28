import type { FlakeAnalysis } from "./flake.js";

/**
 * Suite-level flake budget: a CI gate over how much flakiness the suite
 * as a whole is allowed to carry, complementing the per-test quarantine
 * threshold in flake.ts and the quarantine-count budget in
 * quarantine.ts. Per-test quarantine alone lets the isolated set grow
 * without bound; this gate makes that growth fail CI by name.
 *
 * Definitions (pinned by test/flakeBudget.test.ts):
 * - Eligible tests are those with a verdict other than
 *   "insufficient-data". Insufficient-data tests are excluded from every
 *   rate denominator and named in `insufficientDataTestIds`, so a test
 *   nobody has observed enough cannot dilute the suite rate.
 * - suiteFlakeRate = flaky tests / eligible tests.
 * - quarantinedShare = quarantined tests / eligible tests.
 * - The per-test hard cap applies to flaky tests only; a stable failure
 *   has flakeRate 0 by definition and already fails the ordinary gate.
 * - Exactly at a budget passes; any amount over breaches. There is no
 *   epsilon: a budget is a policy line, not a measurement.
 * - A rate check with zero eligible tests is "insufficient-data", not a
 *   pass and not a breach: the budget cannot be proven either way, so
 *   the overall verdict is "warn" (exit code 0) unless another check
 *   breaches. Count and per-test checks still evaluate normally.
 * - At least one budget must be set. An empty policy is rejected
 *   fail-closed instead of silently gating on nothing.
 *
 * Budget numbers are team policy, not an industry standard; the caller
 * supplies them (library policy object, or a JSON file / inline JSON
 * via the CLI `--flake-budget` flag).
 */

export interface FlakeBudgetPolicy {
  /** Max flaky tests as a share of eligible tests, in [0, 1]. */
  maxSuiteFlakeRate?: number;
  /** Max simultaneously quarantined tests. Non-negative integer. */
  maxQuarantinedCount?: number;
  /** Max quarantined tests as a share of eligible tests, in [0, 1]. */
  maxQuarantinedShare?: number;
  /** Hard cap on any single flaky test's flakeRate, in [0, 1]. */
  maxPerTestFlakeRate?: number;
}

export type FlakeBudgetCheckName =
  | "suite-flake-rate"
  | "quarantined-count"
  | "quarantined-share"
  | "per-test-flake-rate";

export interface FlakeBudgetCheck {
  name: FlakeBudgetCheckName;
  budget: number;
  /** Observed value; null when the denominator is empty. */
  actual: number | null;
  status: "pass" | "breach" | "insufficient-data";
  /** Tests responsible for a breach, worst first; empty otherwise. */
  breachingTests: { testId: string; flakeRate: number }[];
  message: string;
}

export interface FlakeBudgetReport {
  verdict: "pass" | "warn" | "fail";
  policy: Required<{ [K in keyof FlakeBudgetPolicy]: number | null }>;
  totalTests: number;
  eligibleTests: number;
  /** Excluded from every rate denominator, named. */
  insufficientDataTestIds: string[];
  flakyTestIds: string[];
  quarantinedTestIds: string[];
  suiteFlakeRate: number | null;
  quarantinedShare: number | null;
  checks: FlakeBudgetCheck[];
  reasons: string[];
}

const POLICY_KEYS: ReadonlySet<string> = new Set([
  "maxSuiteFlakeRate",
  "maxQuarantinedCount",
  "maxQuarantinedShare",
  "maxPerTestFlakeRate",
]);

function rateField(policy: FlakeBudgetPolicy, key: keyof FlakeBudgetPolicy): number | null {
  const value = policy[key];
  if (value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`invalid flake budget ${key}: ${String(value)} (expected a finite number in [0, 1])`);
  }
  return value;
}

/** Validate an untrusted policy value (e.g. parsed CLI JSON), fail-closed. */
export function parseFlakeBudgetPolicy(value: unknown): FlakeBudgetPolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("flake budget policy must be a JSON object");
  }
  for (const key of Object.keys(value)) {
    if (!POLICY_KEYS.has(key)) throw new Error(`unknown flake budget policy key: ${key}`);
  }
  normalizePolicy(value as FlakeBudgetPolicy);
  return value as FlakeBudgetPolicy;
}

function normalizePolicy(policy: FlakeBudgetPolicy): FlakeBudgetReport["policy"] {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
    throw new Error("flake budget policy must be an object");
  }
  for (const key of Object.keys(policy)) {
    if (!POLICY_KEYS.has(key)) throw new Error(`unknown flake budget policy key: ${key}`);
  }
  const count = policy.maxQuarantinedCount;
  if (count !== undefined && (!Number.isInteger(count) || count < 0)) {
    throw new Error(
      `invalid flake budget maxQuarantinedCount: ${String(count)} (expected a non-negative integer)`,
    );
  }
  const normalized: FlakeBudgetReport["policy"] = {
    maxSuiteFlakeRate: rateField(policy, "maxSuiteFlakeRate"),
    maxQuarantinedCount: count ?? null,
    maxQuarantinedShare: rateField(policy, "maxQuarantinedShare"),
    maxPerTestFlakeRate: rateField(policy, "maxPerTestFlakeRate"),
  };
  if (Object.values(normalized).every((v) => v === null)) {
    throw new Error(
      "flake budget policy sets no budget (expected at least one of maxSuiteFlakeRate, maxQuarantinedCount, maxQuarantinedShare, maxPerTestFlakeRate)",
    );
  }
  return normalized;
}

function pct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

export function evaluateFlakeBudget(analysis: FlakeAnalysis, policy: FlakeBudgetPolicy): FlakeBudgetReport {
  const normalized = normalizePolicy(policy);
  const eligible = analysis.tests.filter((t) => t.verdict !== "insufficient-data");
  const insufficientDataTestIds = analysis.tests
    .filter((t) => t.verdict === "insufficient-data")
    .map((t) => t.testId)
    .sort();
  const flaky = eligible
    .filter((t) => t.verdict === "flaky")
    .sort((a, b) => b.flakeRate - a.flakeRate || a.testId.localeCompare(b.testId));
  const quarantined = [...analysis.quarantined].sort(
    (a, b) => b.flakeRate - a.flakeRate || a.testId.localeCompare(b.testId),
  );
  const denominator = eligible.length;
  const suiteFlakeRate = denominator === 0 ? null : flaky.length / denominator;
  const quarantinedShare = denominator === 0 ? null : quarantined.length / denominator;

  const checks: FlakeBudgetCheck[] = [];
  const reasons: string[] = [];

  const rateCheck = (
    name: FlakeBudgetCheckName,
    budget: number,
    actual: number | null,
    contributors: typeof flaky,
    label: string,
    numerator: number,
  ): void => {
    if (actual === null) {
      const message = `${label} cannot be judged: no eligible tests (${insufficientDataTestIds.length} insufficient-data excluded: ${insufficientDataTestIds.join(", ") || "none"})`;
      checks.push({ name, budget, actual, status: "insufficient-data", breachingTests: [], message });
      reasons.push(message);
      return;
    }
    const breach = actual > budget;
    const message = breach
      ? `${label} ${pct(actual)} exceeds budget ${pct(budget)} (${numerator} of ${denominator} eligible tests: ${contributors.map((t) => t.testId).join(", ")})`
      : `${label} ${pct(actual)} within budget ${pct(budget)} (${numerator} of ${denominator} eligible tests)`;
    checks.push({
      name,
      budget,
      actual,
      status: breach ? "breach" : "pass",
      breachingTests: breach ? contributors.map((t) => ({ testId: t.testId, flakeRate: t.flakeRate })) : [],
      message,
    });
    if (breach) reasons.push(message);
  };

  if (normalized.maxSuiteFlakeRate !== null) {
    rateCheck("suite-flake-rate", normalized.maxSuiteFlakeRate, suiteFlakeRate, flaky, "suite flake rate", flaky.length);
  }
  if (normalized.maxQuarantinedCount !== null) {
    const budget = normalized.maxQuarantinedCount;
    const breach = quarantined.length > budget;
    const message = breach
      ? `quarantined count ${quarantined.length} exceeds budget ${budget} (${quarantined.map((t) => t.testId).join(", ")})`
      : `quarantined count ${quarantined.length} within budget ${budget}`;
    checks.push({
      name: "quarantined-count",
      budget,
      actual: quarantined.length,
      status: breach ? "breach" : "pass",
      breachingTests: breach ? quarantined.map((t) => ({ testId: t.testId, flakeRate: t.flakeRate })) : [],
      message,
    });
    if (breach) reasons.push(message);
  }
  if (normalized.maxQuarantinedShare !== null) {
    rateCheck(
      "quarantined-share",
      normalized.maxQuarantinedShare,
      quarantinedShare,
      quarantined,
      "quarantined share",
      quarantined.length,
    );
  }
  if (normalized.maxPerTestFlakeRate !== null) {
    const budget = normalized.maxPerTestFlakeRate;
    const over = flaky.filter((t) => t.flakeRate > budget);
    const worst = flaky.length > 0 ? (flaky[0] as (typeof flaky)[number]).flakeRate : 0;
    const breach = over.length > 0;
    const message = breach
      ? `per-test flake rate exceeds hard cap ${pct(budget)}: ${over.map((t) => `${t.testId} at ${pct(t.flakeRate)}`).join(", ")}`
      : `worst per-test flake rate ${pct(worst)} within hard cap ${pct(budget)}`;
    checks.push({
      name: "per-test-flake-rate",
      budget,
      actual: worst,
      status: breach ? "breach" : "pass",
      breachingTests: over.map((t) => ({ testId: t.testId, flakeRate: t.flakeRate })),
      message,
    });
    if (breach) reasons.push(message);
  }

  const verdict = checks.some((c) => c.status === "breach")
    ? "fail"
    : checks.some((c) => c.status === "insufficient-data")
      ? "warn"
      : "pass";

  return {
    verdict,
    policy: normalized,
    totalTests: analysis.tests.length,
    eligibleTests: denominator,
    insufficientDataTestIds,
    flakyTestIds: flaky.map((t) => t.testId),
    quarantinedTestIds: quarantined.map((t) => t.testId),
    suiteFlakeRate,
    quarantinedShare,
    checks,
    reasons,
  };
}

/** CI gate semantics: a breached budget fails; warn (unjudgeable) does not. */
export function flakeBudgetGateExitCode(report: FlakeBudgetReport): 0 | 1 {
  return report.verdict === "fail" ? 1 : 0;
}
