/**
 * Quarantine lifecycle governance over the flake quarantine list.
 *
 * `analyzeRuns` (src/flake.ts) decides which tests are flaky enough to
 * quarantine, but a quarantine with no owner and no expiry rots: the
 * test stays isolated forever and nobody is accountable for fixing it.
 * This module is the ledger and gate around that list:
 *
 * - Every quarantine is a ledger entry with a reason, an owner, the
 *   date it started, the date it expires, and the flake-rate snapshot
 *   that justified it. A test can have at most one *active* entry.
 * - Expiry is a gate input, not a suggestion. At `expiresAt` the entry
 *   is expired; a configurable grace period downgrades that to a
 *   warning, and once `expiresAt + graceDays` is reached the gate
 *   fails and names the rotten entries.
 * - Fix verification: when the recent runs show an active-quarantined
 *   test passing `verificationStreak` times in a row (trailing,
 *   non-skipped observations, in run order), governance *proposes*
 *   release. Release itself is a human confirmation that is written
 *   back to the ledger with who confirmed it and when; the released
 *   entry stays in the ledger as history.
 * - A quarantine budget caps how many tests may be isolated at once;
 *   exceeding it warns or fails the gate, per configuration.
 *
 * Honest boundary: the ledger is a plain JSON document the caller
 * stores (file, repo, artifact). This is not a CI platform's native
 * quarantine feature and it does not skip tests by itself — it governs
 * the list the flake report produces.
 */

import type { TestRunResult } from "./flake.js";

export type QuarantineStatus = "active" | "released";

export interface QuarantineEntry {
  testId: string;
  reason: string;
  owner: string;
  /** ISO timestamp the quarantine started. */
  quarantinedAt: string;
  /** ISO timestamp the quarantine expires. */
  expiresAt: string;
  /** Flake rate observed when the test was quarantined, in [0, 1]. */
  flakeRateSnapshot: number;
  status: QuarantineStatus;
  releasedAt?: string;
  releasedBy?: string;
  releaseNote?: string;
}

export interface QuarantineLedger {
  version: 1;
  entries: QuarantineEntry[];
}

export interface AddQuarantineInput {
  testId: string;
  reason: string;
  owner: string;
  quarantinedAt: string;
  /** Explicit expiry; or use `ttlDays` counted from `quarantinedAt`. */
  expiresAt?: string;
  ttlDays?: number;
  flakeRateSnapshot: number;
}

export interface GovernanceOptions {
  /** Evaluation instant, ISO timestamp. */
  now: string;
  /**
   * Days after `expiresAt` during which an expired quarantine only
   * warns. At `expiresAt + graceDays` the gate fails. Default 0
   * (expiry itself fails the gate).
   */
  graceDays?: number;
  /** Active entries expiring within this many days are flagged. Default 7. */
  expiringSoonDays?: number;
  /** Max simultaneously active quarantines. Omit for no budget. */
  budgetLimit?: number;
  /** Verdict when the budget is exceeded. Default "fail". */
  budgetMode?: "warn" | "fail";
  /** Recent runs used for fix verification (oldest first). */
  runs?: TestRunResult[][];
  /** Trailing consecutive passes that propose release. Default 3. */
  verificationStreak?: number;
}

export interface ReleaseProposal {
  testId: string;
  owner: string;
  /** Trailing consecutive passes observed in the supplied runs. */
  streak: number;
  requiredStreak: number;
}

export interface GovernanceReport {
  verdict: "pass" | "warn" | "fail";
  evaluatedAt: string;
  active: QuarantineEntry[];
  /** Active entries expiring within the expiring-soon window (not yet expired). */
  expiringSoon: QuarantineEntry[];
  /** Expired but still inside the grace period: warning only. */
  inGrace: QuarantineEntry[];
  /** Expired past the grace period: these fail the gate. */
  expired: QuarantineEntry[];
  releaseProposals: ReleaseProposal[];
  budget: { limit: number | null; activeCount: number; exceeded: boolean };
  /** Human-readable gate reasons, failures first. */
  reasons: string[];
}

const DAY_MS = 86_400_000;

function parseTime(value: string, field: string): number {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`invalid ${field}: expected an ISO timestamp string`);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new Error(`invalid ${field}: ${value} is not a parseable timestamp`);
  }
  return ms;
}

function requireNonEmpty(value: string, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`invalid ${field}: expected a non-empty string`);
  }
  return value;
}

function validateEntry(entry: QuarantineEntry): QuarantineEntry {
  requireNonEmpty(entry.testId, "testId");
  requireNonEmpty(entry.reason, "reason");
  requireNonEmpty(entry.owner, "owner");
  const start = parseTime(entry.quarantinedAt, "quarantinedAt");
  const expiry = parseTime(entry.expiresAt, "expiresAt");
  if (expiry <= start) {
    throw new Error(
      `invalid expiresAt for ${entry.testId}: expiry must be after quarantinedAt`,
    );
  }
  if (
    typeof entry.flakeRateSnapshot !== "number" ||
    !Number.isFinite(entry.flakeRateSnapshot) ||
    entry.flakeRateSnapshot < 0 ||
    entry.flakeRateSnapshot > 1
  ) {
    throw new Error(
      `invalid flakeRateSnapshot for ${entry.testId}: expected a finite number in [0, 1]`,
    );
  }
  if (entry.status !== "active" && entry.status !== "released") {
    throw new Error(`invalid status for ${entry.testId}: ${String(entry.status)}`);
  }
  if (entry.status === "released") {
    parseTime(entry.releasedAt ?? "", "releasedAt");
    requireNonEmpty(entry.releasedBy ?? "", "releasedBy");
  }
  return entry;
}

export function createQuarantineLedger(): QuarantineLedger {
  return { version: 1, entries: [] };
}

/** Add an active quarantine. Returns a new ledger; the input is not mutated. */
export function addQuarantine(
  ledger: QuarantineLedger,
  input: AddQuarantineInput,
): QuarantineLedger {
  requireNonEmpty(input.testId, "testId");
  const start = parseTime(input.quarantinedAt, "quarantinedAt");
  let expiresAt = input.expiresAt;
  if (expiresAt === undefined) {
    if (input.ttlDays === undefined) {
      throw new Error(`quarantine for ${input.testId} needs expiresAt or ttlDays`);
    }
    if (!Number.isFinite(input.ttlDays) || input.ttlDays <= 0) {
      throw new Error(`invalid ttlDays: ${String(input.ttlDays)} (expected a positive number)`);
    }
    expiresAt = new Date(start + input.ttlDays * DAY_MS).toISOString();
  }
  const entry = validateEntry({
    testId: input.testId,
    reason: input.reason,
    owner: input.owner,
    quarantinedAt: input.quarantinedAt,
    expiresAt,
    flakeRateSnapshot: input.flakeRateSnapshot,
    status: "active",
  });
  const clash = ledger.entries.find(
    (e) => e.testId === entry.testId && e.status === "active",
  );
  if (clash) {
    throw new Error(
      `test ${entry.testId} already has an active quarantine (owner ${clash.owner}, expires ${clash.expiresAt})`,
    );
  }
  return { version: 1, entries: [...ledger.entries, entry] };
}

/**
 * Confirm a release (typically after a fix-verification proposal).
 * The entry stays in the ledger as released history.
 */
export function confirmRelease(
  ledger: QuarantineLedger,
  testId: string,
  confirmation: { releasedBy: string; releasedAt: string; note?: string },
): QuarantineLedger {
  requireNonEmpty(confirmation.releasedBy, "releasedBy");
  parseTime(confirmation.releasedAt, "releasedAt");
  const index = ledger.entries.findIndex(
    (e) => e.testId === testId && e.status === "active",
  );
  if (index === -1) {
    throw new Error(`no active quarantine for test ${testId} to release`);
  }
  const entries = ledger.entries.map((entry, i) =>
    i === index
      ? {
          ...entry,
          status: "released" as const,
          releasedAt: confirmation.releasedAt,
          releasedBy: confirmation.releasedBy,
          ...(confirmation.note !== undefined ? { releaseNote: confirmation.note } : {}),
        }
      : entry,
  );
  return { version: 1, entries };
}

export function serializeQuarantineLedger(ledger: QuarantineLedger): string {
  return `${JSON.stringify(ledger, null, 2)}\n`;
}

/** Parse and validate a ledger document. Fails closed on any malformed entry. */
export function parseQuarantineLedger(text: string): QuarantineLedger {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("quarantine ledger is not valid JSON");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("quarantine ledger must be a JSON object");
  }
  const doc = raw as { version?: unknown; entries?: unknown };
  if (doc.version !== 1) {
    throw new Error(`unsupported quarantine ledger version: ${String(doc.version)}`);
  }
  if (!Array.isArray(doc.entries)) {
    throw new Error("quarantine ledger entries must be an array");
  }
  const entries = doc.entries.map((entry, i) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`quarantine ledger entry ${i} is not an object`);
    }
    return validateEntry(entry as QuarantineEntry);
  });
  const activeSeen = new Set<string>();
  for (const entry of entries) {
    if (entry.status !== "active") continue;
    if (activeSeen.has(entry.testId)) {
      throw new Error(`quarantine ledger has two active entries for test ${entry.testId}`);
    }
    activeSeen.add(entry.testId);
  }
  return { version: 1, entries };
}

/** Trailing consecutive passes for one test across runs (skips ignored). */
function trailingPassStreak(runs: TestRunResult[][], testId: string): number {
  let streak = 0;
  for (let r = runs.length - 1; r >= 0; r -= 1) {
    const result = runs[r].find((x) => x.testId === testId);
    if (!result || result.status === "skipped") continue;
    if (result.status !== "passed") break;
    streak += 1;
  }
  return streak;
}

export function evaluateQuarantineGovernance(
  ledger: QuarantineLedger,
  options: GovernanceOptions,
): GovernanceReport {
  const now = parseTime(options.now, "now");
  const graceDays = options.graceDays ?? 0;
  const expiringSoonDays = options.expiringSoonDays ?? 7;
  const verificationStreak = options.verificationStreak ?? 3;
  if (!Number.isFinite(graceDays) || graceDays < 0) {
    throw new Error(`invalid graceDays: ${String(graceDays)} (expected a non-negative number)`);
  }
  if (!Number.isFinite(expiringSoonDays) || expiringSoonDays < 0) {
    throw new Error(
      `invalid expiringSoonDays: ${String(expiringSoonDays)} (expected a non-negative number)`,
    );
  }
  if (!Number.isInteger(verificationStreak) || verificationStreak < 1) {
    throw new Error(
      `invalid verificationStreak: ${String(verificationStreak)} (expected a positive integer)`,
    );
  }
  if (
    options.budgetLimit !== undefined &&
    (!Number.isInteger(options.budgetLimit) || options.budgetLimit < 0)
  ) {
    throw new Error(
      `invalid budgetLimit: ${String(options.budgetLimit)} (expected a non-negative integer)`,
    );
  }

  const active = ledger.entries
    .filter((e) => e.status === "active")
    .sort((a, b) => a.expiresAt.localeCompare(b.expiresAt) || a.testId.localeCompare(b.testId));

  const expired: QuarantineEntry[] = [];
  const inGrace: QuarantineEntry[] = [];
  const expiringSoon: QuarantineEntry[] = [];
  for (const entry of active) {
    const expiry = Date.parse(entry.expiresAt);
    if (now >= expiry + graceDays * DAY_MS) expired.push(entry);
    else if (now >= expiry) inGrace.push(entry);
    else if (expiry - now <= expiringSoonDays * DAY_MS) expiringSoon.push(entry);
  }

  const releaseProposals: ReleaseProposal[] = [];
  if (options.runs !== undefined) {
    for (const entry of active) {
      const streak = trailingPassStreak(options.runs, entry.testId);
      if (streak >= verificationStreak) {
        releaseProposals.push({
          testId: entry.testId,
          owner: entry.owner,
          streak,
          requiredStreak: verificationStreak,
        });
      }
    }
  }

  const budgetLimit = options.budgetLimit ?? null;
  const budgetExceeded = budgetLimit !== null && active.length > budgetLimit;
  const budgetMode = options.budgetMode ?? "fail";

  const reasons: string[] = [];
  for (const entry of expired) {
    reasons.push(
      `quarantine expired: ${entry.testId} (owner ${entry.owner}, expired ${entry.expiresAt})`,
    );
  }
  if (budgetExceeded && budgetMode === "fail") {
    reasons.push(
      `quarantine budget exceeded: ${active.length} active > limit ${budgetLimit}`,
    );
  }
  for (const entry of inGrace) {
    reasons.push(
      `quarantine in grace period: ${entry.testId} (owner ${entry.owner}, expired ${entry.expiresAt}, grace ${graceDays}d)`,
    );
  }
  if (budgetExceeded && budgetMode === "warn") {
    reasons.push(
      `quarantine budget exceeded (warning): ${active.length} active > limit ${budgetLimit}`,
    );
  }
  for (const entry of expiringSoon) {
    reasons.push(
      `quarantine expiring soon: ${entry.testId} (owner ${entry.owner}, expires ${entry.expiresAt})`,
    );
  }
  for (const proposal of releaseProposals) {
    reasons.push(
      `release proposed: ${proposal.testId} passed ${proposal.streak} runs in a row (owner ${proposal.owner} to confirm)`,
    );
  }

  const failed = expired.length > 0 || (budgetExceeded && budgetMode === "fail");
  const warned =
    inGrace.length > 0 ||
    expiringSoon.length > 0 ||
    (budgetExceeded && budgetMode === "warn");
  return {
    verdict: failed ? "fail" : warned ? "warn" : "pass",
    evaluatedAt: options.now,
    active,
    expiringSoon,
    inGrace,
    expired,
    releaseProposals,
    budget: { limit: budgetLimit, activeCount: active.length, exceeded: budgetExceeded },
    reasons,
  };
}

/** CI gate exit code for a governance report: only a fail verdict blocks. */
export function quarantineGateExitCode(report: GovernanceReport): 0 | 1 {
  return report.verdict === "fail" ? 1 : 0;
}
