import { normalizePath } from "./impact.js";
import type { ReportMeta } from "./report.js";

/**
 * Diff-coverage gate: changed lines are checked against caller-supplied
 * line coverage, so new code without tests is named per file instead of
 * being diluted by a global percentage over the whole codebase. This
 * repo does not instrument code or run a coverage tool — the caller
 * records, per changed file, which lines changed, which lines are
 * executable, and which lines executed (istanbul/c8/vitest coverage
 * exports all carry that shape), and hands the records in.
 *
 * Definitions (pinned by test/diffCoverage.test.ts):
 * - Diff coverage is recomputed from line sets, never trusted from the
 *   caller: covered executable changed lines / executable changed
 *   lines. Exactly at a threshold passes, globally and per file.
 * - Two layers: `minDiffCoverage` (default 0.8) over all files and
 *   `minFileCoverage` (default 0.5) per file, so one well-tested file
 *   cannot carry an untested one. `fileOverrides` replaces the per-file
 *   floor for a named file.
 * - A changed file with no coverage data (`coveredLines` omitted) is
 *   UNKNOWN, never treated as covered: its executable changed lines
 *   count in the denominator, contribute nothing to the numerator, and
 *   are named line by line. `failOnUnknown` (default true) fails the
 *   gate on unknown data even when the ratio still clears the line —
 *   missing instrumentation must not pass by absence. An empty
 *   `coveredLines: []` is different: data exists and nothing executed.
 * - Non-executable changed lines (comments, blanks, braces) are exempt
 *   when the caller supplies `executableLines`: they leave the
 *   denominator and are listed as exempt. Without `executableLines`
 *   every changed line is assumed executable. A file whose changed
 *   lines are all non-executable is exempt, and so is a pure deletion
 *   (`changedLines: []` with `deletedLineCount > 0`) — deleting code
 *   needs no new tests. When every file is exempt, diff coverage is
 *   null, never invented as 100%, and the gate passes on the named
 *   exemptions. Zero files at all fails by name: an empty change set
 *   must not report a vacuous pass.
 * - Exclusions (generated code, vendored files) must carry a reason
 *   and an expiry date. At or past `expiresAt` the exclusion stops
 *   applying and the file counts again, named as expired. Judging
 *   expiry needs a clock, so a policy with exclusions requires
 *   `options.now` — fail-closed, never guessed.
 * - Against impact analysis (`options.impact`: affected tests from
 *   `selectAffectedTests` vs the tests that actually executed for the
 *   coverage run), affected tests that did not run mean the coverage
 *   data may be stale for this change; the missing tests are named.
 *   `failOnStaleCoverage` (default true) fails the gate; set it false
 *   to downgrade staleness to a named warning.
 * - Malformed records (unknown keys, duplicate files or lines,
 *   non-positive line numbers, covered lines outside the executable
 *   set when both are supplied, a file with neither changed nor
 *   deleted lines) are rejected fail-closed.
 *
 * The gate judges recorded line sets; line coverage does not prove the
 * tests assert anything, and branch/function coverage are out of scope
 * for this layer. Thresholds are team policy.
 */

export interface ChangedFileCoverage {
  /** Repo-relative POSIX path, e.g. "src/checkout.ts". Unique per run. */
  file: string;
  /** Added/modified line numbers in the new version of the file. */
  changedLines: number[];
  /**
   * Lines that executed during the coverage run. Omit entirely when no
   * coverage data exists for this file (UNKNOWN); pass [] when data
   * exists and nothing executed.
   */
  coveredLines?: number[];
  /**
   * Instrumentable lines of the file. When supplied, changed lines
   * outside this set are non-executable and exempt. When omitted,
   * every changed line is assumed executable.
   */
  executableLines?: number[];
  /** Lines removed from the file; with no changed lines, a pure deletion. */
  deletedLineCount?: number;
}

export interface DiffCoverageExclusion {
  file: string;
  reason: string;
  /** ISO timestamp; at or past this instant the exclusion stops applying. */
  expiresAt: string;
}

export interface DiffCoveragePolicy {
  /** Global diff-coverage floor. Default 0.8. */
  minDiffCoverage?: number;
  /** Per-file diff-coverage floor. Default 0.5. */
  minFileCoverage?: number;
  /** Per-file floor overrides, keyed by file path. */
  fileOverrides?: Record<string, number>;
  /** Fail on files with no coverage data. Default true. */
  failOnUnknown?: boolean;
  /** Fail when affected tests did not execute. Default true. */
  failOnStaleCoverage?: boolean;
  exclusions?: DiffCoverageExclusion[];
}

export interface ImpactCoverageContext {
  /** Tests impact analysis says this change can affect. */
  affectedTests: string[];
  /** Tests that actually executed for the coverage run. */
  executedTests: string[];
}

export type DiffCoverageStatus =
  | "pass"
  | "below-floor"
  | "unknown"
  | "exempt-deletion"
  | "exempt-non-executable"
  | "excluded";

export interface DiffCoverageFinding {
  file: string;
  changedLines: number[];
  deletedLineCount: number;
  /** Changed lines that are executable (the denominator for this file). */
  executableChangedLines: number[];
  coveredChangedLines: number[];
  /** Executable changed lines known not to have executed. */
  uncoveredChangedLines: number[];
  /** Executable changed lines with no coverage data at all. */
  unknownChangedLines: number[];
  /** Changed lines outside the executable set (comments/blanks). */
  exemptChangedLines: number[];
  /** covered / executable, or null when nothing executable changed. */
  coverage: number | null;
  minFileCoverage: number;
  status: DiffCoverageStatus;
  message: string;
}

export interface StaleCoverage {
  status: "not-provided" | "current" | "stale";
  affectedTests: string[];
  executedTests: string[];
  /** Affected tests that did not execute, sorted. */
  missingTests: string[];
}

export interface DiffCoverageReport {
  verdict: "pass" | "fail";
  filesEvaluated: number;
  totalChangedLines: number;
  executableChangedLines: number;
  coveredChangedLines: number;
  uncoveredChangedLines: number;
  unknownChangedLines: number;
  exemptChangedLines: number;
  /** Global covered / executable, or null when nothing executable changed. */
  diffCoverage: number | null;
  minDiffCoverage: number;
  failOnUnknown: boolean;
  failOnStaleCoverage: boolean;
  /** True when diffCoverage is below minDiffCoverage. */
  globalBreach: boolean;
  findings: DiffCoverageFinding[];
  belowFloor: string[];
  unknown: string[];
  exempt: string[];
  excluded: string[];
  /** Exclusions that expired and no longer suppress their file. */
  expiredExclusions: string[];
  /** file -> known-uncovered changed lines, only files that have any. */
  uncoveredByFile: Record<string, number[]>;
  /** file -> unknown changed lines, only files that have any. */
  unknownByFile: Record<string, number[]>;
  staleCoverage: StaleCoverage;
  /** Evaluated files worst-coverage first, for triage. */
  worstOffenders: string[];
  /** Non-failing named concerns (staleness downgraded, expired exclusions). */
  warnings: string[];
  reasons: string[];
}

export interface EvaluateDiffCoverageOptions {
  /** Required when the policy has exclusions (expiry is judged against it). */
  now?: string;
  /** Impact-analysis context for stale-coverage detection. */
  impact?: ImpactCoverageContext;
}

/**
 * Expand a compact line spec such as "3,7-9,12" into sorted line
 * numbers, for callers transcribing `git diff` hunks by hand.
 * Malformed specs (reversed ranges, zero, duplicates, empty parts)
 * are rejected fail-closed.
 */
export function parseChangedLines(spec: string): number[] {
  if (typeof spec !== "string" || spec.trim().length === 0) {
    throw new Error("changed-line spec must be a non-empty string like \"3,7-9\"");
  }
  const lines: number[] = [];
  const seen = new Set<number>();
  for (const part of spec.split(",")) {
    const trimmed = part.trim();
    const match = /^(\d+)(?:-(\d+))?$/.exec(trimmed);
    if (!match) throw new Error(`invalid changed-line spec part: ${JSON.stringify(part)}`);
    const start = Number(match[1]);
    const end = match[2] === undefined ? start : Number(match[2]);
    if (start <= 0) throw new Error(`invalid changed-line spec part: ${JSON.stringify(part)} (lines start at 1)`);
    if (end < start) throw new Error(`reversed changed-line range: ${JSON.stringify(part)}`);
    for (let line = start; line <= end; line += 1) {
      if (seen.has(line)) throw new Error(`duplicate line in changed-line spec: ${line}`);
      seen.add(line);
      lines.push(line);
    }
  }
  return lines.sort((a, b) => a - b);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkedFilePath(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} requires a non-empty file path string`);
  }
  const raw = value.trim();
  if (raw.startsWith("/") || /^[A-Za-z]:[\\/]/.test(raw) || raw.split(/[\\/]/).includes("..")) {
    throw new Error(`${label} file must be a repo-relative path: ${value}`);
  }
  const normalized = normalizePath(raw);
  if (normalized.length === 0) throw new Error(`${label} requires a non-empty file path string`);
  return normalized;
}

function checkedLineList(value: unknown, label: string): number[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array of line numbers`);
  const seen = new Set<number>();
  for (const line of value) {
    if (typeof line !== "number" || !Number.isInteger(line) || line <= 0) {
      throw new Error(`invalid ${label} entry: ${String(line)} (expected a positive integer line number)`);
    }
    if (seen.has(line)) throw new Error(`duplicate line in ${label}: ${line}`);
    seen.add(line);
  }
  return [...value].sort((a, b) => a - b);
}

const FILE_KEYS = new Set(["file", "changedLines", "coveredLines", "executableLines", "deletedLineCount"]);

/** Validate untrusted per-file records (e.g. parsed CLI JSON), fail-closed. */
export function parseChangedFileCoverage(value: unknown, label = "changed file coverage"): ChangedFileCoverage[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be a JSON array of per-file coverage records`);
  const seen = new Set<string>();
  return value.map((entry, index) => {
    if (!isRecord(entry)) throw new Error(`${label}[${index}] must be an object`);
    for (const key of Object.keys(entry)) {
      if (!FILE_KEYS.has(key)) throw new Error(`unknown key in ${label}[${index}]: ${key}`);
    }
    const file = checkedFilePath(entry.file, `${label}[${index}]`);
    if (seen.has(file)) throw new Error(`duplicate file in ${label}: ${file}`);
    seen.add(file);
    const changedLines = checkedLineList(entry.changedLines, `${label}[${index}] (${file}) changedLines`);
    const out: ChangedFileCoverage = { file, changedLines };
    if (entry.coveredLines !== undefined) {
      out.coveredLines = checkedLineList(entry.coveredLines, `${label}[${index}] (${file}) coveredLines`);
    }
    if (entry.executableLines !== undefined) {
      out.executableLines = checkedLineList(entry.executableLines, `${label}[${index}] (${file}) executableLines`);
    }
    if (entry.deletedLineCount !== undefined) {
      if (typeof entry.deletedLineCount !== "number" || !Number.isInteger(entry.deletedLineCount) || entry.deletedLineCount < 0) {
        throw new Error(`invalid ${label}[${index}] (${file}) deletedLineCount: ${String(entry.deletedLineCount)} (expected an integer >= 0)`);
      }
      out.deletedLineCount = entry.deletedLineCount;
    }
    if (changedLines.length === 0 && (out.deletedLineCount ?? 0) === 0) {
      throw new Error(`${label}[${index}] (${file}) has neither changed nor deleted lines; drop unchanged files`);
    }
    if (out.coveredLines !== undefined && out.executableLines !== undefined) {
      const executable = new Set(out.executableLines);
      const stray = out.coveredLines.filter((line) => !executable.has(line));
      if (stray.length > 0) {
        throw new Error(
          `${label}[${index}] (${file}) coveredLines outside the executable set: ${stray.join(", ")}; coverage and executable data disagree`,
        );
      }
    }
    return out;
  });
}

const POLICY_KEYS = new Set([
  "minDiffCoverage",
  "minFileCoverage",
  "fileOverrides",
  "failOnUnknown",
  "failOnStaleCoverage",
  "exclusions",
]);

function checkedRatio(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`invalid ${label}: ${String(value)} (expected a finite number between 0 and 1)`);
  }
  return value;
}

interface NormalizedPolicy {
  minDiffCoverage: number;
  minFileCoverage: number;
  fileOverrides: Record<string, number>;
  failOnUnknown: boolean;
  failOnStaleCoverage: boolean;
  exclusions: DiffCoverageExclusion[];
}

function normalizePolicy(policy: DiffCoveragePolicy): NormalizedPolicy {
  if (!isRecord(policy)) throw new Error("diff coverage policy must be an object");
  for (const key of Object.keys(policy)) {
    if (!POLICY_KEYS.has(key)) throw new Error(`unknown diff coverage policy key: ${key}`);
  }
  const fileOverrides: Record<string, number> = {};
  if (policy.fileOverrides !== undefined) {
    if (!isRecord(policy.fileOverrides)) throw new Error("diff coverage fileOverrides must be an object keyed by file path");
    for (const [file, floor] of Object.entries(policy.fileOverrides)) {
      const normalized = checkedFilePath(file, "fileOverrides key");
      if (normalized in fileOverrides) throw new Error(`duplicate fileOverrides entry for file: ${normalized}`);
      fileOverrides[normalized] = checkedRatio(floor, `fileOverrides[${JSON.stringify(file)}]`);
    }
  }
  if (policy.failOnUnknown !== undefined && typeof policy.failOnUnknown !== "boolean") {
    throw new Error("diff coverage failOnUnknown must be a boolean");
  }
  if (policy.failOnStaleCoverage !== undefined && typeof policy.failOnStaleCoverage !== "boolean") {
    throw new Error("diff coverage failOnStaleCoverage must be a boolean");
  }
  const exclusions: DiffCoverageExclusion[] = [];
  if (policy.exclusions !== undefined) {
    if (!Array.isArray(policy.exclusions)) throw new Error("diff coverage exclusions must be an array");
    const seen = new Set<string>();
    for (const [index, entry] of policy.exclusions.entries()) {
      if (!isRecord(entry)) throw new Error(`exclusions[${index}] must be an object`);
      for (const key of Object.keys(entry)) {
        if (key !== "file" && key !== "reason" && key !== "expiresAt") {
          throw new Error(`unknown key in exclusions[${index}]: ${key}`);
        }
      }
      const file = checkedFilePath(entry.file, `exclusions[${index}]`);
      if (seen.has(file)) throw new Error(`duplicate exclusion for file: ${file}`);
      seen.add(file);
      if (typeof entry.reason !== "string" || entry.reason.trim().length === 0) {
        throw new Error(`exclusions[${index}] (${file}) requires a non-empty reason`);
      }
      if (typeof entry.expiresAt !== "string" || Number.isNaN(Date.parse(entry.expiresAt))) {
        throw new Error(`exclusions[${index}] (${file}) requires a valid ISO expiresAt`);
      }
      exclusions.push({ file, reason: entry.reason, expiresAt: entry.expiresAt });
    }
  }
  return {
    minDiffCoverage: policy.minDiffCoverage === undefined ? 0.8 : checkedRatio(policy.minDiffCoverage, "minDiffCoverage"),
    minFileCoverage: policy.minFileCoverage === undefined ? 0.5 : checkedRatio(policy.minFileCoverage, "minFileCoverage"),
    fileOverrides,
    failOnUnknown: policy.failOnUnknown ?? true,
    failOnStaleCoverage: policy.failOnStaleCoverage ?? true,
    exclusions,
  };
}

/** Validate an untrusted policy value (e.g. parsed CLI JSON), fail-closed. */
export function parseDiffCoveragePolicy(value: unknown): DiffCoveragePolicy {
  if (!isRecord(value)) throw new Error("diff coverage policy must be a JSON object");
  normalizePolicy(value as DiffCoveragePolicy);
  return value as DiffCoveragePolicy;
}

function checkedTestList(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array of test id strings`);
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      throw new Error(`${label} entries must be non-empty test id strings`);
    }
    if (seen.has(entry)) throw new Error(`duplicate test id in ${label}: ${entry}`);
    seen.add(entry);
  }
  return [...value].sort();
}

/** Validate an untrusted impact context (e.g. parsed CLI JSON), fail-closed. */
export function parseImpactCoverageContext(value: unknown, label = "impact context"): ImpactCoverageContext {
  if (!isRecord(value)) throw new Error(`${label} must be a JSON object with affectedTests and executedTests`);
  for (const key of Object.keys(value)) {
    if (key !== "affectedTests" && key !== "executedTests") throw new Error(`unknown key in ${label}: ${key}`);
  }
  return {
    affectedTests: checkedTestList(value.affectedTests, `${label}.affectedTests`),
    executedTests: checkedTestList(value.executedTests, `${label}.executedTests`),
  };
}

function pct(ratio: number): string {
  return `${(ratio * 100).toFixed(2)}%`;
}

function lineList(lines: number[]): string {
  return lines.join(", ");
}

/** Exactly at a floor passes; the epsilon only absorbs float division noise. */
function meetsFloor(coverage: number, floor: number): boolean {
  return coverage + 1e-12 >= floor;
}

export function evaluateDiffCoverage(
  files: ChangedFileCoverage[],
  policy: DiffCoveragePolicy,
  options: EvaluateDiffCoverageOptions = {},
): DiffCoverageReport {
  const records = parseChangedFileCoverage(files, "changed file coverage");
  const normalized = normalizePolicy(policy);
  const impact =
    options.impact === undefined ? undefined : parseImpactCoverageContext(options.impact, "impact context");
  let nowMs: number | null = null;
  if (normalized.exclusions.length > 0) {
    if (options.now === undefined || Number.isNaN(Date.parse(options.now))) {
      throw new Error("diff coverage exclusion expiry requires options.now (a valid ISO timestamp)");
    }
    nowMs = Date.parse(options.now);
  }
  const exclusionByFile = new Map(normalized.exclusions.map((entry) => [entry.file, entry]));

  const findings: DiffCoverageFinding[] = [];
  const reasons: string[] = [];
  const warnings: string[] = [];
  const expiredExclusions: string[] = [];
  if (records.length === 0) {
    reasons.push("no changed files evaluated; an empty change set does not pass");
  }

  let totalChanged = 0;
  let totalExecutable = 0;
  let totalCovered = 0;
  let totalUncovered = 0;
  let totalUnknown = 0;
  let totalExempt = 0;

  for (const record of [...records].sort((a, b) => a.file.localeCompare(b.file))) {
    const minFileCoverage = normalized.fileOverrides[record.file] ?? normalized.minFileCoverage;
    const executableSet = record.executableLines === undefined ? null : new Set(record.executableLines);
    const executableChangedLines =
      executableSet === null ? [...record.changedLines] : record.changedLines.filter((line) => executableSet.has(line));
    const exemptChangedLines =
      executableSet === null ? [] : record.changedLines.filter((line) => !executableSet.has(line));
    const hasData = record.coveredLines !== undefined;
    const coveredSet = new Set(record.coveredLines ?? []);
    const coveredChangedLines = hasData ? executableChangedLines.filter((line) => coveredSet.has(line)) : [];
    const uncoveredChangedLines = hasData ? executableChangedLines.filter((line) => !coveredSet.has(line)) : [];
    const unknownChangedLines = hasData ? [] : [...executableChangedLines];
    const coverage =
      executableChangedLines.length === 0 ? null : coveredChangedLines.length / executableChangedLines.length;
    const base = {
      file: record.file,
      changedLines: record.changedLines,
      deletedLineCount: record.deletedLineCount ?? 0,
      executableChangedLines,
      coveredChangedLines,
      uncoveredChangedLines,
      unknownChangedLines,
      exemptChangedLines,
      coverage,
      minFileCoverage,
    };

    const exclusion = exclusionByFile.get(record.file);
    const exclusionActive = exclusion !== undefined && nowMs !== null && nowMs < Date.parse(exclusion.expiresAt);
    if (exclusion && !exclusionActive) expiredExclusions.push(record.file);

    let status: DiffCoverageStatus;
    let message: string;
    if (exclusionActive && exclusion) {
      status = "excluded";
      message =
        `${record.file} excluded from diff coverage until ${exclusion.expiresAt}: ${exclusion.reason} ` +
        `(${executableChangedLines.length} executable changed line${executableChangedLines.length === 1 ? "" : "s"} not counted)`;
    } else if (record.changedLines.length === 0) {
      status = "exempt-deletion";
      message = `${record.file} pure deletion (${record.deletedLineCount ?? 0} lines removed, none added); exempt from diff coverage`;
    } else if (executableChangedLines.length === 0) {
      status = "exempt-non-executable";
      message =
        `${record.file} changed lines ${lineList(exemptChangedLines)} are non-executable (comments/blanks); ` +
        `exempt from diff coverage`;
    } else if (!hasData) {
      status = "unknown";
      message =
        `${record.file} coverage UNKNOWN for changed lines ${lineList(unknownChangedLines)}: no coverage data recorded, ` +
        `counted as uncovered, never as covered`;
    } else if (coverage !== null && !meetsFloor(coverage, minFileCoverage)) {
      status = "below-floor";
      message =
        `${record.file} diff coverage ${pct(coverage)} below per-file floor ${pct(minFileCoverage)} ` +
        `(${coveredChangedLines.length} of ${executableChangedLines.length} executable changed lines covered; ` +
        `uncovered: ${lineList(uncoveredChangedLines)})`;
    } else {
      status = "pass";
      message =
        `${record.file} diff coverage ${pct(coverage as number)} meets per-file floor ${pct(minFileCoverage)} ` +
        `(${coveredChangedLines.length} of ${executableChangedLines.length} executable changed lines covered` +
        `${uncoveredChangedLines.length > 0 ? `; uncovered: ${lineList(uncoveredChangedLines)}` : ""})`;
    }
    if (exclusion && !exclusionActive && status !== "excluded") {
      const note = `exclusion for ${record.file} expired at ${exclusion.expiresAt} (${exclusion.reason}); file counts again`;
      if (status === "pass" || status === "exempt-deletion" || status === "exempt-non-executable") warnings.push(note);
      else message = `${message}; ${note}`;
    }
    findings.push({ ...base, status, message });

    totalChanged += record.changedLines.length;
    if (status !== "excluded") {
      totalExecutable += executableChangedLines.length;
      totalCovered += coveredChangedLines.length;
      totalUncovered += uncoveredChangedLines.length;
      totalUnknown += unknownChangedLines.length;
      totalExempt += exemptChangedLines.length;
    }
    if (status === "below-floor") reasons.push(message);
    if (status === "unknown" && normalized.failOnUnknown) reasons.push(message);
    if (status === "unknown" && !normalized.failOnUnknown) warnings.push(message);
  }

  const diffCoverage = totalExecutable === 0 ? null : totalCovered / totalExecutable;
  const globalBreach = diffCoverage !== null && !meetsFloor(diffCoverage, normalized.minDiffCoverage);
  if (globalBreach) {
    reasons.unshift(
      `diff coverage ${pct(diffCoverage as number)} below min ${pct(normalized.minDiffCoverage)} ` +
        `(${totalCovered} of ${totalExecutable} executable changed lines covered` +
        `${totalUnknown > 0 ? `, ${totalUnknown} unknown` : ""})`,
    );
  }

  let staleCoverage: StaleCoverage;
  if (impact === undefined) {
    staleCoverage = { status: "not-provided", affectedTests: [], executedTests: [], missingTests: [] };
  } else {
    const executed = new Set(impact.executedTests);
    const missingTests = impact.affectedTests.filter((test) => !executed.has(test));
    staleCoverage = {
      status: missingTests.length > 0 ? "stale" : "current",
      affectedTests: impact.affectedTests,
      executedTests: impact.executedTests,
      missingTests,
    };
    if (missingTests.length > 0) {
      const note =
        `coverage may be stale: affected tests did not execute for this change: ${missingTests.join(", ")} ` +
        `(${impact.executedTests.length} of ${impact.affectedTests.length} affected tests ran)`;
      if (normalized.failOnStaleCoverage) reasons.push(note);
      else warnings.push(note);
    }
  }

  const named = (status: DiffCoverageStatus) => findings.filter((f) => f.status === status).map((f) => f.file);
  const uncoveredByFile: Record<string, number[]> = {};
  const unknownByFile: Record<string, number[]> = {};
  for (const finding of findings) {
    if (finding.status === "excluded") continue;
    if (finding.uncoveredChangedLines.length > 0) uncoveredByFile[finding.file] = finding.uncoveredChangedLines;
    if (finding.unknownChangedLines.length > 0) unknownByFile[finding.file] = finding.unknownChangedLines;
  }
  const worstOffenders = findings
    .filter((f) => f.coverage !== null && f.status !== "excluded")
    .sort(
      (a, b) =>
        (a.coverage as number) - (b.coverage as number) ||
        b.uncoveredChangedLines.length + b.unknownChangedLines.length -
          (a.uncoveredChangedLines.length + a.unknownChangedLines.length) ||
        a.file.localeCompare(b.file),
    )
    .map((f) => f.file);

  return {
    verdict: reasons.length > 0 ? "fail" : "pass",
    filesEvaluated: records.length,
    totalChangedLines: totalChanged,
    executableChangedLines: totalExecutable,
    coveredChangedLines: totalCovered,
    uncoveredChangedLines: totalUncovered,
    unknownChangedLines: totalUnknown,
    exemptChangedLines: totalExempt,
    diffCoverage,
    minDiffCoverage: normalized.minDiffCoverage,
    failOnUnknown: normalized.failOnUnknown,
    failOnStaleCoverage: normalized.failOnStaleCoverage,
    globalBreach,
    findings,
    belowFloor: named("below-floor"),
    unknown: named("unknown"),
    exempt: [...named("exempt-deletion"), ...named("exempt-non-executable")].sort(),
    excluded: named("excluded"),
    expiredExclusions: expiredExclusions.sort(),
    uncoveredByFile,
    unknownByFile,
    staleCoverage,
    worstOffenders,
    warnings,
    reasons,
  };
}

/** CI gate semantics: global breach, per-file floor, unknown, or stale fails. */
export function diffCoverageGateExitCode(report: DiffCoverageReport): 0 | 1 {
  return report.verdict === "fail" ? 1 : 0;
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function renderDiffCoverageMarkdown(report: DiffCoverageReport, meta: ReportMeta): string {
  const lines: string[] = [
    `# Diff coverage report — ${meta.suite}`,
    "",
    `Generated: ${meta.generatedAt}`,
    `Verdict: ${report.verdict} · files evaluated: ${report.filesEvaluated} · ` +
      `diff coverage: ${report.diffCoverage === null ? "n/a (no executable changed lines)" : pct(report.diffCoverage)} ` +
      `(min ${pct(report.minDiffCoverage)}; ${report.coveredChangedLines} of ${report.executableChangedLines} executable changed lines covered)`,
    "",
    "| file | status | coverage | floor | covered | uncovered lines | unknown lines | exempt lines |",
    "| --- | --- | ---: | ---: | ---: | --- | --- | --- |",
    ...report.findings.map(
      (f) =>
        `| ${escapeCell(f.file)} | ${f.status} | ${f.coverage === null ? "-" : pct(f.coverage)} | ${pct(f.minFileCoverage)} | ` +
        `${f.coveredChangedLines.length}/${f.executableChangedLines.length} | ${f.uncoveredChangedLines.join(", ") || "-"} | ` +
        `${f.unknownChangedLines.join(", ") || "-"} | ${f.exemptChangedLines.join(", ") || "-"} |`,
    ),
    "",
  ];
  if (report.excluded.length > 0) lines.push(`Excluded: ${report.excluded.join(", ")}`, "");
  if (report.expiredExclusions.length > 0) {
    lines.push(`Expired exclusions (count again): ${report.expiredExclusions.join(", ")}`, "");
  }
  if (report.staleCoverage.status === "stale") {
    lines.push(`Stale coverage: affected tests not executed: ${report.staleCoverage.missingTests.join(", ")}`, "");
  }
  if (report.warnings.length > 0) {
    lines.push("## Warnings", "", ...report.warnings.map((w) => `- ${escapeCell(w)}`), "");
  }
  if (report.reasons.length === 0) {
    lines.push(
      report.diffCoverage === null
        ? "No executable changed lines; coverage is not invented as 100%."
        : "All changed files meet the diff-coverage floors.",
      "",
    );
  } else {
    lines.push("## Failures", "", ...report.reasons.map((r) => `- ${escapeCell(r)}`), "");
  }
  lines.push(
    "Coverage records are caller-supplied inputs; this harness does not instrument code or run a coverage tool.",
    "Unknown coverage is counted as uncovered, never as covered. Exactly at a floor passes.",
    "",
  );
  return lines.join("\n");
}

export function renderDiffCoverageJson(report: DiffCoverageReport, meta: ReportMeta): string {
  return `${JSON.stringify({ suite: meta.suite, generatedAt: meta.generatedAt, diffCoverage: report }, null, 2)}\n`;
}
