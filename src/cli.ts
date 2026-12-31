import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { analyzeRuns, gateExitCode } from "./flake.js";
import { generateCases, type PageSnapshot } from "./generate.js";
import { parsePlaywrightJsonReport, playwrightReportStartTime } from "./playwrightJson.js";
import { renderFlakeReportJson, renderFlakeReportMarkdown } from "./report.js";
import { aggregateShardReports, historicalDurations, planShards, type ShardTestInput } from "./shard.js";
import {
  renderDiffCoverageJunitXml,
  renderFlakeJunitXml,
  renderMergedShardJunitXml,
  renderPerfBudgetJunitXml,
} from "./junit.js";
import { buildImpactIndex, selectAffectedTests, type SourceFile } from "./impact.js";
import {
  clusterFailures,
  clusterIdsByTestId,
  renderClusterReportJson,
  renderClusterReportMarkdown,
  type ClusterSource,
  type FailureClusterReport,
} from "./cluster.js";
import {
  evaluateFlakeBudget,
  flakeBudgetGateExitCode,
  parseFlakeBudgetPolicy,
  type FlakeBudgetPolicy,
  type FlakeBudgetReport,
} from "./flakeBudget.js";
import {
  evaluatePerfBudget,
  parsePerfBudgetPolicy,
  parseRouteMetrics,
  perfBudgetGateExitCode,
  renderPerfBudgetJson,
  renderPerfBudgetMarkdown,
  type PerfBudgetReport,
  type RouteMetrics,
} from "./perfBudget.js";
import {
  accessibilityGateExitCode,
  evaluateAccessibilityGate,
  parseAccessibilityPolicy,
  parseRouteAudits,
  renderAccessibilityJson,
  renderAccessibilityMarkdown,
  type AccessibilityReport,
  type RouteAudit,
} from "./accessibility.js";
import {
  evaluateVisualRegression,
  parseSnapshotComparisons,
  parseVisualRegressionPolicy,
  renderVisualRegressionJson,
  renderVisualRegressionMarkdown,
  visualRegressionGateExitCode,
  type SnapshotComparison,
  type VisualRegressionReport,
} from "./visualRegression.js";
import {
  diffCoverageGateExitCode,
  evaluateDiffCoverage,
  parseChangedFileCoverage,
  parseDiffCoveragePolicy,
  parseImpactCoverageContext,
  renderDiffCoverageJson,
  renderDiffCoverageMarkdown,
  type ChangedFileCoverage,
  type DiffCoverageReport,
  type ImpactCoverageContext,
} from "./diffCoverage.js";

function flagValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

/** --junit <path>: present-but-valueless is a named error, never a silent skip. */
function junitPath(argv: string[]): string | undefined {
  if (!argv.includes("--junit")) return undefined;
  const value = flagValue(argv, "--junit");
  if (!value || value.startsWith("--")) throw new Error("--junit requires a <path> argument");
  return value;
}

/**
 * --flake-budget <policy.json | '{"maxSuiteFlakeRate":0.1}'>: present-but-
 * valueless or malformed is a named error, never a silent skip. The value
 * is a path to a JSON policy file, or inline JSON starting with "{".
 */
async function flakeBudgetPolicy(argv: string[]): Promise<FlakeBudgetPolicy | undefined> {
  if (!argv.includes("--flake-budget")) return undefined;
  const value = flagValue(argv, "--flake-budget");
  if (!value || value.startsWith("--")) {
    throw new Error("--flake-budget requires a <policy.json path or inline JSON> argument");
  }
  let raw: string;
  if (value.trimStart().startsWith("{")) {
    raw = value;
  } else {
    try {
      raw = await readFile(value, "utf8");
    } catch {
      throw new Error(`--flake-budget policy file not readable: ${value}`);
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`--flake-budget policy is not valid JSON: ${value}`);
  }
  return parseFlakeBudgetPolicy(parsed);
}


async function readJsonFlagFile(argv: string[], name: string, label: string): Promise<unknown> {
  const value = flagValue(argv, name);
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a <${label}> argument`);
  let raw: string;
  if (value.trimStart().startsWith("{") || value.trimStart().startsWith("[")) {
    raw = value;
  } else {
    try {
      raw = await readFile(value, "utf8");
    } catch {
      throw new Error(`${name} file not readable: ${value}`);
    }
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`${name} is not valid JSON: ${value}`);
  }
}

/**
 * --perf-metrics <metrics.json> --perf-budget <policy.json|inline>
 * [--perf-baseline <baseline.json>]: all-or-named-error. Supplying any
 * perf flag without metrics+budget is rejected, never silently skipped.
 */
async function perfBudgetFromFlags(argv: string[]): Promise<PerfBudgetReport | undefined> {
  const hasAny = ["--perf-metrics", "--perf-budget", "--perf-baseline"].some((f) => argv.includes(f));
  if (!hasAny) return undefined;
  if (!argv.includes("--perf-metrics") || !argv.includes("--perf-budget")) {
    throw new Error("--perf-metrics and --perf-budget must be supplied together");
  }
  const metrics = parseRouteMetrics(
    await readJsonFlagFile(argv, "--perf-metrics", "metrics.json path or inline JSON array"),
    "perf metrics",
  );
  const policy = parsePerfBudgetPolicy(
    await readJsonFlagFile(argv, "--perf-budget", "policy.json path or inline JSON"),
  );
  const baseline: RouteMetrics[] | undefined = argv.includes("--perf-baseline")
    ? parseRouteMetrics(
        await readJsonFlagFile(argv, "--perf-baseline", "baseline.json path or inline JSON array"),
        "perf baseline",
      )
    : undefined;
  return evaluatePerfBudget(metrics, policy, baseline ? { baseline } : {});
}

async function writeTextOut(outPath: string, content: string): Promise<void> {
  const outDir = outPath.includes("/") ? outPath.slice(0, outPath.lastIndexOf("/")) : ".";
  await mkdir(outDir, { recursive: true });
  await writeFile(outPath, content);
}

export interface FlakeCliResult {
  exitCode: number;
  reportMarkdownPath: string;
  reportJsonPath: string;
  quarantined: string[];
  stableFailures: string[];
  junitPath?: string;
  flakeBudget?: FlakeBudgetReport;
  perfBudget?: PerfBudgetReport;
}

export async function runFlakeCli(argv: string[]): Promise<FlakeCliResult> {
  const runsDir = flagValue(argv, "--runs-dir");
  const outDir = flagValue(argv, "--out") ?? "reports";
  const thresholdRaw = flagValue(argv, "--threshold");
  const threshold = thresholdRaw === undefined ? 0.1 : Number(thresholdRaw);
  if (!runsDir) throw new Error("flake requires --runs-dir <dir of Playwright JSON reports>");
  const files = (await readdir(runsDir)).filter((f) => f.endsWith(".json")).sort();
  if (files.length === 0) throw new Error(`no .json run reports in ${runsDir}`);
  const runs = [];
  for (const file of files) {
    const parsed: unknown = JSON.parse(await readFile(join(runsDir, file), "utf8"));
    runs.push(parsePlaywrightJsonReport(parsed));
  }
  const analysis = analyzeRuns(runs, { threshold });
  const policy = await flakeBudgetPolicy(argv);
  const budget = policy ? evaluateFlakeBudget(analysis, policy) : undefined;
  const perf = await perfBudgetFromFlags(argv);
  const meta = { suite: flagValue(argv, "--suite") ?? "agentic-qa-harness", generatedAt: new Date().toISOString() };
  await mkdir(outDir, { recursive: true });
  const reportMarkdownPath = join(outDir, "flake-report.md");
  const reportJsonPath = join(outDir, "flake-report.json");
  await writeFile(reportMarkdownPath, renderFlakeReportMarkdown(analysis, meta, undefined, budget, perf));
  await writeFile(reportJsonPath, renderFlakeReportJson(analysis, meta, undefined, budget, perf));
  const junit = junitPath(argv);
  if (junit) {
    const durationsMs: Record<string, number> = {};
    for (const run of runs) {
      for (const result of run) {
        if (typeof result.durationMs === "number" && Number.isFinite(result.durationMs) && result.durationMs >= 0) {
          durationsMs[result.testId] = (durationsMs[result.testId] ?? 0) + result.durationMs;
        }
      }
    }
    await writeTextOut(junit, renderFlakeJunitXml(analysis, meta, undefined, { durationsMs }));
  }
  return {
    // Composition order is pinned: flake gate, flake budget, perf
    // budget. All three are always evaluated and reported; the exit
    // code is 1 if any of them fails.
    exitCode:
      argv.includes("--no-gate")
        ? 0
        : gateExitCode(analysis) === 1 ||
            (budget ? flakeBudgetGateExitCode(budget) : 0) === 1 ||
            (perf ? perfBudgetGateExitCode(perf) : 0) === 1
          ? 1
          : 0,
    reportMarkdownPath,
    reportJsonPath,
    quarantined: analysis.quarantined.map((t) => t.testId),
    stableFailures: analysis.stableFailures.map((t) => t.testId),
    ...(junit ? { junitPath: junit } : {}),
    ...(budget ? { flakeBudget: budget } : {}),
    ...(perf ? { perfBudget: perf } : {}),
  };
}

export interface PerfCliResult {
  exitCode: number;
  reportMarkdownPath: string;
  reportJsonPath: string;
  junitPath?: string;
  perfBudget: PerfBudgetReport;
}

/**
 * perf --perf-metrics <metrics.json> --perf-budget <policy>
 *      [--perf-baseline <baseline.json>] [--out <dir>] [--junit <path>]
 *      [--suite name] [--no-gate]
 *
 * Standalone web-vitals budget gate over caller-recorded metrics.
 * The same flags on `flake` compose with the flake gates instead.
 */
export async function runPerfCli(argv: string[]): Promise<PerfCliResult> {
  const perf = await perfBudgetFromFlags(argv);
  if (!perf) throw new Error("perf requires --perf-metrics <metrics.json> and --perf-budget <policy>");
  const meta = { suite: flagValue(argv, "--suite") ?? "agentic-qa-harness", generatedAt: new Date().toISOString() };
  const outDir = flagValue(argv, "--out") ?? "reports";
  await mkdir(outDir, { recursive: true });
  const reportMarkdownPath = join(outDir, "perf-report.md");
  const reportJsonPath = join(outDir, "perf-report.json");
  await writeFile(reportMarkdownPath, renderPerfBudgetMarkdown(perf, meta));
  await writeFile(reportJsonPath, renderPerfBudgetJson(perf, meta));
  const junit = junitPath(argv);
  if (junit) await writeTextOut(junit, renderPerfBudgetJunitXml(perf, meta));
  return {
    exitCode: argv.includes("--no-gate") ? 0 : perfBudgetGateExitCode(perf),
    reportMarkdownPath,
    reportJsonPath,
    ...(junit ? { junitPath: junit } : {}),
    perfBudget: perf,
  };
}


/**
 * --a11y-audits <audits.json> --a11y-policy <policy.json|inline>
 * [--a11y-baseline <baseline.json>]: all-or-named-error, same shape
 * as the perf flags. Allowlist expiry is judged at CLI run time.
 */
async function accessibilityFromFlags(argv: string[]): Promise<AccessibilityReport | undefined> {
  const hasAny = ["--a11y-audits", "--a11y-policy", "--a11y-baseline"].some((f) => argv.includes(f));
  if (!hasAny) return undefined;
  if (!argv.includes("--a11y-audits") || !argv.includes("--a11y-policy")) {
    throw new Error("--a11y-audits and --a11y-policy must be supplied together");
  }
  const audits = parseRouteAudits(
    await readJsonFlagFile(argv, "--a11y-audits", "audits.json path or inline JSON array"),
    "a11y audits",
  );
  const policy = parseAccessibilityPolicy(
    await readJsonFlagFile(argv, "--a11y-policy", "policy.json path or inline JSON"),
  );
  const baseline: RouteAudit[] | undefined = argv.includes("--a11y-baseline")
    ? parseRouteAudits(
        await readJsonFlagFile(argv, "--a11y-baseline", "baseline.json path or inline JSON array"),
        "a11y baseline",
      )
    : undefined;
  return evaluateAccessibilityGate(audits, policy, {
    now: new Date().toISOString(),
    ...(baseline ? { baseline } : {}),
  });
}

export interface AccessibilityCliResult {
  exitCode: number;
  reportMarkdownPath: string;
  reportJsonPath: string;
  accessibility: AccessibilityReport;
}

/**
 * a11y --a11y-audits <audits.json> --a11y-policy <policy>
 *      [--a11y-baseline <baseline.json>] [--out <dir>]
 *      [--suite name] [--no-gate]
 *
 * Standalone WCAG audit gate over caller-recorded per-route results
 * (axe-core via parseAxeAudit, or the audit JSON shape directly).
 */
export async function runAccessibilityCli(argv: string[]): Promise<AccessibilityCliResult> {
  const accessibility = await accessibilityFromFlags(argv);
  if (!accessibility) throw new Error("a11y requires --a11y-audits <audits.json> and --a11y-policy <policy>");
  const meta = { suite: flagValue(argv, "--suite") ?? "agentic-qa-harness", generatedAt: new Date().toISOString() };
  const outDir = flagValue(argv, "--out") ?? "reports";
  await mkdir(outDir, { recursive: true });
  const reportMarkdownPath = join(outDir, "a11y-report.md");
  const reportJsonPath = join(outDir, "a11y-report.json");
  await writeFile(reportMarkdownPath, renderAccessibilityMarkdown(accessibility, meta));
  await writeFile(reportJsonPath, renderAccessibilityJson(accessibility, meta));
  return {
    exitCode: argv.includes("--no-gate") ? 0 : accessibilityGateExitCode(accessibility),
    reportMarkdownPath,
    reportJsonPath,
    accessibility,
  };
}

/**
 * --visual-comparisons <comparisons.json> --visual-policy <policy.json|inline>
 * [--visual-previous <previous.json>]: all-or-named-error, same shape
 * as the perf/a11y flags. Allowlist expiry is judged at CLI run time.
 */
async function visualFromFlags(argv: string[]): Promise<VisualRegressionReport | undefined> {
  const hasAny = ["--visual-comparisons", "--visual-policy", "--visual-previous"].some((f) => argv.includes(f));
  if (!hasAny) return undefined;
  if (!argv.includes("--visual-comparisons") || !argv.includes("--visual-policy")) {
    throw new Error("--visual-comparisons and --visual-policy must be supplied together");
  }
  const comparisons = parseSnapshotComparisons(
    await readJsonFlagFile(argv, "--visual-comparisons", "comparisons.json path or inline JSON array"),
    "visual comparisons",
  );
  const policy = parseVisualRegressionPolicy(
    await readJsonFlagFile(argv, "--visual-policy", "policy.json path or inline JSON"),
  );
  const previous: SnapshotComparison[] | undefined = argv.includes("--visual-previous")
    ? parseSnapshotComparisons(
        await readJsonFlagFile(argv, "--visual-previous", "previous.json path or inline JSON array"),
        "visual previous",
      )
    : undefined;
  return evaluateVisualRegression(comparisons, policy, {
    now: new Date().toISOString(),
    ...(previous ? { previous } : {}),
  });
}

export interface VisualCliResult {
  exitCode: number;
  reportMarkdownPath: string;
  reportJsonPath: string;
  visual: VisualRegressionReport;
}

/**
 * visual --visual-comparisons <comparisons.json> --visual-policy <policy>
 *        [--visual-previous <previous.json>] [--out <dir>]
 *        [--suite name] [--no-gate]
 *
 * Standalone visual regression gate over caller-recorded screenshot
 * comparisons (Playwright/pixelmatch diff counts, or compareRgbaPixels
 * over decoded buffers).
 */
export async function runVisualCli(argv: string[]): Promise<VisualCliResult> {
  const visual = await visualFromFlags(argv);
  if (!visual) throw new Error("visual requires --visual-comparisons <comparisons.json> and --visual-policy <policy>");
  const meta = { suite: flagValue(argv, "--suite") ?? "agentic-qa-harness", generatedAt: new Date().toISOString() };
  const outDir = flagValue(argv, "--out") ?? "reports";
  await mkdir(outDir, { recursive: true });
  const reportMarkdownPath = join(outDir, "visual-report.md");
  const reportJsonPath = join(outDir, "visual-report.json");
  await writeFile(reportMarkdownPath, renderVisualRegressionMarkdown(visual, meta));
  await writeFile(reportJsonPath, renderVisualRegressionJson(visual, meta));
  return {
    exitCode: argv.includes("--no-gate") ? 0 : visualRegressionGateExitCode(visual),
    reportMarkdownPath,
    reportJsonPath,
    visual,
  };
}

/**
 * --coverage-files <files.json> --coverage-policy <policy.json|inline>
 * [--coverage-impact <impact.json>]: all-or-named-error, same shape as
 * the perf/a11y/visual flags. Exclusion expiry is judged at CLI run time.
 */
async function diffCoverageFromFlags(argv: string[]): Promise<DiffCoverageReport | undefined> {
  const hasAny = ["--coverage-files", "--coverage-policy", "--coverage-impact"].some((f) => argv.includes(f));
  if (!hasAny) return undefined;
  if (!argv.includes("--coverage-files") || !argv.includes("--coverage-policy")) {
    throw new Error("--coverage-files and --coverage-policy must be supplied together");
  }
  const files: ChangedFileCoverage[] = parseChangedFileCoverage(
    await readJsonFlagFile(argv, "--coverage-files", "files.json path or inline JSON array"),
    "coverage files",
  );
  const policy = parseDiffCoveragePolicy(
    await readJsonFlagFile(argv, "--coverage-policy", "policy.json path or inline JSON"),
  );
  const impact: ImpactCoverageContext | undefined = argv.includes("--coverage-impact")
    ? parseImpactCoverageContext(
        await readJsonFlagFile(argv, "--coverage-impact", "impact.json path or inline JSON"),
        "coverage impact",
      )
    : undefined;
  return evaluateDiffCoverage(files, policy, {
    now: new Date().toISOString(),
    ...(impact ? { impact } : {}),
  });
}

export interface DiffCoverageCliResult {
  exitCode: number;
  reportMarkdownPath: string;
  reportJsonPath: string;
  diffCoverage: DiffCoverageReport;
  junitPath?: string;
}

/**
 * coverage --coverage-files <files.json> --coverage-policy <policy>
 *          [--coverage-impact <impact.json>] [--out <dir>]
 *          [--suite name] [--junit <path>] [--no-gate]
 *
 * Standalone diff-coverage gate over caller-recorded per-file line
 * coverage: changed lines checked against executed lines, unknown
 * coverage named instead of assumed covered.
 */
export async function runDiffCoverageCli(argv: string[]): Promise<DiffCoverageCliResult> {
  const diffCoverage = await diffCoverageFromFlags(argv);
  if (!diffCoverage) {
    throw new Error("coverage requires --coverage-files <files.json> and --coverage-policy <policy>");
  }
  const meta = { suite: flagValue(argv, "--suite") ?? "agentic-qa-harness", generatedAt: new Date().toISOString() };
  const outDir = flagValue(argv, "--out") ?? "reports";
  await mkdir(outDir, { recursive: true });
  const reportMarkdownPath = join(outDir, "coverage-report.md");
  const reportJsonPath = join(outDir, "coverage-report.json");
  await writeFile(reportMarkdownPath, renderDiffCoverageMarkdown(diffCoverage, meta));
  await writeFile(reportJsonPath, renderDiffCoverageJson(diffCoverage, meta));
  const junit = junitPath(argv);
  if (junit) await writeTextOut(junit, renderDiffCoverageJunitXml(diffCoverage, meta));
  return {
    exitCode: argv.includes("--no-gate") ? 0 : diffCoverageGateExitCode(diffCoverage),
    reportMarkdownPath,
    reportJsonPath,
    diffCoverage,
    ...(junit ? { junitPath: junit } : {}),
  };
}

export async function runGenerateCli(argv: string[]): Promise<{ exitCode: number; accepted: number; rejected: number }> {
  const snapshotPath = flagValue(argv, "--snapshot");
  const outPath = flagValue(argv, "--out") ?? "reports/candidates.json";
  if (!snapshotPath) throw new Error("generate requires --snapshot <page-snapshot.json>");
  const snapshot = JSON.parse(await readFile(snapshotPath, "utf8")) as PageSnapshot;
  const result = await generateCases(snapshot, { mode: "template" });
  const outDir = outPath.includes("/") ? outPath.slice(0, outPath.lastIndexOf("/")) : ".";
  await mkdir(outDir, { recursive: true });
  await writeFile(outPath, `${JSON.stringify(result, null, 2)}\n`);
  return { exitCode: 0, accepted: result.accepted.length, rejected: result.rejected.length };
}


async function readPlaywrightDir(dir: string) {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".json")).sort();
  if (files.length === 0) throw new Error(`no .json reports in ${dir}`);
  const runs = [];
  for (const file of files) {
    runs.push(parsePlaywrightJsonReport(JSON.parse(await readFile(join(dir, file), "utf8")) as unknown));
  }
  return runs;
}

async function writeJsonOut(outPath: string, value: unknown): Promise<void> {
  const outDir = outPath.includes("/") ? outPath.slice(0, outPath.lastIndexOf("/")) : ".";
  await mkdir(outDir, { recursive: true });
  await writeFile(outPath, `${JSON.stringify(value, null, 2)}\n`);
}

/** shard --shards <n> (--tests <tests.json> | --history-dir <dir>) [--out plan.json] */
export async function runShardCli(argv: string[]): Promise<{ exitCode: number; outPath: string; imbalanceMs: number }> {
  const shardsRaw = flagValue(argv, "--shards");
  const shardCount = shardsRaw === undefined ? NaN : Number(shardsRaw);
  if (!Number.isInteger(shardCount) || shardCount < 1) {
    throw new Error("shard requires --shards <positive integer>");
  }
  const testsPath = flagValue(argv, "--tests");
  const historyDir = flagValue(argv, "--history-dir");
  let tests: ShardTestInput[];
  if (testsPath) {
    tests = JSON.parse(await readFile(testsPath, "utf8")) as ShardTestInput[];
  } else if (historyDir) {
    tests = historicalDurations(await readPlaywrightDir(historyDir));
  } else {
    throw new Error("shard requires --tests <tests.json> or --history-dir <dir of Playwright JSON reports>");
  }
  const plan = planShards(tests, shardCount);
  const outPath = flagValue(argv, "--out") ?? "reports/shard-plan.json";
  await writeJsonOut(outPath, plan);
  return { exitCode: 0, outPath, imbalanceMs: plan.imbalanceMs };
}

/** merge --shards-dir <dir of per-shard Playwright JSON> [--out merged.json] [--junit junit.xml] [--suite name] [--flake-budget policy] [--threshold 0.1] [--no-gate] */
export async function runMergeCli(
  argv: string[],
): Promise<{
  exitCode: number;
  outPath: string;
  verdict: string;
  conflicts: string[];
  junitPath?: string;
  flakeBudget?: FlakeBudgetReport;
}> {
  const shardsDir = flagValue(argv, "--shards-dir") ?? flagValue(argv, "--merge");
  if (!shardsDir) throw new Error("merge requires --shards-dir <dir of per-shard Playwright JSON reports>");
  const shardReports = await readPlaywrightDir(shardsDir);
  const merged = aggregateShardReports(shardReports);
  // Budget is judged on the merged picture: each shard report is one
  // observation round, minRuns 1 because a correctly sharded test is
  // observed exactly once; cross-shard duplicates are the flakes.
  const policy = await flakeBudgetPolicy(argv);
  const thresholdRaw = flagValue(argv, "--threshold");
  const budget = policy
    ? evaluateFlakeBudget(
        analyzeRuns(shardReports, { threshold: thresholdRaw === undefined ? 0.1 : Number(thresholdRaw), minRuns: 1 }),
        policy,
      )
    : undefined;
  const outPath = flagValue(argv, "--out") ?? "reports/merged-shards.json";
  await writeJsonOut(outPath, budget ? { ...merged, flakeBudget: budget } : merged);
  const junit = junitPath(argv);
  if (junit) {
    const meta = { suite: flagValue(argv, "--suite") ?? "agentic-qa-harness", generatedAt: new Date().toISOString() };
    await writeTextOut(junit, renderMergedShardJunitXml(merged, meta));
  }
  return {
    exitCode:
      argv.includes("--no-gate")
        ? 0
        : merged.verdict === "fail" || (budget ? flakeBudgetGateExitCode(budget) : 0) === 1
          ? 1
          : 0,
    outPath,
    verdict: merged.verdict,
    conflicts: merged.conflicts.map((c) => c.testId),
    ...(junit ? { junitPath: junit } : {}),
    ...(budget ? { flakeBudget: budget } : {}),
  };
}


async function readClusterDir(dir: string, kind: "run" | "shard"): Promise<ClusterSource[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".json")).sort();
  if (files.length === 0) throw new Error(`no .json reports in ${dir}`);
  const sources: ClusterSource[] = [];
  for (const file of files) {
    const parsed: unknown = JSON.parse(await readFile(join(dir, file), "utf8"));
    const timestamp = playwrightReportStartTime(parsed);
    sources.push({
      id: `${kind}:${file}`,
      kind,
      ...(timestamp === undefined ? {} : { timestamp }),
      results: parsePlaywrightJsonReport(parsed),
    });
  }
  return sources;
}

function requiredFlagValue(argv: string[], name: string): string | undefined {
  if (!argv.includes(name)) return undefined;
  const value = flagValue(argv, name);
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value argument`);
  return value;
}

export interface ClusterCliResult {
  exitCode: number;
  reportMarkdownPath: string;
  reportJsonPath: string;
  totalFailures: number;
  totalClusters: number;
  /** Cluster ids largest-first, matching the report order. */
  clusterIds: string[];
  junitPath?: string;
  report: FailureClusterReport;
}

/**
 * cluster [--runs-dir <dir>] [--shards-dir <dir>] [--out <dir>]
 *         [--quarantine t1,t2] [--threshold 0.1] [--suite name]
 *         [--junit junit.xml]
 *
 * Groups failures from repeated runs and/or per-shard Playwright JSON
 * reports by normalized error signature. With --runs-dir the flake
 * quarantine set is computed from those runs and unioned with any
 * explicit --quarantine list, so each cluster names its overlap.
 * Clustering is a report, not a gate: exit code is 0 even when
 * clusters exist (the flake/merge gates own pass/fail). --junit
 * emits the flake verdict export for runs-only input and the
 * per-shard export for shards-only input, both carrying clusterId
 * properties on failing testcases; combining both dirs with --junit
 * is ambiguous and rejected by name.
 */
export async function runClusterCli(argv: string[]): Promise<ClusterCliResult> {
  const runsDir = requiredFlagValue(argv, "--runs-dir");
  const shardsDir = requiredFlagValue(argv, "--shards-dir");
  if (!runsDir && !shardsDir) {
    throw new Error("cluster requires --runs-dir <dir> and/or --shards-dir <dir of Playwright JSON reports>");
  }
  const junit = junitPath(argv);
  if (junit && runsDir && shardsDir) {
    throw new Error("--junit with both --runs-dir and --shards-dir is ambiguous; run cluster once per input shape");
  }
  const runSources = runsDir ? await readClusterDir(runsDir, "run") : [];
  const shardSources = shardsDir ? await readClusterDir(shardsDir, "shard") : [];

  const quarantined = new Set<string>();
  const quarantineRaw = requiredFlagValue(argv, "--quarantine");
  if (quarantineRaw) {
    for (const testId of quarantineRaw.split(",").map((s) => s.trim()).filter(Boolean)) quarantined.add(testId);
  }
  let analysis;
  if (runSources.length > 0) {
    const thresholdRaw = flagValue(argv, "--threshold");
    analysis = analyzeRuns(
      runSources.map((s) => s.results),
      { threshold: thresholdRaw === undefined ? 0.1 : Number(thresholdRaw) },
    );
    for (const test of analysis.quarantined) quarantined.add(test.testId);
  }

  const report = clusterFailures([...runSources, ...shardSources], { quarantinedTestIds: quarantined });
  const meta = { suite: flagValue(argv, "--suite") ?? "agentic-qa-harness", generatedAt: new Date().toISOString() };
  const outDir = flagValue(argv, "--out") ?? "reports";
  await mkdir(outDir, { recursive: true });
  const reportMarkdownPath = join(outDir, "cluster-report.md");
  const reportJsonPath = join(outDir, "cluster-report.json");
  await writeFile(reportMarkdownPath, renderClusterReportMarkdown(report, meta));
  await writeFile(reportJsonPath, renderClusterReportJson(report, meta));
  if (junit && analysis) {
    await writeTextOut(junit, renderFlakeJunitXml(analysis, meta, undefined, { clusterIdsByTestId: clusterIdsByTestId(report) }));
  } else if (junit) {
    const clusterIdByOccurrence: Record<string, string> = {};
    for (const cluster of report.clusters) {
      for (const occurrence of cluster.occurrences) {
        clusterIdByOccurrence[`${occurrence.sourceIndex}:${occurrence.testId}`] = cluster.id;
      }
    }
    const merged = aggregateShardReports(shardSources.map((s) => s.results));
    await writeTextOut(junit, renderMergedShardJunitXml(merged, meta, { clusterIdByOccurrence }));
  }
  return {
    exitCode: 0,
    reportMarkdownPath,
    reportJsonPath,
    totalFailures: report.totalFailures,
    totalClusters: report.totalClusters,
    clusterIds: report.clusters.map((c) => c.id),
    ...(junit ? { junitPath: junit } : {}),
    report,
  };
}

const IMPACT_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];
const IMPACT_SKIP_DIRS = new Set(["node_modules", "dist", ".git", "reports", "test-results"]);

async function collectSourceFiles(root: string, dir = root): Promise<SourceFile[]> {
  const out: SourceFile[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!IMPACT_SKIP_DIRS.has(entry.name)) out.push(...(await collectSourceFiles(root, join(dir, entry.name))));
    } else if (IMPACT_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) {
      const full = join(dir, entry.name);
      out.push({ path: relative(root, full), content: await readFile(full, "utf8") });
    }
  }
  return out;
}

/** impact --changed-files a.ts,b.ts [--root <dir>] [--smoke t1,t2] [--out impact.json] */
export async function runImpactCli(
  argv: string[],
): Promise<{ exitCode: number; outPath: string; mode: string; selected: string[] }> {
  const changedRaw = flagValue(argv, "--changed-files");
  if (changedRaw === undefined) throw new Error("impact requires --changed-files <comma-separated paths>");
  const root = flagValue(argv, "--root") ?? ".";
  const files = await collectSourceFiles(root);
  const index = buildImpactIndex(files);
  const smokeRaw = flagValue(argv, "--smoke");
  const selection = selectAffectedTests(index, changedRaw.split(",").map((p) => p.trim()).filter(Boolean), {
    smokeTests: smokeRaw ? smokeRaw.split(",").map((p) => p.trim()).filter(Boolean) : undefined,
  });
  const outPath = flagValue(argv, "--out") ?? "reports/impact.json";
  await writeJsonOut(outPath, selection);
  return { exitCode: 0, outPath, mode: selection.mode, selected: selection.selected.map((s) => s.test) };
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "flake") {
    const result = await runFlakeCli(rest);
    console.log(`flake report: ${result.reportMarkdownPath}`);
    console.log(`quarantined: ${result.quarantined.length ? result.quarantined.join(", ") : "(none)"}`);
    console.log(`stable failures: ${result.stableFailures.length ? result.stableFailures.join(", ") : "(none)"}`);
    if (result.junitPath) console.log(`junit report: ${result.junitPath}`);
    if (result.flakeBudget) {
      console.log(`flake budget: ${result.flakeBudget.verdict}`);
      for (const reason of result.flakeBudget.reasons) console.log(`  ${reason}`);
    }
    if (result.perfBudget) {
      console.log(`perf budget: ${result.perfBudget.verdict}`);
      for (const reason of result.perfBudget.reasons) console.log(`  ${reason}`);
    }
    return result.exitCode;
  }
  if (command === "perf") {
    const result = await runPerfCli(rest);
    console.log(`perf report: ${result.reportMarkdownPath}`);
    console.log(`perf budget: ${result.perfBudget.verdict}`);
    for (const reason of result.perfBudget.reasons) console.log(`  ${reason}`);
    if (result.perfBudget.improvements.length > 0) {
      console.log(`improvements: ${result.perfBudget.improvements.join(", ")}`);
    }
    if (result.junitPath) console.log(`junit report: ${result.junitPath}`);
    return result.exitCode;
  }
  if (command === "a11y") {
    const result = await runAccessibilityCli(rest);
    console.log(`a11y report: ${result.reportMarkdownPath}`);
    console.log(`accessibility gate: ${result.accessibility.verdict}`);
    for (const reason of result.accessibility.reasons) console.log(`  ${reason}`);
    if (result.accessibility.incomplete.length > 0) {
      console.log(`incomplete, needs manual review: ${result.accessibility.incomplete.join(", ")}`);
    }
    return result.exitCode;
  }
  if (command === "visual") {
    const result = await runVisualCli(rest);
    console.log(`visual report: ${result.reportMarkdownPath}`);
    console.log(`visual regression gate: ${result.visual.verdict}`);
    for (const reason of result.visual.reasons) console.log(`  ${reason}`);
    if (result.visual.allowlisted.length > 0) {
      console.log(`allowlisted: ${result.visual.allowlisted.join(", ")}`);
    }
    return result.exitCode;
  }
  if (command === "coverage") {
    const result = await runDiffCoverageCli(rest);
    console.log(`coverage report: ${result.reportMarkdownPath}`);
    console.log(`diff coverage gate: ${result.diffCoverage.verdict}`);
    for (const reason of result.diffCoverage.reasons) console.log(`  ${reason}`);
    for (const warning of result.diffCoverage.warnings) console.log(`  warning: ${warning}`);
    if (result.junitPath) console.log(`junit report: ${result.junitPath}`);
    return result.exitCode;
  }
  if (command === "generate") {
    const result = await runGenerateCli(rest);
    console.log(`candidates accepted: ${result.accepted}, rejected: ${result.rejected}`);
    return result.exitCode;
  }
  if (command === "shard") {
    const result = await runShardCli(rest);
    console.log(`shard plan: ${result.outPath} (imbalance ${result.imbalanceMs}ms)`);
    return result.exitCode;
  }
  if (command === "merge") {
    const result = await runMergeCli(rest);
    console.log(`merged shard report: ${result.outPath} verdict=${result.verdict}`);
    console.log(`conflicts: ${result.conflicts.length ? result.conflicts.join(", ") : "(none)"}`);
    if (result.junitPath) console.log(`junit report: ${result.junitPath}`);
    if (result.flakeBudget) {
      console.log(`flake budget: ${result.flakeBudget.verdict}`);
      for (const reason of result.flakeBudget.reasons) console.log(`  ${reason}`);
    }
    return result.exitCode;
  }
  if (command === "cluster") {
    const result = await runClusterCli(rest);
    console.log(`cluster report: ${result.reportMarkdownPath}`);
    console.log(`failures: ${result.totalFailures} in ${result.totalClusters} clusters`);
    for (const cluster of result.report.clusters) {
      console.log(
        `  ${cluster.id} size=${cluster.size} tests=${cluster.affectedTestIds.join(",")} first-seen=${cluster.firstSeen.sourceId}`,
      );
    }
    if (result.junitPath) console.log(`junit report: ${result.junitPath}`);
    return result.exitCode;
  }
  if (command === "impact") {
    const result = await runImpactCli(rest);
    console.log(`impact selection: ${result.outPath} mode=${result.mode} selected=${result.selected.length}`);
    return result.exitCode;
  }
  console.error("usage: cli.js <flake|perf|a11y|visual|coverage|generate|shard|merge|impact|cluster> [options]");
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 2;
    },
  );
}
