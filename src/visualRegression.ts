import type { ReportMeta } from "./report.js";

/**
 * Visual regression gate: screenshot comparisons recorded by the caller
 * (Playwright `toHaveScreenshot`, pixelmatch, Percy/Chromatic exports, or
 * any runner that can emit a differing-pixel count) are judged against a
 * team policy. This repo does not capture screenshots itself — it never
 * launches a browser for this gate. `compareRgbaPixels` computes a diff
 * count from two raw RGBA buffers the caller decoded, for runners that
 * hand over pixels instead of a count.
 *
 * Definitions (pinned by test/visualRegression.test.ts):
 * - `diffRatio` is always recomputed as diffPixels / (width * height);
 *   a caller-supplied ratio is never trusted, so a stale ratio cannot
 *   shrink a real diff. Exactly at a threshold passes.
 * - Thresholds are per snapshot with a policy default: `maxDiffRatio`
 *   (default 0.001, i.e. 0.1% of pixels) and optional `maxDiffPixels`;
 *   breaching either fails that snapshot by name. Per-snapshot overrides
 *   replace the defaults field by field.
 * - A missing baseline is a new snapshot that nobody has approved yet:
 *   it fails by name unless `failOnMissingBaseline: false`. A missing
 *   actual (the screenshot was not produced) always fails — a deleted
 *   capture must not pass by absence. Dimension mismatch between
 *   baseline and actual fails by name; diff counts across different
 *   sizes are not comparable and are never rescaled.
 * - Masked pixels (dynamic regions excluded from comparison) are gated
 *   by `maxMaskedRatio` when the policy sets it: masking most of the
 *   page would hide the regression the gate exists to catch.
 * - Allowlist entries suppress a breaching snapshot but must carry a
 *   reason and an expiry date. At or past `expiresAt` the entry no
 *   longer suppresses and is named, so suppressions cannot rot
 *   silently. Judging expiry needs a clock, so evaluating a policy with
 *   an allowlist requires `options.now` — fail-closed, never guessed.
 *   Allowlist entries never suppress missing-actual or dimension
 *   mismatch: those are capture failures, not accepted visual changes.
 * - Against a previous run (`options.previous`), a snapshot whose
 *   diffRatio grew by more than `regressionToleranceRatio` (default
 *   0.0005) is a regression and fails even inside the absolute
 *   threshold — slow visual drift is caught before it crosses the line.
 *   New and removed snapshots vs the previous run are named.
 * - Zero snapshots fails by name: an empty comparison set must not
 *   report a vacuous pass. Malformed records (unknown keys, duplicate
 *   names, diffPixels above the pixel total, negative or non-integer
 *   counts) are rejected fail-closed.
 *
 * The gate judges recorded comparisons; a passing diff ratio does not
 * prove the page looks right — thresholds are team policy, and
 * anti-aliasing noise, font rendering, and animation frames are the
 * caller's capture discipline (freeze animations, pin fonts/viewport).
 */

export interface SnapshotComparison {
  /** Stable snapshot identity, e.g. "checkout/desktop". Unique per run. */
  name: string;
  route?: string;
  viewport?: string;
  width: number;
  height: number;
  /** Baseline dimensions when they differ from the actual capture. */
  baselineWidth?: number;
  baselineHeight?: number;
  diffPixels: number;
  /** Pixels excluded from comparison (masked dynamic regions). */
  maskedPixels?: number;
  /** False when no approved baseline exists yet (new snapshot). Default true. */
  baselinePresent?: boolean;
  /** False when the capture was not produced. Default true. */
  actualPresent?: boolean;
}

export interface VisualThreshold {
  maxDiffRatio?: number;
  maxDiffPixels?: number;
}

export interface VisualAllowlistEntry {
  name: string;
  reason: string;
  /** ISO timestamp; at or past this instant the entry stops suppressing. */
  expiresAt: string;
}

export interface VisualRegressionPolicy {
  /** Default diff-ratio ceiling. Default 0.001. */
  maxDiffRatio?: number;
  /** Optional default diff-pixel ceiling, applied alongside the ratio. */
  maxDiffPixels?: number;
  /** Per-snapshot threshold overrides, keyed by snapshot name. */
  overrides?: Record<string, VisualThreshold>;
  /** Cap on maskedPixels / totalPixels; unset means uncapped. */
  maxMaskedRatio?: number;
  /** Fail on snapshots with no approved baseline. Default true. */
  failOnMissingBaseline?: boolean;
  /** Allowed diffRatio growth vs the previous run. Default 0.0005. */
  regressionToleranceRatio?: number;
  allowlist?: VisualAllowlistEntry[];
}

export type VisualStatus =
  | "pass"
  | "breach"
  | "allowlisted"
  | "expired-allowlist"
  | "missing-baseline"
  | "missing-actual"
  | "dimension-mismatch"
  | "masked-over-cap"
  | "regression";

export interface VisualFinding {
  name: string;
  route: string | null;
  viewport: string | null;
  width: number;
  height: number;
  totalPixels: number;
  diffPixels: number;
  diffRatio: number;
  maskedRatio: number;
  maxDiffRatio: number;
  maxDiffPixels: number | null;
  previousDiffRatio: number | null;
  status: VisualStatus;
  message: string;
}

export interface VisualRegressionReport {
  verdict: "pass" | "fail";
  snapshotsEvaluated: number;
  findings: VisualFinding[];
  breaches: string[];
  allowlisted: string[];
  expiredAllowlist: string[];
  missingBaseline: string[];
  missingActual: string[];
  dimensionMismatch: string[];
  maskedOverCap: string[];
  regressions: string[];
  /** Snapshots present now but absent from the previous run. */
  newSnapshots: string[];
  /** Snapshots in the previous run but absent now. */
  removedSnapshots: string[];
  /** Highest diffRatio first, for triage. */
  worstOffenders: string[];
  reasons: string[];
}

export interface EvaluateVisualOptions {
  /** Required when the policy has an allowlist (expiry is judged against it). */
  now?: string;
  /** Previous run's comparisons, for drift regression detection. */
  previous?: SnapshotComparison[];
}

export interface RgbaDiff {
  width: number;
  height: number;
  totalPixels: number;
  diffPixels: number;
  diffRatio: number;
  /** Largest single-channel absolute delta seen, 0-255. */
  maxChannelDelta: number;
  /** Inclusive bounding box of differing pixels, or null when identical. */
  bounds: { minX: number; minY: number; maxX: number; maxY: number } | null;
}

export interface CompareRgbaOptions {
  /**
   * A pixel counts as differing when any channel delta exceeds this
   * (0-255, default 0 = any difference). Small values absorb
   * anti-aliasing noise; the choice is the caller's policy.
   */
  channelThreshold?: number;
}

/**
 * Diff two raw RGBA buffers of identical dimensions. Alpha is compared
 * like any other channel. Lengths must be exactly width*height*4.
 */
export function compareRgbaPixels(
  baseline: Uint8Array | readonly number[],
  actual: Uint8Array | readonly number[],
  width: number,
  height: number,
  options: CompareRgbaOptions = {},
): RgbaDiff {
  if (!Number.isInteger(width) || width <= 0) throw new Error(`invalid width: ${String(width)}`);
  if (!Number.isInteger(height) || height <= 0) throw new Error(`invalid height: ${String(height)}`);
  const threshold = options.channelThreshold ?? 0;
  if (!Number.isInteger(threshold) || threshold < 0 || threshold > 255) {
    throw new Error(`invalid channelThreshold: ${String(options.channelThreshold)} (expected an integer 0-255)`);
  }
  const expected = width * height * 4;
  if (baseline.length !== expected) {
    throw new Error(`baseline buffer length ${baseline.length} does not match ${width}x${height} RGBA (${expected})`);
  }
  if (actual.length !== expected) {
    throw new Error(`actual buffer length ${actual.length} does not match ${width}x${height} RGBA (${expected})`);
  }
  let diffPixels = 0;
  let maxChannelDelta = 0;
  let bounds: RgbaDiff["bounds"] = null;
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    const offset = pixel * 4;
    let differs = false;
    for (let channel = 0; channel < 4; channel += 1) {
      const a = baseline[offset + channel] as number;
      const b = actual[offset + channel] as number;
      if (!Number.isInteger(a) || a < 0 || a > 255 || !Number.isInteger(b) || b < 0 || b > 255) {
        throw new Error(`invalid channel value at pixel ${pixel} channel ${channel} (expected integers 0-255)`);
      }
      const delta = Math.abs(a - b);
      if (delta > maxChannelDelta) maxChannelDelta = delta;
      if (delta > threshold) differs = true;
    }
    if (differs) {
      diffPixels += 1;
      const x = pixel % width;
      const y = Math.floor(pixel / width);
      bounds =
        bounds === null
          ? { minX: x, minY: y, maxX: x, maxY: y }
          : {
              minX: Math.min(bounds.minX, x),
              minY: Math.min(bounds.minY, y),
              maxX: Math.max(bounds.maxX, x),
              maxY: Math.max(bounds.maxY, y),
            };
    }
  }
  const totalPixels = width * height;
  return { width, height, totalPixels, diffPixels, diffRatio: diffPixels / totalPixels, maxChannelDelta, bounds };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const COMPARISON_KEYS = new Set([
  "name",
  "route",
  "viewport",
  "width",
  "height",
  "baselineWidth",
  "baselineHeight",
  "diffPixels",
  "maskedPixels",
  "baselinePresent",
  "actualPresent",
]);

function checkedPositiveInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`invalid ${label}: ${String(value)} (expected a positive integer)`);
  }
  return value;
}

function checkedCount(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`invalid ${label}: ${String(value)} (expected an integer >= 0)`);
  }
  return value;
}

/** Validate untrusted comparison records (e.g. parsed CLI JSON), fail-closed. */
export function parseSnapshotComparisons(value: unknown, label = "snapshot comparisons"): SnapshotComparison[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be a JSON array of per-snapshot comparison records`);
  const seen = new Set<string>();
  return value.map((entry, index) => {
    if (!isRecord(entry)) throw new Error(`${label}[${index}] must be an object`);
    for (const key of Object.keys(entry)) {
      if (!COMPARISON_KEYS.has(key)) throw new Error(`unknown key in ${label}[${index}]: ${key}`);
    }
    const name = entry.name;
    if (typeof name !== "string" || name.trim().length === 0) {
      throw new Error(`${label}[${index}] requires a non-empty name string`);
    }
    if (seen.has(name)) throw new Error(`duplicate snapshot name in ${label}: ${name}`);
    seen.add(name);
    const width = checkedPositiveInt(entry.width, `${label}[${index}] (${name}) width`);
    const height = checkedPositiveInt(entry.height, `${label}[${index}] (${name}) height`);
    const diffPixels = checkedCount(entry.diffPixels, `${label}[${index}] (${name}) diffPixels`);
    const total = width * height;
    if (diffPixels > total) {
      throw new Error(`${label}[${index}] (${name}) diffPixels ${diffPixels} exceeds total pixels ${total}`);
    }
    const out: SnapshotComparison = { name, width, height, diffPixels };
    for (const key of ["route", "viewport"] as const) {
      if (entry[key] !== undefined) {
        if (typeof entry[key] !== "string" || (entry[key] as string).trim().length === 0) {
          throw new Error(`${label}[${index}] (${name}) ${key} must be a non-empty string`);
        }
        out[key] = entry[key] as string;
      }
    }
    for (const key of ["baselineWidth", "baselineHeight"] as const) {
      if (entry[key] !== undefined) out[key] = checkedPositiveInt(entry[key], `${label}[${index}] (${name}) ${key}`);
    }
    if (entry.maskedPixels !== undefined) {
      const masked = checkedCount(entry.maskedPixels, `${label}[${index}] (${name}) maskedPixels`);
      if (masked > total) {
        throw new Error(`${label}[${index}] (${name}) maskedPixels ${masked} exceeds total pixels ${total}`);
      }
      out.maskedPixels = masked;
    }
    for (const key of ["baselinePresent", "actualPresent"] as const) {
      if (entry[key] !== undefined) {
        if (typeof entry[key] !== "boolean") throw new Error(`${label}[${index}] (${name}) ${key} must be a boolean`);
        out[key] = entry[key] as boolean;
      }
    }
    return out;
  });
}

const POLICY_KEYS = new Set([
  "maxDiffRatio",
  "maxDiffPixels",
  "overrides",
  "maxMaskedRatio",
  "failOnMissingBaseline",
  "regressionToleranceRatio",
  "allowlist",
]);

function checkedRatio(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`invalid ${label}: ${String(value)} (expected a finite number between 0 and 1)`);
  }
  return value;
}

function checkedThreshold(value: unknown, label: string): VisualThreshold {
  if (!isRecord(value)) throw new Error(`${label} must be an object`);
  for (const key of Object.keys(value)) {
    if (key !== "maxDiffRatio" && key !== "maxDiffPixels") throw new Error(`unknown key in ${label}: ${key}`);
  }
  const out: VisualThreshold = {};
  if (value.maxDiffRatio !== undefined) out.maxDiffRatio = checkedRatio(value.maxDiffRatio, `${label}.maxDiffRatio`);
  if (value.maxDiffPixels !== undefined) out.maxDiffPixels = checkedCount(value.maxDiffPixels, `${label}.maxDiffPixels`);
  return out;
}

interface NormalizedPolicy {
  maxDiffRatio: number;
  maxDiffPixels: number | null;
  overrides: Record<string, VisualThreshold>;
  maxMaskedRatio: number | null;
  failOnMissingBaseline: boolean;
  regressionToleranceRatio: number;
  allowlist: VisualAllowlistEntry[];
}

function normalizePolicy(policy: VisualRegressionPolicy): NormalizedPolicy {
  if (!isRecord(policy)) throw new Error("visual regression policy must be an object");
  for (const key of Object.keys(policy)) {
    if (!POLICY_KEYS.has(key)) throw new Error(`unknown visual regression policy key: ${key}`);
  }
  const overrides: Record<string, VisualThreshold> = {};
  if (policy.overrides !== undefined) {
    if (!isRecord(policy.overrides)) throw new Error("visual regression overrides must be an object keyed by snapshot name");
    for (const [name, threshold] of Object.entries(policy.overrides)) {
      if (name.trim().length === 0) throw new Error("visual regression override key must be non-empty");
      overrides[name] = checkedThreshold(threshold, `overrides[${JSON.stringify(name)}]`);
    }
  }
  if (policy.failOnMissingBaseline !== undefined && typeof policy.failOnMissingBaseline !== "boolean") {
    throw new Error("visual regression failOnMissingBaseline must be a boolean");
  }
  const allowlist: VisualAllowlistEntry[] = [];
  if (policy.allowlist !== undefined) {
    if (!Array.isArray(policy.allowlist)) throw new Error("visual regression allowlist must be an array");
    const seen = new Set<string>();
    for (const [index, entry] of policy.allowlist.entries()) {
      if (!isRecord(entry)) throw new Error(`allowlist[${index}] must be an object`);
      for (const key of Object.keys(entry)) {
        if (key !== "name" && key !== "reason" && key !== "expiresAt") {
          throw new Error(`unknown key in allowlist[${index}]: ${key}`);
        }
      }
      if (typeof entry.name !== "string" || entry.name.trim().length === 0) {
        throw new Error(`allowlist[${index}] requires a non-empty name`);
      }
      if (seen.has(entry.name)) throw new Error(`duplicate allowlist entry for snapshot: ${entry.name}`);
      seen.add(entry.name);
      if (typeof entry.reason !== "string" || entry.reason.trim().length === 0) {
        throw new Error(`allowlist[${index}] (${entry.name}) requires a non-empty reason`);
      }
      if (typeof entry.expiresAt !== "string" || Number.isNaN(Date.parse(entry.expiresAt))) {
        throw new Error(`allowlist[${index}] (${entry.name}) requires a valid ISO expiresAt`);
      }
      allowlist.push({ name: entry.name, reason: entry.reason, expiresAt: entry.expiresAt });
    }
  }
  return {
    maxDiffRatio: policy.maxDiffRatio === undefined ? 0.001 : checkedRatio(policy.maxDiffRatio, "maxDiffRatio"),
    maxDiffPixels: policy.maxDiffPixels === undefined ? null : checkedCount(policy.maxDiffPixels, "maxDiffPixels"),
    overrides,
    maxMaskedRatio: policy.maxMaskedRatio === undefined ? null : checkedRatio(policy.maxMaskedRatio, "maxMaskedRatio"),
    failOnMissingBaseline: policy.failOnMissingBaseline ?? true,
    regressionToleranceRatio:
      policy.regressionToleranceRatio === undefined
        ? 0.0005
        : checkedRatio(policy.regressionToleranceRatio, "regressionToleranceRatio"),
    allowlist,
  };
}

/** Validate an untrusted policy value (e.g. parsed CLI JSON), fail-closed. */
export function parseVisualRegressionPolicy(value: unknown): VisualRegressionPolicy {
  if (!isRecord(value)) throw new Error("visual regression policy must be a JSON object");
  normalizePolicy(value as VisualRegressionPolicy);
  return value as VisualRegressionPolicy;
}

function pct(ratio: number): string {
  return `${(ratio * 100).toFixed(4)}%`;
}

export function evaluateVisualRegression(
  comparisons: SnapshotComparison[],
  policy: VisualRegressionPolicy,
  options: EvaluateVisualOptions = {},
): VisualRegressionReport {
  const records = parseSnapshotComparisons(comparisons, "snapshot comparisons");
  const previous =
    options.previous === undefined ? undefined : parseSnapshotComparisons(options.previous, "previous snapshot comparisons");
  const normalized = normalizePolicy(policy);
  let nowMs: number | null = null;
  if (normalized.allowlist.length > 0) {
    if (options.now === undefined || Number.isNaN(Date.parse(options.now))) {
      throw new Error("visual regression allowlist expiry requires options.now (a valid ISO timestamp)");
    }
    nowMs = Date.parse(options.now);
  }
  const allowByName = new Map(normalized.allowlist.map((entry) => [entry.name, entry]));
  const previousByName = new Map((previous ?? []).map((r) => [r.name, r.diffPixels / (r.width * r.height)]));
  const currentNames = new Set(records.map((r) => r.name));

  const findings: VisualFinding[] = [];
  const reasons: string[] = [];
  if (records.length === 0) {
    reasons.push("no snapshots evaluated; an empty comparison set does not pass");
  }

  for (const record of [...records].sort((a, b) => a.name.localeCompare(b.name))) {
    const totalPixels = record.width * record.height;
    const diffRatio = record.diffPixels / totalPixels;
    const maskedRatio = (record.maskedPixels ?? 0) / totalPixels;
    const override = normalized.overrides[record.name] ?? {};
    const maxDiffRatio = override.maxDiffRatio ?? normalized.maxDiffRatio;
    const maxDiffPixels = override.maxDiffPixels ?? normalized.maxDiffPixels;
    const previousDiffRatio = previousByName.get(record.name) ?? null;
    const base = {
      name: record.name,
      route: record.route ?? null,
      viewport: record.viewport ?? null,
      width: record.width,
      height: record.height,
      totalPixels,
      diffPixels: record.diffPixels,
      diffRatio,
      maskedRatio,
      maxDiffRatio,
      maxDiffPixels,
      previousDiffRatio,
    };

    const dimensionMismatch =
      (record.baselineWidth !== undefined && record.baselineWidth !== record.width) ||
      (record.baselineHeight !== undefined && record.baselineHeight !== record.height);
    const ratioBreach = diffRatio > maxDiffRatio;
    const pixelBreach = maxDiffPixels !== null && record.diffPixels > maxDiffPixels;
    const maskedBreach = normalized.maxMaskedRatio !== null && maskedRatio > normalized.maxMaskedRatio;
    const regression =
      previousDiffRatio !== null && diffRatio - previousDiffRatio > normalized.regressionToleranceRatio;

    let status: VisualStatus;
    let message: string;
    if (record.actualPresent === false) {
      status = "missing-actual";
      message = `${record.name} actual screenshot missing; a deleted capture does not pass by absence`;
    } else if (dimensionMismatch) {
      status = "dimension-mismatch";
      message =
        `${record.name} dimension mismatch: baseline ${record.baselineWidth ?? record.width}x${record.baselineHeight ?? record.height} ` +
        `vs actual ${record.width}x${record.height}; diff counts across sizes are not comparable`;
    } else if (record.baselinePresent === false && normalized.failOnMissingBaseline) {
      status = "missing-baseline";
      message = `${record.name} has no approved baseline; approve the new snapshot before it can pass`;
    } else if (ratioBreach || pixelBreach || maskedBreach || regression) {
      const parts: string[] = [];
      if (ratioBreach) parts.push(`diff ratio ${pct(diffRatio)} exceeds max ${pct(maxDiffRatio)}`);
      if (pixelBreach) parts.push(`diff pixels ${record.diffPixels} exceed max ${maxDiffPixels}`);
      if (maskedBreach) parts.push(`masked ratio ${pct(maskedRatio)} exceeds cap ${pct(normalized.maxMaskedRatio as number)}`);
      if (regression) {
        parts.push(
          `diff ratio regressed ${pct(previousDiffRatio as number)} -> ${pct(diffRatio)} ` +
            `(tolerance ${pct(normalized.regressionToleranceRatio)})`,
        );
      }
      const allow = allowByName.get(record.name);
      if (allow && nowMs !== null && nowMs < Date.parse(allow.expiresAt)) {
        status = "allowlisted";
        message = `${record.name} ${parts.join("; ")} (allowlisted until ${allow.expiresAt}: ${allow.reason})`;
      } else if (allow) {
        status = "expired-allowlist";
        message = `${record.name} ${parts.join("; ")}; allowlist entry expired at ${allow.expiresAt} (${allow.reason})`;
      } else if (maskedBreach && !ratioBreach && !pixelBreach && !regression) {
        status = "masked-over-cap";
        message = `${record.name} ${parts.join("; ")}`;
      } else if (regression && !ratioBreach && !pixelBreach && !maskedBreach) {
        status = "regression";
        message = `${record.name} ${parts.join("; ")}`;
      } else {
        status = "breach";
        message = `${record.name} ${parts.join("; ")} (${record.diffPixels} of ${totalPixels} pixels differ)`;
      }
    } else if (record.baselinePresent === false) {
      status = "pass";
      message = `${record.name} has no baseline yet (allowed by policy); diff ratio ${pct(diffRatio)} within max ${pct(maxDiffRatio)}`;
    } else {
      status = "pass";
      message = `${record.name} diff ratio ${pct(diffRatio)} within max ${pct(maxDiffRatio)} (${record.diffPixels} of ${totalPixels} pixels differ)`;
    }
    findings.push({ ...base, status, message });
    if (status !== "pass" && status !== "allowlisted") reasons.push(message);
  }

  const named = (status: VisualStatus) => findings.filter((f) => f.status === status).map((f) => f.name);
  const worstOffenders = [...findings]
    .sort((a, b) => b.diffRatio - a.diffRatio || a.name.localeCompare(b.name))
    .map((f) => f.name);
  return {
    verdict: reasons.length > 0 ? "fail" : "pass",
    snapshotsEvaluated: records.length,
    findings,
    breaches: named("breach"),
    allowlisted: named("allowlisted"),
    expiredAllowlist: named("expired-allowlist"),
    missingBaseline: named("missing-baseline"),
    missingActual: named("missing-actual"),
    dimensionMismatch: named("dimension-mismatch"),
    maskedOverCap: named("masked-over-cap"),
    regressions: named("regression"),
    newSnapshots: previous ? records.filter((r) => !previousByName.has(r.name)).map((r) => r.name).sort() : [],
    removedSnapshots: previous
      ? (previous ?? []).filter((r) => !currentNames.has(r.name)).map((r) => r.name).sort()
      : [],
    worstOffenders,
    reasons,
  };
}

/** CI gate semantics: any breach, missing capture, or regression fails. */
export function visualRegressionGateExitCode(report: VisualRegressionReport): 0 | 1 {
  return report.verdict === "fail" ? 1 : 0;
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function renderVisualRegressionMarkdown(report: VisualRegressionReport, meta: ReportMeta): string {
  const lines: string[] = [
    `# Visual regression report — ${meta.suite}`,
    "",
    `Generated: ${meta.generatedAt}`,
    `Verdict: ${report.verdict} · snapshots evaluated: ${report.snapshotsEvaluated}`,
    "",
    "| snapshot | status | diff pixels | diff ratio | max ratio | masked | previous ratio |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: |",
    ...report.findings.map(
      (f) =>
        `| ${escapeCell(f.name)} | ${f.status} | ${f.diffPixels}/${f.totalPixels} | ${pct(f.diffRatio)} | ${pct(f.maxDiffRatio)} | ${pct(f.maskedRatio)} | ${f.previousDiffRatio === null ? "-" : pct(f.previousDiffRatio)} |`,
    ),
    "",
  ];
  if (report.allowlisted.length > 0) lines.push(`Allowlisted: ${report.allowlisted.join(", ")}`, "");
  if (report.newSnapshots.length > 0) lines.push(`New snapshots (no previous run): ${report.newSnapshots.join(", ")}`, "");
  if (report.removedSnapshots.length > 0) {
    lines.push(`Removed snapshots (previous run only): ${report.removedSnapshots.join(", ")}`, "");
  }
  if (report.reasons.length === 0) {
    lines.push("All snapshots within their visual diff thresholds.", "");
  } else {
    lines.push("## Failures", "", ...report.reasons.map((r) => `- ${escapeCell(r)}`), "");
  }
  lines.push(
    "Comparisons are caller-recorded inputs; this harness does not capture screenshots itself.",
    "Diff ratios are recomputed from pixel counts. Exactly at a threshold passes.",
    "",
  );
  return lines.join("\n");
}

export function renderVisualRegressionJson(report: VisualRegressionReport, meta: ReportMeta): string {
  return `${JSON.stringify({ suite: meta.suite, generatedAt: meta.generatedAt, visualRegression: report }, null, 2)}\n`;
}
