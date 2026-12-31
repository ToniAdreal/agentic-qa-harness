import type { FlakeAnalysis, TestFlakeStats } from "./flake.js";
import type { GovernanceReport } from "./quarantine.js";
import type { ReportMeta } from "./report.js";
import type { MergedShardReport } from "./shard.js";
import type { PerfBudgetReport } from "./perfBudget.js";
import type { DiffCoverageReport } from "./diffCoverage.js";

/**
 * JUnit XML export (Surefire-shaped subset) for CI-native test reports:
 * GitHub Actions, Jenkins, and GitLab all ingest this dialect.
 *
 * Two renderers, because the harness has two result shapes:
 *
 * - renderFlakeJunitXml renders a multi-run flake *verdict* report, one
 *   testcase per test. The mapping mirrors gateExitCode so the CI
 *   surface and the gate never disagree: a stable failure is a
 *   <failure>, a quarantined flake and an insufficient-data test are
 *   <skipped> (never silently passed, never failed), and a flaky test
 *   at or below the quarantine threshold passes with its flake state
 *   named in testcase properties. Counts reconcile with the JSON
 *   report: tests = summary.totalTests, failures = summary.stableFail,
 *   skipped = summary.quarantined + summary.insufficientData.
 *
 * - renderMergedShardJunitXml renders shard-merged results faithfully,
 *   one testsuite per shard and one testcase per reported occurrence,
 *   so counts reconcile exactly with the merged JSON totals. A
 *   cross-shard flake therefore shows its failing occurrence as a
 *   <failure> (named via properties) even though the merged gate
 *   verdict does not fail on it alone; use the flake export for the
 *   gate-aligned view.
 *
 * When failure-clustering data is provided, failing testcases also
 * carry a `clusterId` property naming their normalized-error cluster.
 * Flake and quarantine state is preserved as named <property> entries
 * rather than being squeezed into pass/fail. All text is sanitized to
 * XML 1.0 legal characters and escaped; control characters from test
 * titles cannot break the document.
 */

export interface FlakeJunitOptions {
  /**
   * Failure-cluster ids per testId (from clusterIdsByTestId in
   * src/cluster.ts). A test that failed in several clusters lists
   * them comma-joined in report order. Emitted as a `clusterId`
   * testcase property on tests with at least one failure, so CI
   * consumers can group failing testcases by root-cause signature.
   */
  clusterIdsByTestId?: Readonly<Record<string, string | readonly string[]>>;
  /**
   * Total observed duration per testId across the analyzed runs, in
   * milliseconds. When provided, testcase/suite/root `time` attributes
   * are emitted (seconds, 3 decimals); when omitted, no time attribute
   * is invented. A testId missing from the map counts as 0.
   */
  durationsMs?: Readonly<Record<string, number>>;
}

/** Strip characters that are illegal in XML 1.0 (keeps tab/LF/CR). */
export function sanitizeXmlChars(text: string): string {
  let out = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0) as number;
    if (
      cp === 0x9 ||
      cp === 0xa ||
      cp === 0xd ||
      (cp >= 0x20 && cp <= 0xd7ff) ||
      (cp >= 0xe000 && cp <= 0xfffd) ||
      (cp >= 0x10000 && cp <= 0x10ffff)
    ) {
      out += ch;
    }
  }
  return out;
}

export function escapeXmlText(text: string): string {
  return sanitizeXmlChars(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r/g, "&#13;");
}

export function escapeXmlAttr(text: string): string {
  return sanitizeXmlChars(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/\t/g, "&#9;")
    .replace(/\n/g, "&#10;")
    .replace(/\r/g, "&#13;");
}

/** Milliseconds to JUnit seconds with millisecond precision. */
function seconds(ms: number): string {
  return (ms / 1000).toFixed(3);
}

function checkedMeta(meta: ReportMeta): { suite: string; timestamp: string } {
  if (!meta || typeof meta.suite !== "string" || meta.suite.trim().length === 0) {
    throw new Error("junit export requires a non-empty suite name");
  }
  const parsed = new Date(meta.generatedAt);
  if (typeof meta.generatedAt !== "string" || Number.isNaN(parsed.getTime())) {
    throw new Error(`junit export requires a valid generatedAt timestamp: ${String(meta.generatedAt)}`);
  }
  return { suite: meta.suite, timestamp: parsed.toISOString() };
}

interface JunitCase {
  classname: string;
  name: string;
  timeMs?: number;
  properties: [string, string][];
  failure?: { message: string; type: string; text: string };
  skippedMessage?: string;
}

interface JunitSuite {
  name: string;
  timestamp: string;
  properties: [string, string][];
  cases: JunitCase[];
}

function renderProperties(properties: [string, string][], indent: string): string[] {
  if (properties.length === 0) return [];
  return [
    `${indent}<properties>`,
    ...properties.map(
      ([name, value]) =>
        `${indent}  <property name="${escapeXmlAttr(name)}" value="${escapeXmlAttr(value)}"/>`,
    ),
    `${indent}</properties>`,
  ];
}

function renderCase(testCase: JunitCase): string[] {
  const time = testCase.timeMs === undefined ? "" : ` time="${seconds(testCase.timeMs)}"`;
  const open = `    <testcase classname="${escapeXmlAttr(testCase.classname)}" name="${escapeXmlAttr(testCase.name)}"${time}`;
  const children: string[] = [...renderProperties(testCase.properties, "      ")];
  if (testCase.failure) {
    children.push(
      `      <failure message="${escapeXmlAttr(testCase.failure.message)}" type="${escapeXmlAttr(testCase.failure.type)}">${escapeXmlText(testCase.failure.text)}</failure>`,
    );
  }
  if (testCase.skippedMessage !== undefined) {
    children.push(`      <skipped message="${escapeXmlAttr(testCase.skippedMessage)}"/>`);
  }
  if (children.length === 0) return [`${open}/>`];
  return [`${open}>`, ...children, "    </testcase>"];
}

function renderDocument(rootName: string, suites: JunitSuite[]): string {
  const suiteLines: string[] = [];
  let totalTests = 0;
  let totalFailures = 0;
  let totalSkipped = 0;
  let totalTimeMs = 0;
  let anyTime = false;
  for (const suite of suites) {
    const failures = suite.cases.filter((c) => c.failure).length;
    const skipped = suite.cases.filter((c) => c.skippedMessage !== undefined).length;
    const suiteTimeMs = suite.cases.reduce((sum, c) => sum + (c.timeMs ?? 0), 0);
    const suiteHasTime = suite.cases.some((c) => c.timeMs !== undefined);
    totalTests += suite.cases.length;
    totalFailures += failures;
    totalSkipped += skipped;
    totalTimeMs += suiteTimeMs;
    anyTime = anyTime || suiteHasTime;
    const time = suiteHasTime ? ` time="${seconds(suiteTimeMs)}"` : "";
    suiteLines.push(
      `  <testsuite name="${escapeXmlAttr(suite.name)}" tests="${suite.cases.length}" failures="${failures}" errors="0" skipped="${skipped}"${time} timestamp="${escapeXmlAttr(suite.timestamp)}">`,
      ...renderProperties(suite.properties, "    "),
      ...suite.cases.flatMap(renderCase),
      "  </testsuite>",
    );
  }
  const rootTime = anyTime ? ` time="${seconds(totalTimeMs)}"` : "";
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuites name="${escapeXmlAttr(rootName)}" tests="${totalTests}" failures="${totalFailures}" errors="0" skipped="${totalSkipped}"${rootTime}>`,
    ...suiteLines,
    `</testsuites>`,
    ``,
  ].join("\n");
}

function checkedClusterIds(
  map: Readonly<Record<string, string | readonly string[]>> | undefined,
  label: string,
): Map<string, string> {
  const out = new Map<string, string>();
  if (map === undefined) return out;
  for (const [key, value] of Object.entries(map)) {
    const ids = typeof value === "string" ? [value] : value;
    if (!Array.isArray(ids) || ids.length === 0 || ids.some((id) => typeof id !== "string" || id.length === 0)) {
      throw new Error(`invalid ${label} for ${key} (expected non-empty cluster id strings)`);
    }
    out.set(key, ids.join(","));
  }
  return out;
}

function flakeCase(
  test: TestFlakeStats,
  suite: string,
  threshold: number,
  timeMs?: number,
  clusterId?: string,
): JunitCase {
  const properties: [string, string][] = [
    ["testId", test.testId],
    ["verdict", test.verdict],
    ["quarantined", String(test.quarantined)],
    ["flakeRate", test.flakeRate.toFixed(4)],
    ["passes", String(test.passes)],
    ["fails", String(test.fails)],
    ["skips", String(test.skips)],
    ["transitions", String(test.transitions)],
  ];
  if (clusterId !== undefined && test.fails > 0) properties.push(["clusterId", clusterId]);
  const base: JunitCase = {
    classname: suite,
    name: test.title || test.testId,
    properties,
    ...(timeMs === undefined ? {} : { timeMs }),
  };
  if (test.verdict === "stable-fail") {
    const message = `stable failure: failed all ${test.runs} observed runs (real breakage, not a flake)`;
    return { ...base, failure: { message, type: "stable-failure", text: message } };
  }
  if (test.quarantined) {
    return {
      ...base,
      skippedMessage:
        `quarantined flake: flakeRate ${test.flakeRate.toFixed(4)} > threshold ${threshold} ` +
        `(${test.fails} fails / ${test.runs} runs); isolated by the flake gate, not passed`,
    };
  }
  if (test.verdict === "insufficient-data") {
    return {
      ...base,
      skippedMessage:
        `insufficient data: ${test.runs} non-skipped observation${test.runs === 1 ? "" : "s"} ` +
        `(${test.passes} passes, ${test.fails} fails); no flake verdict yet`,
    };
  }
  return base;
}

export function renderFlakeJunitXml(
  analysis: FlakeAnalysis,
  meta: ReportMeta,
  governance?: GovernanceReport,
  options: FlakeJunitOptions = {},
): string {
  const { suite, timestamp } = checkedMeta(meta);
  if (!analysis || !Array.isArray(analysis.tests)) {
    throw new Error("renderFlakeJunitXml requires a flake analysis with a tests array");
  }
  const durations = options.durationsMs;
  if (durations !== undefined) {
    for (const [testId, value] of Object.entries(durations)) {
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        throw new Error(`invalid durationMs for ${testId}: ${String(value)} (expected a finite number >= 0)`);
      }
    }
  }
  const suiteProperties: [string, string][] = [
    ["totalRuns", String(analysis.totalRuns)],
    ["flakeThreshold", String(analysis.threshold)],
    ["minRuns", String(analysis.minRuns)],
  ];
  if (governance) {
    suiteProperties.push(
      ["quarantineGovernanceVerdict", governance.verdict],
      ["quarantineGovernanceActive", String(governance.active.length)],
      ["quarantineGovernanceExpired", String(governance.expired.length)],
    );
  }
  const clusterIds = checkedClusterIds(options.clusterIdsByTestId, "clusterIdsByTestId");
  const cases = analysis.tests.map((test) =>
    flakeCase(
      test,
      suite,
      analysis.threshold,
      durations === undefined ? undefined : durations[test.testId] ?? 0,
      clusterIds.get(test.testId),
    ),
  );
  return renderDocument(suite, [{ name: suite, timestamp, properties: suiteProperties, cases }]);
}

export interface MergedShardJunitOptions {
  /**
   * Failure-cluster id per failing occurrence, keyed
   * `"<shardIndex>:<testId>"` (the same test can fail differently in
   * different shards). Emitted as a `clusterId` testcase property on
   * failing testcases only.
   */
  clusterIdByOccurrence?: Readonly<Record<string, string>>;
}

export function renderMergedShardJunitXml(
  merged: MergedShardReport,
  meta: ReportMeta,
  options: MergedShardJunitOptions = {},
): string {
  const { suite, timestamp } = checkedMeta(meta);
  if (!merged || !Array.isArray(merged.shards) || !Array.isArray(merged.results)) {
    throw new Error("renderMergedShardJunitXml requires a merged shard report");
  }
  const clusterIds = checkedClusterIds(options.clusterIdByOccurrence, "clusterIdByOccurrence");
  const conflictIds = new Set(merged.conflicts.map((c) => c.testId));
  const flakyIds = new Set(merged.flakyTestIds);
  const stableIds = new Set(merged.stableFailureTestIds);
  const suites: JunitSuite[] = merged.shards.map((shard) => {
    const cases: JunitCase[] = merged.results
      .filter((result) => result.shardIndex === shard.index)
      .map((result) => {
        const properties: [string, string][] = [
          ["testId", result.testId],
          ["shardIndex", String(result.shardIndex)],
          ["status", result.status],
        ];
        if (conflictIds.has(result.testId)) properties.push(["crossShardConflict", "true"]);
        if (flakyIds.has(result.testId)) properties.push(["crossShardFlake", "true"]);
        if (stableIds.has(result.testId)) properties.push(["stableFailure", "true"]);
        const clusterId = clusterIds.get(`${result.shardIndex}:${result.testId}`);
        if (clusterId !== undefined && result.status === "failed") properties.push(["clusterId", clusterId]);
        const hasDuration =
          typeof result.durationMs === "number" && Number.isFinite(result.durationMs) && result.durationMs >= 0;
        const base: JunitCase = {
          classname: suite,
          name: result.title || result.testId,
          properties,
          ...(hasDuration ? { timeMs: result.durationMs as number } : {}),
        };
        if (result.status === "failed") {
          const message = flakyIds.has(result.testId)
            ? "failed in this shard but passed in another (cross-shard flake; merged gate does not fail on this alone)"
            : "failed";
          return { ...base, failure: { message, type: "failure", text: message } };
        }
        if (result.status === "skipped") return { ...base, skippedMessage: "skipped" };
        return base;
      });
    return {
      name: `${suite} shard ${shard.index}`,
      timestamp,
      properties: [["shardIndex", String(shard.index)]] as [string, string][],
      cases,
    };
  });
  return renderDocument(suite, suites);
}

/**
 * Performance budget JUnit export: one testcase per perf check
 * (route + metric + kind), so counts reconcile with the JSON report
 * (tests = checks.length, failures = breaches + missing + regressions).
 * Breach / missing / regression checks are <failure> with the check
 * message; improvements and passes carry actual/budget/baseline/delta
 * as properties. A missing metric has no actual property invented.
 */
export function renderPerfBudgetJunitXml(report: PerfBudgetReport, meta: ReportMeta): string {
  const { suite, timestamp } = checkedMeta(meta);
  if (!report || !Array.isArray(report.checks)) {
    throw new Error("renderPerfBudgetJunitXml requires a perf budget report with a checks array");
  }
  const cases: JunitCase[] = report.checks.map((check) => {
    const properties: [string, string][] = [
      ["route", check.route],
      ["metric", check.metric],
      ["kind", check.kind],
      ["status", check.status],
    ];
    if (check.actual !== null) properties.push(["actual", String(check.actual)]);
    if (check.budget !== null) properties.push(["budget", String(check.budget)]);
    if (check.baseline !== null) properties.push(["baseline", String(check.baseline)]);
    if (check.delta !== null) properties.push(["delta", String(check.delta)]);
    if (check.deltaPct !== null) properties.push(["deltaPct", check.deltaPct.toFixed(4)]);
    const base: JunitCase = {
      classname: `${suite} perf`,
      name: `${check.route} ${check.metric} (${check.kind})`,
      properties,
    };
    if (check.status === "breach" || check.status === "missing" || check.status === "regression") {
      return { ...base, failure: { message: check.message, type: `perf-${check.status}`, text: check.message } };
    }
    return base;
  });
  return renderDocument(suite, [
    {
      name: `${suite} perf`,
      timestamp,
      properties: [
        ["perfVerdict", report.verdict],
        ["routesEvaluated", String(report.routesEvaluated)],
      ] as [string, string][],
      cases,
    },
  ]);
}

/**
 * Diff-coverage JUnit export: one testcase per changed file plus one
 * global testcase, so counts reconcile with the JSON report
 * (tests = findings.length + 1, failures = below-floor + unknown (unless downgraded)
 * files + the global case when it breaches or coverage is stale,
 * skipped = exempt + excluded + downgraded-unknown files). Exempt and excluded files are
 * <skipped> with the reason named, never silently passed; unknown
 * coverage is a <failure> naming the lines, never a pass. Uncovered
 * and unknown line lists ride as properties.
 */
export function renderDiffCoverageJunitXml(report: DiffCoverageReport, meta: ReportMeta): string {
  const { suite, timestamp } = checkedMeta(meta);
  if (!report || !Array.isArray(report.findings)) {
    throw new Error("renderDiffCoverageJunitXml requires a diff coverage report with a findings array");
  }
  const staleFails = report.staleCoverage?.status === "stale" && report.failOnStaleCoverage;
  const globalFailure =
    report.filesEvaluated === 0
      ? "no changed files evaluated; an empty change set does not pass"
      : report.globalBreach && staleFails
        ? `diff coverage below min and coverage may be stale: affected tests not executed: ${report.staleCoverage.missingTests.join(", ")}`
        : report.globalBreach
          ? `diff coverage ${report.diffCoverage === null ? "n/a" : report.diffCoverage.toFixed(4)} below min ${report.minDiffCoverage} (${report.coveredChangedLines} of ${report.executableChangedLines} executable changed lines covered)`
          : staleFails
            ? `coverage may be stale: affected tests did not execute for this change: ${report.staleCoverage.missingTests.join(", ")}`
            : null;
  const globalCase: JunitCase = {
    classname: `${suite} diff-coverage`,
    name: "diff coverage (global)",
    properties: [
      ["status", globalFailure ? "fail" : "pass"],
      ["diffCoverage", report.diffCoverage === null ? "n/a" : report.diffCoverage.toFixed(4)],
      ["minDiffCoverage", String(report.minDiffCoverage)],
      ["coveredChangedLines", String(report.coveredChangedLines)],
      ["executableChangedLines", String(report.executableChangedLines)],
      ["unknownChangedLines", String(report.unknownChangedLines)],
      ["staleCoverage", report.staleCoverage?.status ?? "not-provided"],
    ],
    ...(globalFailure
      ? { failure: { message: globalFailure, type: "diff-coverage-global", text: globalFailure } }
      : {}),
  };
  const fileCases: JunitCase[] = report.findings.map((finding) => {
    const properties: [string, string][] = [
      ["file", finding.file],
      ["status", finding.status],
      ["coverage", finding.coverage === null ? "n/a" : finding.coverage.toFixed(4)],
      ["minFileCoverage", String(finding.minFileCoverage)],
      ["coveredChangedLines", String(finding.coveredChangedLines.length)],
      ["executableChangedLines", String(finding.executableChangedLines.length)],
    ];
    if (finding.uncoveredChangedLines.length > 0) {
      properties.push(["uncoveredLines", finding.uncoveredChangedLines.join(",")]);
    }
    if (finding.unknownChangedLines.length > 0) {
      properties.push(["unknownLines", finding.unknownChangedLines.join(",")]);
    }
    if (finding.exemptChangedLines.length > 0) {
      properties.push(["exemptLines", finding.exemptChangedLines.join(",")]);
    }
    const base: JunitCase = {
      classname: `${suite} diff-coverage`,
      name: finding.file,
      properties,
    };
    if (finding.status === "unknown" && !report.failOnUnknown) {
      return { ...base, skippedMessage: `${finding.message} (downgraded by policy failOnUnknown: false)` };
    }
    if (finding.status === "below-floor" || finding.status === "unknown") {
      return {
        ...base,
        failure: { message: finding.message, type: `diff-coverage-${finding.status}`, text: finding.message },
      };
    }
    if (finding.status === "exempt-deletion" || finding.status === "exempt-non-executable" || finding.status === "excluded") {
      return { ...base, skippedMessage: finding.message };
    }
    return base;
  });
  return renderDocument(suite, [
    {
      name: `${suite} diff-coverage`,
      timestamp,
      properties: [
        ["diffCoverageVerdict", report.verdict],
        ["filesEvaluated", String(report.filesEvaluated)],
      ] as [string, string][],
      cases: [globalCase, ...fileCases],
    },
  ]);
}
