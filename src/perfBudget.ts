import type { ReportMeta } from "./report.js";

/**
 * Web-vitals performance budget gate: per-route LCP / CLS / INP / TTFB
 * budgets evaluated from caller-recorded trace metrics, with regression
 * deltas against a baseline run. This repo does not collect metrics —
 * it never launches a browser for this gate; the caller records the
 * numbers (Playwright trace, Lighthouse, RUM export) and hands them in.
 *
 * Definitions (pinned by test/perfBudget.test.ts):
 * - A metric with an applicable budget (per-route override, else the
 *   global default) that is absent from the route record is a named
 *   "missing" failure. Missing is never treated as 0: an unrecorded
 *   LCP must not pass a budget by looking instant.
 * - Exactly at budget passes; any amount over breaches. No epsilon.
 * - Absolute budgets and baseline regression are separate gates and
 *   can be switched off independently (`enableAbsolute`,
 *   `enableRegression`). With both off the policy is rejected
 *   fail-closed — a gate that judges nothing must not report pass.
 * - Regression breach: delta vs baseline exceeds the relative
 *   tolerance (default 10%) AND, when an absolute floor is configured
 *   for that metric, also exceeds that floor. The floor keeps a CLS
 *   move from 0.01 to 0.012 (20% relative, negligible absolute) from
 *   failing CI. Improvements (delta < 0) are named in `improvements`
 *   and never breach.
 * - Routes only in the current run are named in `newRoutes` (absolute
 *   budgets still judge them; no regression is invented). Routes only
 *   in the baseline are named in `removedRoutes`. A metric present now
 *   but absent in the baseline is named in `regressionSkipped`.
 * - Malformed records (unknown keys, duplicate routes, negative or
 *   non-finite values, empty route) are rejected fail-closed.
 *
 * Budget numbers are team policy, not an industry standard; the
 * commonly cited web-vitals thresholds (LCP 2.5s, CLS 0.1, INP 200ms)
 * are just one possible policy the caller may supply.
 */

export type PerfMetricName = "lcpMs" | "cls" | "inpMs" | "ttfbMs";

export const PERF_METRICS: readonly PerfMetricName[] = ["lcpMs", "cls", "inpMs", "ttfbMs"];

export type PerfMetricValues = Partial<Record<PerfMetricName, number>>;

export interface RouteMetrics extends PerfMetricValues {
  route: string;
}

export interface PerfBudgetPolicy {
  /** Global default budgets, applied to every route. */
  defaults?: PerfMetricValues;
  /** Per-route overrides; a route key here wins over `defaults`. */
  routes?: Record<string, PerfMetricValues>;
  /** Metrics that must be present on every route even without a budget. */
  requiredMetrics?: PerfMetricName[];
  /** Absolute budget gate switch. Default true. */
  enableAbsolute?: boolean;
  /** Baseline regression gate switch. Default true when a baseline is given. */
  enableRegression?: boolean;
  /** Max relative worsening vs baseline, e.g. 0.1 = 10%. Default 0.1. */
  regressionTolerancePct?: number;
  /** Optional absolute floor per metric; regression must exceed both. */
  regressionToleranceAbs?: PerfMetricValues;
}

export type PerfCheckStatus = "pass" | "breach" | "missing" | "regression" | "improvement" | "unchanged";

export interface PerfCheck {
  route: string;
  metric: PerfMetricName;
  kind: "absolute" | "regression" | "required";
  status: PerfCheckStatus;
  /** Observed value; null when missing (never coerced to 0). */
  actual: number | null;
  /** Applicable budget for absolute checks; null otherwise. */
  budget: number | null;
  /** Baseline value for regression checks; null otherwise. */
  baseline: number | null;
  /** actual - baseline for regression checks; null otherwise. */
  delta: number | null;
  /** delta / baseline; null when baseline is 0 or not a regression check. */
  deltaPct: number | null;
  message: string;
}

export interface PerfBudgetReport {
  verdict: "pass" | "fail";
  routesEvaluated: number;
  absoluteEnabled: boolean;
  regressionEnabled: boolean;
  checks: PerfCheck[];
  /** Named "route metric" pairs that breached an absolute budget. */
  breaches: string[];
  /** Named "route metric" pairs missing a budgeted/required metric. */
  missing: string[];
  /** Named "route metric" pairs that regressed past tolerance. */
  regressions: string[];
  /** Named improvements vs baseline; never failures. */
  improvements: string[];
  newRoutes: string[];
  removedRoutes: string[];
  regressionSkipped: string[];
  reasons: string[];
}

const POLICY_KEYS: ReadonlySet<string> = new Set([
  "defaults",
  "routes",
  "requiredMetrics",
  "enableAbsolute",
  "enableRegression",
  "regressionTolerancePct",
  "regressionToleranceAbs",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function checkedMetricValues(value: unknown, label: string): PerfMetricValues {
  if (!isRecord(value)) throw new Error(`${label} must be an object of metric budgets`);
  const out: PerfMetricValues = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!(PERF_METRICS as readonly string[]).includes(key)) {
      throw new Error(`unknown perf metric in ${label}: ${key} (expected one of ${PERF_METRICS.join(", ")})`);
    }
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
      throw new Error(`invalid perf value ${label}.${key}: ${String(raw)} (expected a finite number >= 0)`);
    }
    out[key as PerfMetricName] = raw;
  }
  return out;
}

/** Validate untrusted route-metric records (e.g. parsed CLI JSON), fail-closed. */
export function parseRouteMetrics(value: unknown, label = "route metrics"): RouteMetrics[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be a JSON array of per-route metric records`);
  const seen = new Set<string>();
  return value.map((entry, index) => {
    if (!isRecord(entry)) throw new Error(`${label}[${index}] must be an object`);
    const { route, ...rest } = entry;
    if (typeof route !== "string" || route.trim().length === 0) {
      throw new Error(`${label}[${index}] requires a non-empty route string`);
    }
    if (seen.has(route)) throw new Error(`duplicate route in ${label}: ${route}`);
    seen.add(route);
    return { route, ...checkedMetricValues(rest, `${label}[${index}] (${route})`) };
  });
}

/** Validate an untrusted policy value (e.g. parsed CLI JSON), fail-closed. */
export function parsePerfBudgetPolicy(value: unknown): PerfBudgetPolicy {
  if (!isRecord(value)) throw new Error("perf budget policy must be a JSON object");
  for (const key of Object.keys(value)) {
    if (!POLICY_KEYS.has(key)) throw new Error(`unknown perf budget policy key: ${key}`);
  }
  const policy = value as PerfBudgetPolicy;
  normalizePolicy(policy, true);
  return policy;
}

interface NormalizedPolicy {
  defaults: PerfMetricValues;
  routes: Record<string, PerfMetricValues>;
  requiredMetrics: PerfMetricName[];
  enableAbsolute: boolean;
  enableRegression: boolean | null;
  regressionTolerancePct: number;
  regressionToleranceAbs: PerfMetricValues;
}

function normalizePolicy(policy: PerfBudgetPolicy, hasBaseline: boolean): NormalizedPolicy {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) throw new Error("perf budget policy must be an object");
  for (const key of Object.keys(policy)) {
    if (!POLICY_KEYS.has(key)) throw new Error(`unknown perf budget policy key: ${key}`);
  }
  const defaults = policy.defaults === undefined ? {} : checkedMetricValues(policy.defaults, "defaults");
  const routes: Record<string, PerfMetricValues> = {};
  if (policy.routes !== undefined) {
    if (!isRecord(policy.routes)) throw new Error("perf budget routes must be an object keyed by route");
    for (const [route, values] of Object.entries(policy.routes)) {
      if (route.trim().length === 0) throw new Error("perf budget route key must be non-empty");
      routes[route] = checkedMetricValues(values, `routes[${JSON.stringify(route)}]`);
    }
  }
  const requiredMetrics = policy.requiredMetrics ?? [];
  if (!Array.isArray(requiredMetrics)) throw new Error("requiredMetrics must be an array of metric names");
  for (const metric of requiredMetrics) {
    if (!(PERF_METRICS as readonly string[]).includes(metric)) {
      throw new Error(`unknown required perf metric: ${String(metric)}`);
    }
  }
  for (const flag of ["enableAbsolute", "enableRegression"] as const) {
    if (policy[flag] !== undefined && typeof policy[flag] !== "boolean") {
      throw new Error(`perf budget ${flag} must be a boolean`);
    }
  }
  const tolerancePct = policy.regressionTolerancePct ?? 0.1;
  if (typeof tolerancePct !== "number" || !Number.isFinite(tolerancePct) || tolerancePct < 0) {
    throw new Error(`invalid regressionTolerancePct: ${String(policy.regressionTolerancePct)} (expected a finite number >= 0)`);
  }
  const toleranceAbs =
    policy.regressionToleranceAbs === undefined
      ? {}
      : checkedMetricValues(policy.regressionToleranceAbs, "regressionToleranceAbs");
  const enableAbsolute: boolean = policy.enableAbsolute ?? true;
  const enableRegression: boolean | null = policy.enableRegression ?? (hasBaseline ? true : null);
  const hasBudget =
    Object.keys(defaults).length > 0 || Object.values(routes).some((v) => Object.keys(v).length > 0);
  if (enableAbsolute && !hasBudget && requiredMetrics.length === 0) {
    throw new Error(
      "perf budget policy sets no budget (expected defaults and/or per-route budgets, or requiredMetrics)",
    );
  }
  if (!enableAbsolute && enableRegression !== true) {
    throw new Error("perf budget policy enables no gate (enableAbsolute and enableRegression are both off)");
  }
  return {
    defaults,
    routes,
    requiredMetrics: [...new Set(requiredMetrics)],
    enableAbsolute,
    enableRegression,
    regressionTolerancePct: tolerancePct,
    regressionToleranceAbs: toleranceAbs,
  };
}

function fmt(metric: PerfMetricName, value: number): string {
  return metric === "cls" ? value.toFixed(3) : `${Math.round(value)}ms`;
}

export interface EvaluatePerfOptions {
  baseline?: RouteMetrics[];
}

export function evaluatePerfBudget(
  current: RouteMetrics[],
  policy: PerfBudgetPolicy,
  options: EvaluatePerfOptions = {},
): PerfBudgetReport {
  const records = parseRouteMetrics(current, "current route metrics");
  const baselineRecords =
    options.baseline === undefined ? undefined : parseRouteMetrics(options.baseline, "baseline route metrics");
  const normalized = normalizePolicy(policy, baselineRecords !== undefined);
  const regressionEnabled = normalized.enableRegression === true && baselineRecords !== undefined;
  if (normalized.enableRegression === true && baselineRecords === undefined) {
    throw new Error("perf regression gate is enabled but no baseline was provided");
  }
  if (!normalized.enableAbsolute && !regressionEnabled) {
    throw new Error("perf budget policy enables no gate (enableAbsolute and enableRegression are both off)");
  }

  const checks: PerfCheck[] = [];
  const reasons: string[] = [];
  const baselineByRoute = new Map((baselineRecords ?? []).map((r) => [r.route, r]));
  const currentRoutes = new Set(records.map((r) => r.route));
  const newRoutes = baselineRecords ? records.filter((r) => !baselineByRoute.has(r.route)).map((r) => r.route).sort() : [];
  const removedRoutes = baselineRecords
    ? baselineRecords.filter((r) => !currentRoutes.has(r.route)).map((r) => r.route).sort()
    : [];
  const regressionSkipped: string[] = [];

  for (const record of [...records].sort((a, b) => a.route.localeCompare(b.route))) {
    const routeBudgets = normalized.routes[record.route] ?? {};
    for (const metric of PERF_METRICS) {
      const actual = record[metric];
      const budget = routeBudgets[metric] ?? normalized.defaults[metric];
      if (normalized.enableAbsolute && budget !== undefined) {
        if (actual === undefined) {
          const message = `${record.route} ${metric} is missing (budget ${fmt(metric, budget)}); missing is not treated as 0`;
          checks.push({ route: record.route, metric, kind: "absolute", status: "missing", actual: null, budget, baseline: null, delta: null, deltaPct: null, message });
          reasons.push(message);
        } else if (actual > budget) {
          const message = `${record.route} ${metric} ${fmt(metric, actual)} exceeds budget ${fmt(metric, budget)}`;
          checks.push({ route: record.route, metric, kind: "absolute", status: "breach", actual, budget, baseline: null, delta: null, deltaPct: null, message });
          reasons.push(message);
        } else {
          checks.push({
            route: record.route, metric, kind: "absolute", status: "pass", actual, budget, baseline: null, delta: null, deltaPct: null,
            message: `${record.route} ${metric} ${fmt(metric, actual)} within budget ${fmt(metric, budget)}`,
          });
        }
      } else if (normalized.requiredMetrics.includes(metric) && actual === undefined) {
        const message = `${record.route} ${metric} is missing (required metric); missing is not treated as 0`;
        checks.push({ route: record.route, metric, kind: "required", status: "missing", actual: null, budget: null, baseline: null, delta: null, deltaPct: null, message });
        reasons.push(message);
      }

      if (regressionEnabled) {
        const base = baselineByRoute.get(record.route);
        if (base && actual !== undefined) {
          const baselineValue = base[metric];
          if (baselineValue === undefined) {
            regressionSkipped.push(`${record.route} ${metric} (absent in baseline)`);
          } else {
            const delta = actual - baselineValue;
            const deltaPct = baselineValue === 0 ? null : delta / baselineValue;
            const absFloor = normalized.regressionToleranceAbs[metric];
            const overPct = deltaPct === null ? delta > 0 : deltaPct > normalized.regressionTolerancePct;
            const overAbs = absFloor === undefined ? true : delta > absFloor;
            const status: PerfCheckStatus =
              delta < 0 ? "improvement" : delta === 0 ? "unchanged" : overPct && overAbs ? "regression" : "pass";
            const pctText = deltaPct === null ? "from a 0 baseline" : `${delta >= 0 ? "+" : ""}${(deltaPct * 100).toFixed(1)}%`;
            const message =
              status === "regression"
                ? `${record.route} ${metric} regressed ${fmt(metric, baselineValue)} -> ${fmt(metric, actual)} (${pctText}, tolerance ${(normalized.regressionTolerancePct * 100).toFixed(1)}%${absFloor === undefined ? "" : ` and ${fmt(metric, absFloor)} absolute`})`
                : status === "improvement"
                  ? `${record.route} ${metric} improved ${fmt(metric, baselineValue)} -> ${fmt(metric, actual)} (${pctText})`
                  : `${record.route} ${metric} ${fmt(metric, baselineValue)} -> ${fmt(metric, actual)} (${pctText}) within regression tolerance`;
            checks.push({ route: record.route, metric, kind: "regression", status, actual, budget: null, baseline: baselineValue, delta, deltaPct, message });
            if (status === "regression") reasons.push(message);
          }
        }
      }
    }
  }

  const named = (status: PerfCheckStatus) =>
    checks.filter((c) => c.status === status).map((c) => `${c.route} ${c.metric}`);
  const breaches = named("breach");
  const missing = named("missing");
  const regressions = named("regression");
  const verdict = breaches.length + missing.length + regressions.length > 0 ? "fail" : "pass";

  return {
    verdict,
    routesEvaluated: records.length,
    absoluteEnabled: normalized.enableAbsolute,
    regressionEnabled,
    checks,
    breaches,
    missing,
    regressions,
    improvements: named("improvement"),
    newRoutes,
    removedRoutes,
    regressionSkipped: regressionSkipped.sort(),
    reasons,
  };
}

/** CI gate semantics: any breach, missing metric, or regression fails. */
export function perfBudgetGateExitCode(report: PerfBudgetReport): 0 | 1 {
  return report.verdict === "fail" ? 1 : 0;
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function renderPerfBudgetMarkdown(report: PerfBudgetReport, meta: ReportMeta): string {
  const lines: string[] = [
    `# Performance budget report — ${meta.suite}`,
    "",
    `Generated: ${meta.generatedAt}`,
    `Verdict: ${report.verdict} · routes evaluated: ${report.routesEvaluated} · absolute gate: ${report.absoluteEnabled ? "on" : "off"} · regression gate: ${report.regressionEnabled ? "on" : "off"}`,
    "",
    "| route | metric | kind | status | actual | budget | baseline | delta |",
    "| --- | --- | --- | --- | ---: | ---: | ---: | ---: |",
    ...report.checks.map(
      (c) =>
        `| ${escapeCell(c.route)} | ${c.metric} | ${c.kind} | ${c.status} | ${c.actual === null ? "missing" : fmt(c.metric, c.actual)} | ${c.budget === null ? "-" : fmt(c.metric, c.budget)} | ${c.baseline === null ? "-" : fmt(c.metric, c.baseline)} | ${c.delta === null ? "-" : `${c.delta >= 0 ? "+" : "-"}${fmt(c.metric, Math.abs(c.delta))}`} |`,
    ),
    "",
  ];
  if (report.improvements.length > 0) lines.push(`Improvements vs baseline: ${report.improvements.join(", ")}`, "");
  if (report.newRoutes.length > 0) lines.push(`New routes (no baseline): ${report.newRoutes.join(", ")}`, "");
  if (report.removedRoutes.length > 0) lines.push(`Removed routes (baseline only): ${report.removedRoutes.join(", ")}`, "");
  if (report.regressionSkipped.length > 0) {
    lines.push(`Regression skipped: ${report.regressionSkipped.join(", ")}`, "");
  }
  if (report.reasons.length === 0) {
    lines.push("All routes within their performance budgets.", "");
  } else {
    lines.push("## Failures", "", ...report.reasons.map((r) => `- ${escapeCell(r)}`), "");
  }
  lines.push(
    "Metrics are caller-recorded inputs; this harness does not collect web vitals itself.",
    "A missing budgeted metric fails by name and is never treated as 0. Exactly at budget passes.",
    "",
  );
  return lines.join("\n");
}

export function renderPerfBudgetJson(report: PerfBudgetReport, meta: ReportMeta): string {
  return `${JSON.stringify({ suite: meta.suite, generatedAt: meta.generatedAt, perfBudget: report }, null, 2)}\n`;
}
