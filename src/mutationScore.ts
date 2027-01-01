import { normalizePath } from "./impact.js";
import type { ReportMeta } from "./report.js";

/**
 * Mutation score gate: line coverage proves code ran, not that tests
 * would notice it breaking. This gate judges a mutation-testing run
 * (Stryker's JSON report shape) the way the diff-coverage gate judges
 * line sets — recomputed from the mutant records, never trusted from
 * a caller-supplied percentage. The harness runs no mutation tool;
 * the caller hands in the recorded mutants.
 *
 * Definitions (pinned by test/mutationScore.test.ts), following the
 * mutation-testing-elements schema Stryker emits:
 * - Detected = Killed + Timeout (a timeout means the suite hung on
 *   the mutant, which is detection). Undetected = Survived +
 *   NoCoverage. Mutation score = detected / (detected + undetected).
 *   Covered score excludes NoCoverage from the denominator, so a team
 *   can gate assertion strength separately from reachability.
 * - CompileError and RuntimeError mutants are invalid: they leave the
 *   denominator, but `failOnInvalid` (default true) fails the gate —
 *   a run full of mutants that never executed must not inflate the
 *   score by shrinking the denominator. Ignored mutants also leave
 *   the denominator and are only named.
 * - Two floors: `minMutationScore` (default 0.8) globally and
 *   `minFileScore` (default 0.5) per file, `fileOverrides` replacing
 *   the per-file floor, so one well-tested file cannot carry a file
 *   whose mutants all survive. Exactly at a floor passes.
 *   `minCoveredScore`, when set, adds a global covered-score floor.
 * - Equivalent mutants (provably unkillable) may be allowlisted by
 *   file + mutator + optional line, with a reason and an expiry. An
 *   allowlisted Survived mutant leaves the denominator and is named;
 *   at or past `expiresAt` the entry stops applying and the mutant
 *   counts again, named as expired. Judging expiry needs a clock, so
 *   a policy with allowlist entries requires `options.now` —
 *   fail-closed, never guessed. An entry matching no survived mutant
 *   is named as stale, never silently kept.
 * - Against a baseline (`options.baseline`: previous global score and
 *   optional per-file scores), a drop larger than
 *   `maxScoreRegression` (default 0) fails, globally and per file;
 *   exactly at the tolerance passes. Files only in the baseline are
 *   named as missing, files only in this run have no regression to
 *   judge.
 * - Zero mutants, or zero valid mutants after exclusions, fails by
 *   name: an empty run must not report a vacuous pass, and the score
 *   is null, never invented as 100%.
 * - Malformed records (unknown status, duplicate mutant id in a file,
 *   missing location, unknown policy keys) are rejected fail-closed.
 *
 * The gate judges recorded mutants; it cannot tell whether a survived
 * mutant is equivalent, only whether the team allowlisted it with a
 * reason that has not expired. Thresholds are team policy.
 */

export const MUTANT_STATUSES = [
  "Killed",
  "Survived",
  "NoCoverage",
  "Timeout",
  "CompileError",
  "RuntimeError",
  "Ignored",
] as const;
export type MutantStatus = (typeof MUTANT_STATUSES)[number];

export interface MutantRecord {
  /** Mutant id, unique within its file (Stryker ids are per-file). */
  id: string;
  /** Repo-relative POSIX path, e.g. "src/checkout.ts". */
  file: string;
  mutatorName: string;
  status: MutantStatus;
  /** 1-based start line of the mutated code. */
  line: number;
  /** 1-based start column, when the reporter recorded one. */
  column?: number;
  replacement?: string;
  description?: string;
}

export interface EquivalentMutantAllowlistEntry {
  file: string;
  mutatorName: string;
  /** When set, only a survived mutant on this line matches. */
  line?: number;
  reason: string;
  /** ISO timestamp; at or past this instant the entry stops applying. */
  expiresAt: string;
}

export interface MutationScorePolicy {
  /** Global mutation-score floor. Default 0.8. */
  minMutationScore?: number;
  /** Per-file mutation-score floor. Default 0.5. */
  minFileScore?: number;
  /** Per-file floor overrides, keyed by file path. */
  fileOverrides?: Record<string, number>;
  /** Optional global covered-score floor (excludes NoCoverage). */
  minCoveredScore?: number;
  /** Largest allowed score drop vs baseline. Default 0. */
  maxScoreRegression?: number;
  /** Fail when CompileError/RuntimeError mutants exist. Default true. */
  failOnInvalid?: boolean;
  equivalentMutants?: EquivalentMutantAllowlistEntry[];
}

export interface MutationBaseline {
  mutationScore: number;
  fileScores?: Record<string, number>;
}

export interface EvaluateMutationOptions {
  /** Required when the policy has allowlist entries. */
  now?: string;
  baseline?: MutationBaseline;
}

export type MutationFileStatus = "pass" | "below-floor" | "no-valid-mutants" | "regressed";

export interface MutationFileFinding {
  file: string;
  total: number;
  killed: number;
  timeout: number;
  survived: number;
  noCoverage: number;
  invalid: number;
  ignored: number;
  /** Survived mutants excluded by an unexpired allowlist entry. */
  equivalentExcluded: number;
  detected: number;
  undetected: number;
  valid: number;
  /** detected / valid, or null when the file has no valid mutants. */
  mutationScore: number | null;
  /** detected / (detected + survived), or null when undefined. */
  coveredScore: number | null;
  minFileScore: number;
  baselineScore: number | null;
  status: MutationFileStatus;
  message: string;
}

export interface SurvivedMutant {
  file: string;
  id: string;
  mutatorName: string;
  line: number;
  column?: number;
  replacement?: string;
}

export interface MutationScoreReport {
  verdict: "pass" | "fail";
  filesEvaluated: number;
  totalMutants: number;
  killed: number;
  timeout: number;
  survived: number;
  noCoverage: number;
  invalid: number;
  ignored: number;
  equivalentExcluded: number;
  detected: number;
  undetected: number;
  validMutants: number;
  mutationScore: number | null;
  coveredScore: number | null;
  minMutationScore: number;
  minCoveredScore: number | null;
  failOnInvalid: boolean;
  globalBreach: boolean;
  coveredBreach: boolean;
  findings: MutationFileFinding[];
  belowFloor: string[];
  regressed: string[];
  noValidMutants: string[];
  /** Survived mutants that counted against the score, file/line order. */
  survivedMutants: SurvivedMutant[];
  /** Allowlisted survived mutants, named with their reason. */
  equivalentMutants: Array<SurvivedMutant & { reason: string }>;
  /** Allowlist entries that expired and no longer suppress a mutant. */
  expiredAllowlist: string[];
  /** Allowlist entries matching no survived mutant. */
  staleAllowlist: string[];
  /** Baseline files absent from this run. */
  missingBaselineFiles: string[];
  /** Evaluated files worst-score first, for triage. */
  worstOffenders: string[];
  warnings: string[];
  reasons: string[];
}

const EPSILON = 1e-12;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkedFilePath(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty file path`);
  }
  return normalizePath(value.trim());
}

function checkedRatio(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${label} must be a number between 0 and 1`);
  }
  return value;
}

function rejectUnknownKeys(record: Record<string, unknown>, allowed: string[], label: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw new Error(`${label} has unknown key: ${key}`);
  }
}

const STATUS_BY_LOWER = new Map<string, MutantStatus>(
  MUTANT_STATUSES.map((status) => [status.toLowerCase(), status]),
);

function checkedStatus(value: unknown, label: string): MutantStatus {
  if (typeof value === "string") {
    const status = STATUS_BY_LOWER.get(value.toLowerCase());
    if (status) return status;
  }
  throw new Error(`${label} has unknown mutant status: ${JSON.stringify(value)}`);
}

/**
 * Parse a Stryker / mutation-testing-elements JSON report:
 * `{ files: { [path]: { mutants: [{ id, mutatorName, status,
 * location: { start: { line, column } }, replacement? }] } } }`.
 * Extra reporter fields (source, language, killedBy, ...) are ignored;
 * the fields the gate judges are validated fail-closed.
 */
export function parseMutationReport(value: unknown): MutantRecord[] {
  if (!isRecord(value) || !isRecord(value.files)) {
    throw new Error("mutation report must be an object with a files object (Stryker JSON shape)");
  }
  const records: MutantRecord[] = [];
  for (const [rawFile, fileEntry] of Object.entries(value.files)) {
    const file = checkedFilePath(rawFile, "mutation report file path");
    if (!isRecord(fileEntry) || !Array.isArray(fileEntry.mutants)) {
      throw new Error(`mutation report file ${file} must carry a mutants array`);
    }
    const seenIds = new Set<string>();
    fileEntry.mutants.forEach((raw, index) => {
      const label = `mutant ${file}[${index}]`;
      if (!isRecord(raw)) throw new Error(`${label} must be an object`);
      if (typeof raw.id !== "string" && typeof raw.id !== "number") {
        throw new Error(`${label} must carry a string or number id`);
      }
      const id = String(raw.id);
      if (seenIds.has(id)) throw new Error(`duplicate mutant id ${id} in ${file}`);
      seenIds.add(id);
      if (typeof raw.mutatorName !== "string" || raw.mutatorName.trim().length === 0) {
        throw new Error(`${label} must carry a mutatorName`);
      }
      const location = isRecord(raw.location) ? raw.location : undefined;
      const start = location && isRecord(location.start) ? location.start : undefined;
      if (!start || typeof start.line !== "number" || !Number.isInteger(start.line) || start.line < 1) {
        throw new Error(`${label} must carry location.start.line (1-based)`);
      }
      const record: MutantRecord = {
        id,
        file,
        mutatorName: raw.mutatorName.trim(),
        status: checkedStatus(raw.status, label),
        line: start.line,
      };
      if (start.column !== undefined) {
        if (typeof start.column !== "number" || !Number.isInteger(start.column) || start.column < 1) {
          throw new Error(`${label} location.start.column must be a 1-based integer`);
        }
        record.column = start.column;
      }
      if (raw.replacement !== undefined) {
        if (typeof raw.replacement !== "string") throw new Error(`${label} replacement must be a string`);
        record.replacement = raw.replacement;
      }
      if (raw.description !== undefined) {
        if (typeof raw.description !== "string") throw new Error(`${label} description must be a string`);
        record.description = raw.description;
      }
      records.push(record);
    });
  }
  return records.sort(
    (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.id.localeCompare(b.id),
  );
}

export function parseMutationPolicy(value: unknown): MutationScorePolicy {
  if (!isRecord(value)) throw new Error("mutation policy must be an object");
  rejectUnknownKeys(
    value,
    ["minMutationScore", "minFileScore", "fileOverrides", "minCoveredScore", "maxScoreRegression", "failOnInvalid", "equivalentMutants"],
    "mutation policy",
  );
  const policy: MutationScorePolicy = {};
  if (value.minMutationScore !== undefined) policy.minMutationScore = checkedRatio(value.minMutationScore, "minMutationScore");
  if (value.minFileScore !== undefined) policy.minFileScore = checkedRatio(value.minFileScore, "minFileScore");
  if (value.minCoveredScore !== undefined) policy.minCoveredScore = checkedRatio(value.minCoveredScore, "minCoveredScore");
  if (value.maxScoreRegression !== undefined) policy.maxScoreRegression = checkedRatio(value.maxScoreRegression, "maxScoreRegression");
  if (value.failOnInvalid !== undefined) {
    if (typeof value.failOnInvalid !== "boolean") throw new Error("failOnInvalid must be a boolean");
    policy.failOnInvalid = value.failOnInvalid;
  }
  if (value.fileOverrides !== undefined) {
    if (!isRecord(value.fileOverrides)) throw new Error("fileOverrides must be an object keyed by file path");
    policy.fileOverrides = {};
    for (const [file, floor] of Object.entries(value.fileOverrides)) {
      policy.fileOverrides[checkedFilePath(file, "fileOverrides key")] = checkedRatio(floor, `fileOverrides[${file}]`);
    }
  }
  if (value.equivalentMutants !== undefined) {
    if (!Array.isArray(value.equivalentMutants)) throw new Error("equivalentMutants must be an array");
    policy.equivalentMutants = value.equivalentMutants.map((raw, index) => {
      const label = `equivalentMutants[${index}]`;
      if (!isRecord(raw)) throw new Error(`${label} must be an object`);
      rejectUnknownKeys(raw, ["file", "mutatorName", "line", "reason", "expiresAt"], label);
      if (typeof raw.mutatorName !== "string" || raw.mutatorName.trim().length === 0) {
        throw new Error(`${label} must carry a mutatorName`);
      }
      if (typeof raw.reason !== "string" || raw.reason.trim().length === 0) {
        throw new Error(`${label} must carry a reason`);
      }
      if (typeof raw.expiresAt !== "string" || Number.isNaN(Date.parse(raw.expiresAt))) {
        throw new Error(`${label} must carry an ISO expiresAt`);
      }
      const entry: EquivalentMutantAllowlistEntry = {
        file: checkedFilePath(raw.file, `${label}.file`),
        mutatorName: raw.mutatorName.trim(),
        reason: raw.reason.trim(),
        expiresAt: raw.expiresAt,
      };
      if (raw.line !== undefined) {
        if (typeof raw.line !== "number" || !Number.isInteger(raw.line) || raw.line < 1) {
          throw new Error(`${label}.line must be a 1-based integer`);
        }
        entry.line = raw.line;
      }
      return entry;
    });
  }
  return policy;
}

function validateRecords(records: MutantRecord[]): MutantRecord[] {
  if (!Array.isArray(records)) throw new Error("mutant records must be an array");
  const seen = new Set<string>();
  return records.map((record, index) => {
    const label = `mutant record ${index}`;
    if (!isRecord(record)) throw new Error(`${label} must be an object`);
    const file = checkedFilePath(record.file, `${label}.file`);
    if (typeof record.id !== "string" || record.id.length === 0) throw new Error(`${label} must carry an id`);
    const key = `${file}\0${record.id}`;
    if (seen.has(key)) throw new Error(`duplicate mutant id ${record.id} in ${file}`);
    seen.add(key);
    if (typeof record.mutatorName !== "string" || record.mutatorName.trim().length === 0) {
      throw new Error(`${label} must carry a mutatorName`);
    }
    if (!Number.isInteger(record.line) || record.line < 1) throw new Error(`${label}.line must be a 1-based integer`);
    return { ...record, file, status: checkedStatus(record.status, label) };
  });
}

function pct(ratio: number | null): string {
  return ratio === null ? "n/a" : `${(ratio * 100).toFixed(2)}%`;
}

function describeSurvived(record: MutantRecord): SurvivedMutant {
  const survived: SurvivedMutant = {
    file: record.file,
    id: record.id,
    mutatorName: record.mutatorName,
    line: record.line,
  };
  if (record.column !== undefined) survived.column = record.column;
  if (record.replacement !== undefined) survived.replacement = record.replacement;
  return survived;
}

export function evaluateMutationScore(
  input: MutantRecord[],
  policy: MutationScorePolicy = {},
  options: EvaluateMutationOptions = {},
): MutationScoreReport {
  const records = validateRecords(input);
  const checkedPolicy = parseMutationPolicy(policy);
  const minMutationScore = checkedPolicy.minMutationScore ?? 0.8;
  const minFileScore = checkedPolicy.minFileScore ?? 0.5;
  const minCoveredScore = checkedPolicy.minCoveredScore ?? null;
  const maxScoreRegression = checkedPolicy.maxScoreRegression ?? 0;
  const failOnInvalid = checkedPolicy.failOnInvalid ?? true;
  const allowlist = checkedPolicy.equivalentMutants ?? [];

  const allowlistKeys = new Set<string>();
  for (const entry of allowlist) {
    const key = `${entry.file}\0${entry.mutatorName}\0${entry.line ?? ""}`;
    if (allowlistKeys.has(key)) {
      throw new Error(`duplicate equivalent-mutant allowlist entry: ${entry.file} ${entry.mutatorName}${entry.line ? `:${entry.line}` : ""}`);
    }
    allowlistKeys.add(key);
  }
  let nowMs: number | null = null;
  if (allowlist.length > 0) {
    if (options.now === undefined || Number.isNaN(Date.parse(options.now))) {
      throw new Error("options.now (ISO timestamp) is required when the policy allowlists equivalent mutants");
    }
    nowMs = Date.parse(options.now);
  }
  let baseline: MutationBaseline | null = null;
  if (options.baseline !== undefined) {
    if (!isRecord(options.baseline)) throw new Error("baseline must be an object");
    baseline = { mutationScore: checkedRatio(options.baseline.mutationScore, "baseline.mutationScore") };
    if (options.baseline.fileScores !== undefined) {
      if (!isRecord(options.baseline.fileScores)) throw new Error("baseline.fileScores must be an object");
      baseline.fileScores = {};
      for (const [file, score] of Object.entries(options.baseline.fileScores)) {
        baseline.fileScores[checkedFilePath(file, "baseline.fileScores key")] = checkedRatio(score, `baseline.fileScores[${file}]`);
      }
    }
  }

  const warnings: string[] = [];
  const reasons: string[] = [];
  const expiredAllowlist: string[] = [];
  const staleAllowlist: string[] = [];
  const equivalentMutants: MutationScoreReport["equivalentMutants"] = [];
  const excludedIds = new Set<string>();

  for (const entry of allowlist) {
    const label = `${entry.file} ${entry.mutatorName}${entry.line ? `:${entry.line}` : ""}`;
    const matches = records.filter(
      (record) =>
        record.status === "Survived" &&
        record.file === entry.file &&
        record.mutatorName === entry.mutatorName &&
        (entry.line === undefined || record.line === entry.line) &&
        !excludedIds.has(`${record.file}\0${record.id}`),
    );
    if (nowMs !== null && nowMs >= Date.parse(entry.expiresAt)) {
      expiredAllowlist.push(label);
      warnings.push(
        `equivalent-mutant allowlist entry expired ${entry.expiresAt}: ${label} counts against the score again (${entry.reason})`,
      );
      continue;
    }
    if (matches.length === 0) {
      staleAllowlist.push(label);
      warnings.push(`equivalent-mutant allowlist entry matches no survived mutant: ${label} (${entry.reason})`);
      continue;
    }
    for (const match of matches) {
      excludedIds.add(`${match.file}\0${match.id}`);
      equivalentMutants.push({ ...describeSurvived(match), reason: entry.reason });
    }
  }

  const byFile = new Map<string, MutantRecord[]>();
  for (const record of records) {
    const list = byFile.get(record.file) ?? [];
    list.push(record);
    byFile.set(record.file, list);
  }

  const findings: MutationFileFinding[] = [];
  const survivedMutants: SurvivedMutant[] = [];
  const totals = { killed: 0, timeout: 0, survived: 0, noCoverage: 0, invalid: 0, ignored: 0, equivalentExcluded: 0 };

  for (const file of [...byFile.keys()].sort()) {
    const fileRecords = byFile.get(file)!;
    const count = (status: MutantStatus) => fileRecords.filter((r) => r.status === status).length;
    const killed = count("Killed");
    const timeout = count("Timeout");
    const noCoverage = count("NoCoverage");
    const invalid = count("CompileError") + count("RuntimeError");
    const ignored = count("Ignored");
    const survivedAll = fileRecords.filter((r) => r.status === "Survived");
    const equivalentExcluded = survivedAll.filter((r) => excludedIds.has(`${r.file}\0${r.id}`)).length;
    const survived = survivedAll.length - equivalentExcluded;
    for (const record of survivedAll) {
      if (!excludedIds.has(`${record.file}\0${record.id}`)) survivedMutants.push(describeSurvived(record));
    }
    const detected = killed + timeout;
    const undetected = survived + noCoverage;
    const valid = detected + undetected;
    const mutationScore = valid === 0 ? null : detected / valid;
    const coveredDenominator = detected + survived;
    const coveredScore = coveredDenominator === 0 ? null : detected / coveredDenominator;
    const floor = checkedPolicy.fileOverrides?.[file] ?? minFileScore;
    const baselineScore = baseline?.fileScores?.[file] ?? null;

    totals.killed += killed;
    totals.timeout += timeout;
    totals.survived += survived;
    totals.noCoverage += noCoverage;
    totals.invalid += invalid;
    totals.ignored += ignored;
    totals.equivalentExcluded += equivalentExcluded;

    let status: MutationFileStatus = "pass";
    let message: string;
    if (valid === 0) {
      status = "no-valid-mutants";
      message = `${file} has no valid mutants (${fileRecords.length} recorded, ${invalid} invalid, ${ignored} ignored, ${equivalentExcluded} allowlisted equivalent)`;
      warnings.push(message);
    } else if (mutationScore !== null && mutationScore + EPSILON < floor) {
      status = "below-floor";
      message = `${file} mutation score ${pct(mutationScore)} below min ${pct(floor)} (${detected} of ${valid} detected, ${survived} survived, ${noCoverage} no-coverage)`;
      reasons.push(message);
    } else if (
      baselineScore !== null &&
      mutationScore !== null &&
      baselineScore - mutationScore > maxScoreRegression + EPSILON
    ) {
      status = "regressed";
      message = `${file} mutation score regressed ${pct(baselineScore)} -> ${pct(mutationScore)} (tolerance ${pct(maxScoreRegression)})`;
      reasons.push(message);
    } else {
      message = `${file} mutation score ${pct(mutationScore)} (${detected} of ${valid} detected)`;
    }
    findings.push({
      file,
      total: fileRecords.length,
      killed,
      timeout,
      survived,
      noCoverage,
      invalid,
      ignored,
      equivalentExcluded,
      detected,
      undetected,
      valid,
      mutationScore,
      coveredScore,
      minFileScore: floor,
      baselineScore,
      status,
      message,
    });
  }
  survivedMutants.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.id.localeCompare(b.id));
  equivalentMutants.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.id.localeCompare(b.id));

  const detected = totals.killed + totals.timeout;
  const undetected = totals.survived + totals.noCoverage;
  const validMutants = detected + undetected;
  const mutationScore = validMutants === 0 ? null : detected / validMutants;
  const coveredDenominator = detected + totals.survived;
  const coveredScore = coveredDenominator === 0 ? null : detected / coveredDenominator;

  if (records.length === 0) {
    reasons.push("mutation run recorded zero mutants: an empty run must not pass vacuously");
  } else if (validMutants === 0) {
    reasons.push(
      `mutation run has zero valid mutants (${records.length} recorded, ${totals.invalid} invalid, ${totals.ignored} ignored, ${totals.equivalentExcluded} allowlisted equivalent): score is undefined, not 100%`,
    );
  }
  const globalBreach = mutationScore !== null && mutationScore + EPSILON < minMutationScore;
  if (globalBreach) {
    reasons.push(
      `mutation score ${pct(mutationScore)} below min ${pct(minMutationScore)} (${detected} of ${validMutants} detected, ${totals.survived} survived, ${totals.noCoverage} no-coverage)`,
    );
  }
  const coveredBreach =
    minCoveredScore !== null && coveredScore !== null && coveredScore + EPSILON < minCoveredScore;
  if (coveredBreach) {
    reasons.push(
      `covered mutation score ${pct(coveredScore)} below min ${pct(minCoveredScore)} (${detected} of ${coveredDenominator} covered mutants detected)`,
    );
  }
  if (minCoveredScore !== null && coveredScore === null && validMutants > 0) {
    reasons.push("covered mutation score is undefined (every valid mutant had no coverage) but minCoveredScore is set");
  }
  if (totals.invalid > 0) {
    const message = `${totals.invalid} invalid mutant(s) (compile/runtime errors) excluded from the denominator`;
    if (failOnInvalid) reasons.push(`${message}: the run did not actually test them`);
    else warnings.push(message);
  }
  if (totals.ignored > 0) warnings.push(`${totals.ignored} ignored mutant(s) excluded from the denominator`);
  if (
    baseline !== null &&
    mutationScore !== null &&
    baseline.mutationScore - mutationScore > maxScoreRegression + EPSILON
  ) {
    reasons.push(
      `mutation score regressed ${pct(baseline.mutationScore)} -> ${pct(mutationScore)} (tolerance ${pct(maxScoreRegression)})`,
    );
  }
  const missingBaselineFiles = baseline?.fileScores
    ? Object.keys(baseline.fileScores).filter((file) => !byFile.has(file)).sort()
    : [];
  for (const file of missingBaselineFiles) {
    warnings.push(`baseline file absent from this run: ${file} (baseline score ${pct(baseline!.fileScores![file])})`);
  }

  const worstOffenders = findings
    .filter((finding) => finding.mutationScore !== null)
    .sort((a, b) => (a.mutationScore! - b.mutationScore!) || a.file.localeCompare(b.file))
    .map((finding) => finding.file);

  return {
    verdict: reasons.length === 0 ? "pass" : "fail",
    filesEvaluated: findings.length,
    totalMutants: records.length,
    ...totals,
    detected,
    undetected,
    validMutants,
    mutationScore,
    coveredScore,
    minMutationScore,
    minCoveredScore,
    failOnInvalid,
    globalBreach,
    coveredBreach,
    findings,
    belowFloor: findings.filter((f) => f.status === "below-floor").map((f) => f.file),
    regressed: findings.filter((f) => f.status === "regressed").map((f) => f.file),
    noValidMutants: findings.filter((f) => f.status === "no-valid-mutants").map((f) => f.file),
    survivedMutants,
    equivalentMutants,
    expiredAllowlist,
    staleAllowlist,
    missingBaselineFiles,
    worstOffenders,
    warnings,
    reasons,
  };
}

export function mutationScoreGateExitCode(report: MutationScoreReport): number {
  return report.verdict === "pass" ? 0 : 1;
}

export function renderMutationScoreJson(report: MutationScoreReport, meta: ReportMeta): string {
  return `${JSON.stringify({ ...meta, ...report }, null, 2)}\n`;
}

export function renderMutationScoreMarkdown(report: MutationScoreReport, meta: ReportMeta): string {
  const lines: string[] = [`# Mutation score report — ${meta.suite}`, "", `Generated: ${meta.generatedAt}`, ""];
  lines.push(
    `Verdict: **${report.verdict}** — mutation score ${pct(report.mutationScore)} ` +
      `(min ${pct(report.minMutationScore)}), covered score ${pct(report.coveredScore)}` +
      (report.minCoveredScore !== null ? ` (min ${pct(report.minCoveredScore)})` : "") +
      `, ${report.detected} of ${report.validMutants} valid mutants detected ` +
      `(${report.killed} killed, ${report.timeout} timeout, ${report.survived} survived, ` +
      `${report.noCoverage} no-coverage, ${report.invalid} invalid, ${report.ignored} ignored, ` +
      `${report.equivalentExcluded} allowlisted equivalent) across ${report.filesEvaluated} file(s).`,
    "",
  );
  if (report.reasons.length > 0) {
    lines.push("## Reasons", "", ...report.reasons.map((reason) => `- ${reason}`), "");
  }
  if (report.warnings.length > 0) {
    lines.push("## Warnings", "", ...report.warnings.map((warning) => `- ${warning}`), "");
  }
  lines.push(
    "## Files",
    "",
    "| File | Score | Covered | Detected | Survived | No coverage | Status |",
    "| --- | ---: | ---: | ---: | ---: | ---: | --- |",
    ...report.findings.map(
      (f) =>
        `| ${f.file} | ${pct(f.mutationScore)} | ${pct(f.coveredScore)} | ${f.detected}/${f.valid} | ${f.survived} | ${f.noCoverage} | ${f.status} |`,
    ),
    "",
  );
  if (report.survivedMutants.length > 0) {
    lines.push(
      "## Survived mutants",
      "",
      ...report.survivedMutants.map(
        (m) => `- ${m.file}:${m.line} ${m.mutatorName} (id ${m.id})${m.replacement ? ` -> ${JSON.stringify(m.replacement)}` : ""}`,
      ),
      "",
    );
  }
  if (report.equivalentMutants.length > 0) {
    lines.push(
      "## Allowlisted equivalent mutants",
      "",
      ...report.equivalentMutants.map((m) => `- ${m.file}:${m.line} ${m.mutatorName} (id ${m.id}): ${m.reason}`),
      "",
    );
  }
  return `${lines.join("\n")}\n`;
}
