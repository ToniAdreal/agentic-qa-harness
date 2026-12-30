import type { ReportMeta } from "./report.js";

/**
 * Accessibility (WCAG) audit gate: per-route audit results recorded by
 * the caller (axe-core via Playwright, Lighthouse accessibility audit,
 * or any runner that can emit rule id + impact + node selectors) are
 * judged against a team policy. This repo does not run an audit
 * itself — it never launches a browser for this gate; `parseAxeAudit`
 * converts one axe-core result object into the audit shape, and the
 * caller records the numbers.
 *
 * Definitions (pinned by test/accessibility.test.ts):
 * - Scope is by WCAG level: violations at or below `targetLevel`
 *   (default AA) count; violations above it — and axe "best-practice"
 *   rules with no WCAG tag — are named in `outOfScope` and never fail
 *   the gate. Raising the target to AAA brings them into scope.
 * - Budgets count node instances, not rules: one color-contrast rule
 *   hitting 12 elements is 12 instances. `maxInstancesByImpact`
 *   defaults to { critical: 0, serious: 0 }; moderate/minor are
 *   unlimited unless the policy caps them. Exactly at a cap passes.
 * - Allowlist entries suppress a rule (optionally per route) but must
 *   carry a reason and an expiry date. An entry at or past
 *   `expiresAt` no longer suppresses: the violation counts again and
 *   the expired entry is named, so suppressions cannot rot silently.
 *   Judging expiry needs a clock, so evaluating a policy with an
 *   allowlist requires `options.now` — fail-closed, never guessed.
 * - Baseline regression fingerprints each instance as
 *   route|ruleId|node selector. Counted instances absent from the
 *   baseline are `newViolations` and fail the gate unless
 *   `failOnNewViolations: false`; baseline instances gone now are
 *   named in `fixedViolations`. Allowlisted and out-of-scope
 *   instances never count as new.
 * - `incomplete` results (axe could not decide; needs manual review)
 *   are named with their instance count. They fail only when the
 *   policy sets `failOnIncomplete` or caps them with
 *   `maxIncompleteInstances`.
 * - Zero audited routes fails by name: an empty audit set must not
 *   report a vacuous pass. Malformed records (unknown keys, duplicate
 *   routes, duplicate rule per route, empty node list, bad impact or
 *   level) are rejected fail-closed.
 *
 * The gate judges recorded results; it does not certify WCAG
 * conformance. Automated rules cover only part of WCAG — keyboard
 * operability, focus order, and meaningful sequence still need
 * manual testing, which is what `incomplete` is for.
 */

export type WcagLevel = "A" | "AA" | "AAA" | "best-practice";
export type A11yImpact = "minor" | "moderate" | "serious" | "critical";

export const A11Y_IMPACTS: readonly A11yImpact[] = ["minor", "moderate", "serious", "critical"];

const LEVEL_RANK: Record<WcagLevel, number> = { A: 1, AA: 2, AAA: 3, "best-practice": 4 };

export interface A11yViolation {
  ruleId: string;
  level: WcagLevel;
  impact: A11yImpact;
  /** Node selectors (axe target paths); at least one per violation. */
  nodes: string[];
  /** WCAG success criteria, e.g. ["1.4.3"]. */
  wcagCriteria?: string[];
  help?: string;
}

export interface RouteAudit {
  route: string;
  violations: A11yViolation[];
  /** Results the auditor could not decide; needs manual review. */
  incomplete?: A11yViolation[];
}

export interface A11yAllowlistEntry {
  ruleId: string;
  /** Omit to suppress the rule on every route. */
  route?: string;
  reason: string;
  /** ISO timestamp; at or past this instant the entry stops suppressing. */
  expiresAt: string;
}

export interface AccessibilityPolicy {
  /** Highest WCAG level in scope. Default "AA". */
  targetLevel?: "A" | "AA" | "AAA";
  /** Instance caps per impact; merged over { critical: 0, serious: 0 }. */
  maxInstancesByImpact?: Partial<Record<A11yImpact, number>>;
  allowlist?: A11yAllowlistEntry[];
  /** Fail when incomplete (needs-review) results exist. Default false. */
  failOnIncomplete?: boolean;
  /** Cap on incomplete instances; exactly at the cap passes. */
  maxIncompleteInstances?: number;
  /** Fail on counted instances absent from the baseline. Default true when a baseline is given. */
  failOnNewViolations?: boolean;
}

export type A11yDisposition = "counted" | "allowlisted" | "expired-allowlist" | "out-of-scope";

export interface A11yViolationFinding {
  route: string;
  ruleId: string;
  level: WcagLevel;
  impact: A11yImpact;
  instances: number;
  nodes: string[];
  wcagCriteria: string[];
  disposition: A11yDisposition;
  message: string;
}

export interface AccessibilityReport {
  verdict: "pass" | "fail";
  targetLevel: "A" | "AA" | "AAA";
  routesEvaluated: number;
  /** In-scope, non-suppressed node instances. */
  countedInstances: number;
  countedByImpact: Record<A11yImpact, number>;
  findings: A11yViolationFinding[];
  /** Named "route ruleId" pairs suppressed by a live allowlist entry. */
  allowlisted: string[];
  /** Named "route ruleId" pairs whose allowlist entry has expired. */
  expiredAllowlist: string[];
  /** Named "route ruleId (level)" pairs above the target level. */
  outOfScope: string[];
  incompleteInstances: number;
  /** Named "route ruleId" incomplete pairs needing manual review. */
  incomplete: string[];
  /** Fingerprints route|ruleId|node counted now but absent from baseline. */
  newViolations: string[];
  /** Fingerprints present in the baseline and gone now. */
  fixedViolations: string[];
  reasons: string[];
}

const POLICY_KEYS: ReadonlySet<string> = new Set([
  "targetLevel",
  "maxInstancesByImpact",
  "allowlist",
  "failOnIncomplete",
  "maxIncompleteInstances",
  "failOnNewViolations",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseViolation(value: unknown, label: string): A11yViolation {
  if (!isRecord(value)) throw new Error(`${label} must be an object`);
  const allowed = new Set(["ruleId", "level", "impact", "nodes", "wcagCriteria", "help"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`unknown accessibility violation key in ${label}: ${key}`);
  }
  const { ruleId, level, impact, nodes, wcagCriteria, help } = value;
  if (typeof ruleId !== "string" || ruleId.trim().length === 0) {
    throw new Error(`${label} requires a non-empty ruleId string`);
  }
  if (level !== "A" && level !== "AA" && level !== "AAA" && level !== "best-practice") {
    throw new Error(`invalid WCAG level in ${label} (${ruleId}): ${String(level)} (expected A, AA, AAA, or best-practice)`);
  }
  if (!(A11Y_IMPACTS as readonly string[]).includes(impact as string)) {
    throw new Error(`invalid impact in ${label} (${ruleId}): ${String(impact)} (expected one of ${A11Y_IMPACTS.join(", ")})`);
  }
  if (!Array.isArray(nodes) || nodes.length === 0 || nodes.some((n) => typeof n !== "string" || n.trim().length === 0)) {
    throw new Error(`${label} (${ruleId}) requires a non-empty nodes array of selector strings`);
  }
  if (new Set(nodes).size !== nodes.length) {
    throw new Error(`${label} (${ruleId}) lists a duplicate node selector`);
  }
  let criteria: string[] | undefined;
  if (wcagCriteria !== undefined) {
    if (!Array.isArray(wcagCriteria) || wcagCriteria.some((c) => typeof c !== "string" || !/^\d+\.\d+\.\d+$/.test(c))) {
      throw new Error(`${label} (${ruleId}) wcagCriteria must be success-criterion strings like "1.4.3"`);
    }
    criteria = [...wcagCriteria];
  }
  if (help !== undefined && typeof help !== "string") {
    throw new Error(`${label} (${ruleId}) help must be a string`);
  }
  return {
    ruleId,
    level,
    impact: impact as A11yImpact,
    nodes: [...nodes],
    ...(criteria === undefined ? {} : { wcagCriteria: criteria }),
    ...(help === undefined ? {} : { help }),
  };
}

function parseViolationList(value: unknown, label: string): A11yViolation[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array of violations`);
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const violation = parseViolation(entry, `${label}[${index}]`);
    if (seen.has(violation.ruleId)) {
      throw new Error(`duplicate rule ${violation.ruleId} in ${label}; merge its nodes into one entry`);
    }
    seen.add(violation.ruleId);
    return violation;
  });
}

/** Validate untrusted per-route audit records (e.g. parsed CLI JSON), fail-closed. */
export function parseRouteAudits(value: unknown, label = "route audits"): RouteAudit[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be a JSON array of per-route audit records`);
  const seen = new Set<string>();
  return value.map((entry, index) => {
    if (!isRecord(entry)) throw new Error(`${label}[${index}] must be an object`);
    for (const key of Object.keys(entry)) {
      if (key !== "route" && key !== "violations" && key !== "incomplete") {
        throw new Error(`unknown accessibility audit key in ${label}[${index}]: ${key}`);
      }
    }
    const { route, violations, incomplete } = entry;
    if (typeof route !== "string" || route.trim().length === 0) {
      throw new Error(`${label}[${index}] requires a non-empty route string`);
    }
    if (seen.has(route)) throw new Error(`duplicate route in ${label}: ${route}`);
    seen.add(route);
    return {
      route,
      violations: parseViolationList(violations, `${label}[${index}] (${route}) violations`),
      ...(incomplete === undefined
        ? {}
        : { incomplete: parseViolationList(incomplete, `${label}[${index}] (${route}) incomplete`) }),
    };
  });
}

interface NormalizedPolicy {
  targetLevel: "A" | "AA" | "AAA";
  maxInstancesByImpact: Partial<Record<A11yImpact, number>>;
  allowlist: A11yAllowlistEntry[];
  failOnIncomplete: boolean;
  maxIncompleteInstances: number | undefined;
  failOnNewViolations: boolean;
}

function checkedCap(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`invalid ${label}: ${String(value)} (expected an integer >= 0)`);
  }
  return value;
}

function normalizePolicy(policy: AccessibilityPolicy): NormalizedPolicy {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
    throw new Error("accessibility policy must be an object");
  }
  for (const key of Object.keys(policy)) {
    if (!POLICY_KEYS.has(key)) throw new Error(`unknown accessibility policy key: ${key}`);
  }
  const targetLevel = policy.targetLevel ?? "AA";
  if (targetLevel !== "A" && targetLevel !== "AA" && targetLevel !== "AAA") {
    throw new Error(`invalid targetLevel: ${String(policy.targetLevel)} (expected A, AA, or AAA)`);
  }
  const caps: Partial<Record<A11yImpact, number>> = { critical: 0, serious: 0 };
  if (policy.maxInstancesByImpact !== undefined) {
    if (!isRecord(policy.maxInstancesByImpact)) {
      throw new Error("maxInstancesByImpact must be an object keyed by impact");
    }
    for (const [impact, cap] of Object.entries(policy.maxInstancesByImpact)) {
      if (!(A11Y_IMPACTS as readonly string[]).includes(impact)) {
        throw new Error(`unknown impact in maxInstancesByImpact: ${impact}`);
      }
      caps[impact as A11yImpact] = checkedCap(cap, `maxInstancesByImpact.${impact}`);
    }
  }
  const allowlist = policy.allowlist ?? [];
  if (!Array.isArray(allowlist)) throw new Error("allowlist must be an array of entries");
  for (const [index, entry] of allowlist.entries()) {
    if (!isRecord(entry)) throw new Error(`allowlist[${index}] must be an object`);
    for (const key of Object.keys(entry)) {
      if (!["ruleId", "route", "reason", "expiresAt"].includes(key)) {
        throw new Error(`unknown allowlist key in allowlist[${index}]: ${key}`);
      }
    }
    if (typeof entry.ruleId !== "string" || entry.ruleId.trim().length === 0) {
      throw new Error(`allowlist[${index}] requires a non-empty ruleId`);
    }
    if (entry.route !== undefined && (typeof entry.route !== "string" || entry.route.trim().length === 0)) {
      throw new Error(`allowlist[${index}] route must be a non-empty string when present`);
    }
    if (typeof entry.reason !== "string" || entry.reason.trim().length === 0) {
      throw new Error(`allowlist[${index}] (${entry.ruleId}) requires a reason; silent suppressions are not allowed`);
    }
    if (typeof entry.expiresAt !== "string" || Number.isNaN(Date.parse(entry.expiresAt))) {
      throw new Error(`allowlist[${index}] (${entry.ruleId}) requires a valid ISO expiresAt timestamp`);
    }
  }
  for (const flag of ["failOnIncomplete", "failOnNewViolations"] as const) {
    if (policy[flag] !== undefined && typeof policy[flag] !== "boolean") {
      throw new Error(`accessibility policy ${flag} must be a boolean`);
    }
  }
  return {
    targetLevel,
    maxInstancesByImpact: caps,
    allowlist,
    failOnIncomplete: policy.failOnIncomplete ?? false,
    maxIncompleteInstances:
      policy.maxIncompleteInstances === undefined
        ? undefined
        : checkedCap(policy.maxIncompleteInstances, "maxIncompleteInstances"),
    failOnNewViolations: policy.failOnNewViolations ?? true,
  };
}

/** Validate an untrusted policy value (e.g. parsed CLI JSON), fail-closed. */
export function parseAccessibilityPolicy(value: unknown): AccessibilityPolicy {
  if (!isRecord(value)) throw new Error("accessibility policy must be a JSON object");
  const policy = value as AccessibilityPolicy;
  normalizePolicy(policy);
  return policy;
}

/**
 * Convert one axe-core result object (the `violations` / `incomplete`
 * arrays axe.run returns) into a RouteAudit for `route`. Level comes
 * from the wcag2a / wcag21aa / wcag22aaa style tags; a rule with no
 * WCAG level tag is "best-practice". Success criteria come from tags
 * like wcag143 (1.4.3) and wcag1410 (1.4.10). Node identity is the
 * axe target path joined with " >> " (iframe/shadow boundaries).
 */
export function parseAxeAudit(route: string, axeResult: unknown): RouteAudit {
  if (typeof route !== "string" || route.trim().length === 0) {
    throw new Error("parseAxeAudit requires a non-empty route string");
  }
  if (!isRecord(axeResult)) throw new Error("axe result must be an object with violations/incomplete arrays");
  const convert = (value: unknown, label: string): A11yViolation[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new Error(`axe ${label} must be an array`);
    return value.map((entry, index) => {
      if (!isRecord(entry)) throw new Error(`axe ${label}[${index}] must be an object`);
      const id = entry.id;
      if (typeof id !== "string" || id.trim().length === 0) {
        throw new Error(`axe ${label}[${index}] requires a non-empty id`);
      }
      const impact = entry.impact;
      if (!(A11Y_IMPACTS as readonly string[]).includes(impact as string)) {
        throw new Error(`axe ${label} (${id}) has no usable impact: ${String(impact)}; record it explicitly before gating`);
      }
      const tags = Array.isArray(entry.tags) ? entry.tags.filter((t): t is string => typeof t === "string") : [];
      let level: WcagLevel = "best-practice";
      for (const tag of tags) {
        const match = /^wcag\d+(a{1,3})$/.exec(tag);
        if (match) {
          const candidate = match[1].toUpperCase() as WcagLevel;
          if (LEVEL_RANK[candidate] > LEVEL_RANK[level] || level === "best-practice") level = candidate;
        }
      }
      const criteria: string[] = [];
      for (const tag of tags) {
        const match = /^wcag(\d)(\d)(\d+)$/.exec(tag);
        if (match) criteria.push(`${match[1]}.${match[2]}.${match[3]}`);
      }
      const rawNodes = entry.nodes;
      if (!Array.isArray(rawNodes) || rawNodes.length === 0) {
        throw new Error(`axe ${label} (${id}) has no nodes; an instance-less violation cannot be gated`);
      }
      const nodes = rawNodes.map((node, nodeIndex) => {
        if (!isRecord(node) || !Array.isArray(node.target) || node.target.length === 0) {
          throw new Error(`axe ${label} (${id}) node ${nodeIndex} has no target path`);
        }
        return node.target.map((part) => String(part)).join(" >> ");
      });
      return {
        ruleId: id,
        level,
        impact: impact as A11yImpact,
        nodes,
        ...(criteria.length > 0 ? { wcagCriteria: criteria } : {}),
        ...(typeof entry.help === "string" ? { help: entry.help } : {}),
      };
    });
  };
  const violations = convert(axeResult.violations, "violations");
  const incomplete = convert(axeResult.incomplete, "incomplete");
  return parseRouteAudits([{ route, violations, ...(incomplete.length > 0 ? { incomplete } : {}) }], "axe audit")[0];
}

export interface EvaluateAccessibilityOptions {
  baseline?: RouteAudit[];
  /** ISO timestamp used to judge allowlist expiry; required with an allowlist. */
  now?: string;
}

function fingerprint(route: string, ruleId: string, node: string): string {
  return `${route}|${ruleId}|${node}`;
}

export function evaluateAccessibilityGate(
  audits: RouteAudit[],
  policy: AccessibilityPolicy = {},
  options: EvaluateAccessibilityOptions = {},
): AccessibilityReport {
  const records = parseRouteAudits(audits, "current route audits");
  const baselineRecords =
    options.baseline === undefined ? undefined : parseRouteAudits(options.baseline, "baseline route audits");
  const normalized = normalizePolicy(policy);
  let nowMs: number | undefined;
  if (options.now !== undefined) {
    nowMs = Date.parse(options.now);
    if (Number.isNaN(nowMs)) throw new Error(`invalid now timestamp: ${options.now}`);
  }
  if (normalized.allowlist.length > 0 && nowMs === undefined) {
    throw new Error("accessibility allowlist expiry cannot be judged without options.now; pass the evaluation time explicitly");
  }

  const reasons: string[] = [];
  const findings: A11yViolationFinding[] = [];
  const countedByImpact: Record<A11yImpact, number> = { minor: 0, moderate: 0, serious: 0, critical: 0 };
  const contributors: Record<A11yImpact, string[]> = { minor: [], moderate: [], serious: [], critical: [] };
  const countedFingerprints = new Set<string>();
  let incompleteInstances = 0;
  const incompleteNames: string[] = [];

  if (records.length === 0) {
    reasons.push("no routes were audited; an empty audit set cannot pass the accessibility gate");
  }

  for (const record of [...records].sort((a, b) => a.route.localeCompare(b.route))) {
    for (const violation of record.violations) {
      const instances = violation.nodes.length;
      const criteria = violation.wcagCriteria ?? [];
      const criteriaText = criteria.length > 0 ? ` (WCAG ${criteria.join(", ")})` : "";
      let disposition: A11yDisposition;
      let message: string;
      if (LEVEL_RANK[violation.level] > LEVEL_RANK[normalized.targetLevel]) {
        disposition = "out-of-scope";
        message = `${record.route} ${violation.ruleId}${criteriaText} is ${violation.level}, above target ${normalized.targetLevel}; named, not counted`;
      } else {
        const matching = normalized.allowlist.filter(
          (entry) => entry.ruleId === violation.ruleId && (entry.route === undefined || entry.route === record.route),
        );
        const live = matching.find((entry) => Date.parse(entry.expiresAt) > (nowMs as number));
        if (live) {
          disposition = "allowlisted";
          message = `${record.route} ${violation.ruleId}${criteriaText} suppressed by allowlist until ${live.expiresAt}: ${live.reason}`;
        } else if (matching.length > 0) {
          disposition = "expired-allowlist";
          const expired = matching[0];
          message = `${record.route} ${violation.ruleId}${criteriaText} allowlist entry expired at ${expired.expiresAt} (${expired.reason}); ${instances} ${violation.impact} instance(s) count again`;
          reasons.push(message);
        } else {
          disposition = "counted";
          message = `${record.route} ${violation.ruleId}${criteriaText}: ${instances} ${violation.impact} instance(s) at level ${violation.level}`;
        }
      }
      if (disposition === "counted" || disposition === "expired-allowlist") {
        countedByImpact[violation.impact] += instances;
        contributors[violation.impact].push(`${record.route} ${violation.ruleId} x${instances}`);
        for (const node of violation.nodes) {
          countedFingerprints.add(fingerprint(record.route, violation.ruleId, node));
        }
      }
      findings.push({
        route: record.route,
        ruleId: violation.ruleId,
        level: violation.level,
        impact: violation.impact,
        instances,
        nodes: [...violation.nodes],
        wcagCriteria: criteria,
        disposition,
        message,
      });
    }
    for (const item of record.incomplete ?? []) {
      incompleteInstances += item.nodes.length;
      incompleteNames.push(`${record.route} ${item.ruleId} x${item.nodes.length}`);
    }
  }

  for (const impact of A11Y_IMPACTS) {
    const cap = normalized.maxInstancesByImpact[impact];
    if (cap !== undefined && countedByImpact[impact] > cap) {
      reasons.push(
        `${impact} accessibility instances ${countedByImpact[impact]} exceed budget ${cap} (${contributors[impact].join(", ")})`,
      );
    }
  }

  if (incompleteInstances > 0 && normalized.failOnIncomplete) {
    reasons.push(
      `incomplete accessibility results need manual review and failOnIncomplete is on: ${incompleteNames.join(", ")}`,
    );
  }
  if (
    normalized.maxIncompleteInstances !== undefined &&
    incompleteInstances > normalized.maxIncompleteInstances
  ) {
    reasons.push(
      `incomplete accessibility instances ${incompleteInstances} exceed budget ${normalized.maxIncompleteInstances} (${incompleteNames.join(", ")})`,
    );
  }

  let newViolations: string[] = [];
  let fixedViolations: string[] = [];
  if (baselineRecords !== undefined) {
    const baselineFingerprints = new Set<string>();
    for (const record of baselineRecords) {
      for (const violation of record.violations) {
        if (LEVEL_RANK[violation.level] > LEVEL_RANK[normalized.targetLevel]) continue;
        for (const node of violation.nodes) {
          baselineFingerprints.add(fingerprint(record.route, violation.ruleId, node));
        }
      }
    }
    newViolations = [...countedFingerprints].filter((fp) => !baselineFingerprints.has(fp)).sort();
    fixedViolations = [...baselineFingerprints].filter((fp) => !countedFingerprints.has(fp)).sort();
    if (newViolations.length > 0 && normalized.failOnNewViolations) {
      reasons.push(`new accessibility violations vs baseline: ${newViolations.join(", ")}`);
    }
  }

  const named = (disposition: A11yDisposition) =>
    findings.filter((f) => f.disposition === disposition).map((f) => `${f.route} ${f.ruleId}`);
  return {
    verdict: reasons.length > 0 ? "fail" : "pass",
    targetLevel: normalized.targetLevel,
    routesEvaluated: records.length,
    countedInstances: A11Y_IMPACTS.reduce((sum, impact) => sum + countedByImpact[impact], 0),
    countedByImpact,
    findings,
    allowlisted: named("allowlisted"),
    expiredAllowlist: named("expired-allowlist"),
    outOfScope: findings
      .filter((f) => f.disposition === "out-of-scope")
      .map((f) => `${f.route} ${f.ruleId} (${f.level})`),
    incompleteInstances,
    incomplete: incompleteNames,
    newViolations,
    fixedViolations,
    reasons,
  };
}

/** CI gate semantics: any budget breach, expired suppression, or new violation fails. */
export function accessibilityGateExitCode(report: AccessibilityReport): 0 | 1 {
  return report.verdict === "fail" ? 1 : 0;
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function renderAccessibilityMarkdown(report: AccessibilityReport, meta: ReportMeta): string {
  const lines: string[] = [
    `# Accessibility audit report — ${meta.suite}`,
    "",
    `Generated: ${meta.generatedAt}`,
    `Verdict: ${report.verdict} · target level: WCAG ${report.targetLevel} · routes evaluated: ${report.routesEvaluated} · counted instances: ${report.countedInstances} (critical ${report.countedByImpact.critical}, serious ${report.countedByImpact.serious}, moderate ${report.countedByImpact.moderate}, minor ${report.countedByImpact.minor})`,
    "",
    "| route | rule | level | impact | instances | disposition | WCAG |",
    "| --- | --- | --- | --- | ---: | --- | --- |",
    ...report.findings.map(
      (f) =>
        `| ${escapeCell(f.route)} | ${escapeCell(f.ruleId)} | ${f.level} | ${f.impact} | ${f.instances} | ${f.disposition} | ${f.wcagCriteria.join(", ") || "-"} |`,
    ),
    "",
  ];
  if (report.allowlisted.length > 0) lines.push(`Allowlisted (suppressed): ${report.allowlisted.join(", ")}`, "");
  if (report.outOfScope.length > 0) lines.push(`Out of scope (above target): ${report.outOfScope.join(", ")}`, "");
  if (report.incomplete.length > 0) {
    lines.push(`Incomplete, needs manual review: ${report.incomplete.join(", ")}`, "");
  }
  if (report.newViolations.length > 0) lines.push(`New vs baseline: ${report.newViolations.join(", ")}`, "");
  if (report.fixedViolations.length > 0) lines.push(`Fixed vs baseline: ${report.fixedViolations.join(", ")}`, "");
  if (report.reasons.length === 0) {
    lines.push(`All audited routes are within the WCAG ${report.targetLevel} accessibility policy.`, "");
  } else {
    lines.push("## Failures", "", ...report.reasons.map((r) => `- ${escapeCell(r)}`), "");
  }
  lines.push(
    "Audit results are caller-recorded inputs; this harness does not run an accessibility audit itself.",
    "Automated rules cover only part of WCAG; incomplete results and manual checks (keyboard, focus order) still apply.",
    "",
  );
  return lines.join("\n");
}

export function renderAccessibilityJson(report: AccessibilityReport, meta: ReportMeta): string {
  return `${JSON.stringify({ suite: meta.suite, generatedAt: meta.generatedAt, accessibility: report }, null, 2)}\n`;
}
