import { createHash } from "node:crypto";

/**
 * AI-assisted candidate case generation from a page snapshot.
 *
 * Two modes:
 * - "template" (default): deterministic rules over the snapshot's
 *   accessible elements. Same snapshot in -> byte-identical candidates
 *   out. CI never depends on an online model in this mode.
 * - "llm": an injected generator (the caller's model adapter) proposes
 *   candidates. Whatever it proposes still has to pass
 *   validateCandidateCases against the snapshot before it can enter a
 *   suite: a candidate whose target element is not on the page, or
 *   that carries no assertion, is rejected with named reasons.
 *   Generated output is never auto-accepted.
 */

export interface SnapshotElement {
  role: string;
  name: string;
  tag?: string;
  href?: string;
}

export interface PageSnapshot {
  url: string;
  title: string;
  elements: SnapshotElement[];
}

export type CandidateKind = "button" | "link" | "textbox" | "heading";

export interface CandidateCase {
  id: string;
  kind: CandidateKind;
  title: string;
  target: { role: string; name: string };
  steps: string[];
  assertions: string[];
  source: "template" | "llm";
}

export interface RejectedCase {
  candidate: CandidateCase;
  reasons: string[];
}

export interface ValidationResult {
  accepted: CandidateCase[];
  rejected: RejectedCase[];
}

const KIND_BY_ROLE: Record<string, CandidateKind> = {
  button: "button",
  link: "link",
  textbox: "textbox",
  searchbox: "textbox",
  heading: "heading",
};

function caseId(snapshot: PageSnapshot, kind: CandidateKind, role: string, name: string): string {
  const digest = createHash("sha256").update(`${snapshot.url}|${role}|${name}`).digest("hex").slice(0, 8);
  return `gen-${kind}-${digest}`;
}

function sampleValueFor(name: string): string {
  if (/e-?mail/i.test(name)) return "qa@example.com";
  if (/password/i.test(name)) return "qa-password-123";
  if (/search/i.test(name)) return "qa search";
  return "qa-sample";
}

export interface GenerateOptions {
  maxCases?: number;
}

export function generateCandidateCases(snapshot: PageSnapshot, options: GenerateOptions = {}): CandidateCase[] {
  const maxCases = options.maxCases ?? 50;
  if (!Number.isInteger(maxCases) || maxCases < 1) {
    throw new Error(`invalid maxCases: ${String(maxCases)} (expected a positive integer)`);
  }
  const seen = new Set<string>();
  const candidates: CandidateCase[] = [];
  for (const element of snapshot.elements) {
    const role = element.role?.trim().toLowerCase() ?? "";
    const name = element.name?.trim() ?? "";
    const kind = KIND_BY_ROLE[role];
    if (!kind || name.length === 0) continue;
    const key = `${role}|${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const target = { role, name };
    const id = caseId(snapshot, kind, role, name);
    if (kind === "button") {
      candidates.push({
        id,
        kind,
        title: `button "${name}" is visible and clickable`,
        target,
        steps: [`click button "${name}"`],
        assertions: [`button "${name}" is visible`, `button "${name}" is enabled`],
        source: "template",
      });
    } else if (kind === "link") {
      const assertions = [`link "${name}" is visible`];
      if (element.href) assertions.push(`link "${name}" href is "${element.href}"`);
      candidates.push({
        id,
        kind,
        title: `link "${name}" is present with its target`,
        target,
        steps: [`inspect link "${name}"`],
        assertions,
        source: "template",
      });
    } else if (kind === "textbox") {
      const value = sampleValueFor(name);
      candidates.push({
        id,
        kind,
        title: `textbox "${name}" accepts input`,
        target,
        steps: [`fill textbox "${name}" with "${value}"`],
        assertions: [`textbox "${name}" is visible`, `textbox "${name}" value round-trips "${value}"`],
        source: "template",
      });
    } else {
      candidates.push({
        id,
        kind,
        title: `heading "${name}" is visible`,
        target,
        steps: [],
        assertions: [`heading "${name}" is visible`],
        source: "template",
      });
    }
  }
  candidates.sort((a, b) => a.target.role.localeCompare(b.target.role) || a.target.name.localeCompare(b.target.name));
  return candidates.slice(0, maxCases);
}

const VALID_KINDS: ReadonlySet<string> = new Set(["button", "link", "textbox", "heading"]);

export function validateCandidateCases(cases: CandidateCase[], snapshot: PageSnapshot): ValidationResult {
  const onPage = new Set(
    snapshot.elements.map((e) => `${e.role?.trim().toLowerCase() ?? ""}|${e.name?.trim() ?? ""}`),
  );
  const accepted: CandidateCase[] = [];
  const rejected: RejectedCase[] = [];
  const seenIds = new Set<string>();
  for (const candidate of cases) {
    const reasons: string[] = [];
    if (!candidate || typeof candidate.id !== "string" || candidate.id.length === 0) {
      reasons.push("candidate has no id");
    } else if (seenIds.has(candidate.id)) {
      reasons.push(`duplicate candidate id: ${candidate.id}`);
    }
    if (candidate && typeof candidate.id === "string") seenIds.add(candidate.id);
    if (!candidate || !VALID_KINDS.has(candidate.kind)) reasons.push(`unknown kind: ${String(candidate?.kind)}`);
    if (!candidate || typeof candidate.title !== "string" || candidate.title.trim().length === 0) {
      reasons.push("candidate has no title");
    }
    const targetKey = `${candidate?.target?.role?.trim().toLowerCase() ?? ""}|${candidate?.target?.name?.trim() ?? ""}`;
    if (!onPage.has(targetKey)) reasons.push(`target not on page: ${targetKey}`);
    if (!candidate || !Array.isArray(candidate.assertions) || candidate.assertions.length === 0) {
      reasons.push("candidate has no assertions");
    }
    if (
      candidate &&
      candidate.kind !== "heading" &&
      (!Array.isArray(candidate.steps) || candidate.steps.length === 0)
    ) {
      reasons.push(`kind ${candidate.kind} requires at least one step`);
    }
    if (reasons.length === 0) accepted.push(candidate);
    else rejected.push({ candidate, reasons });
  }
  return { accepted, rejected };
}

export type LlmCaseGenerator = (snapshot: PageSnapshot) => CandidateCase[] | Promise<CandidateCase[]>;

export interface GenerateCasesOptions extends GenerateOptions {
  mode?: "template" | "llm";
  llm?: LlmCaseGenerator;
}

export async function generateCases(
  snapshot: PageSnapshot,
  options: GenerateCasesOptions = {},
): Promise<ValidationResult & { mode: "template" | "llm" }> {
  const mode = options.mode ?? "template";
  if (mode === "llm") {
    if (typeof options.llm !== "function") {
      throw new Error("llm mode requires an injected generator (options.llm); refusing to call a model implicitly");
    }
    const proposed = await options.llm(snapshot);
    return { mode, ...validateCandidateCases(proposed, snapshot) };
  }
  const proposed = generateCandidateCases(snapshot, options);
  return { mode, ...validateCandidateCases(proposed, snapshot) };
}
