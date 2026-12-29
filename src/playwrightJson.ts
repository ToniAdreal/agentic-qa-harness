import type { TestRunResult, TestStatus } from "./flake.js";

/**
 * Parse a Playwright JSON-reporter document into flat run results.
 *
 * Semantics (pinned by test/playwrightJson.test.ts):
 * - Suites nest; specs carry the tests. testId prefers the spec's own
 *   id, falling back to "<file>:<line>:<title>".
 * - Retries produce multiple results per test; the LAST result is the
 *   outcome the run reports. (The harness config sets retries: 0 so
 *   flake detection sees raw outcomes; the last-result rule keeps the
 *   parser correct for externally produced reports too.)
 * - Status mapping: passed -> passed; failed / timedOut / interrupted
 *   -> failed; skipped -> skipped. Anything else is a parse error.
 * - A failed result keeps its error text (result.error, falling back
 *   to result.errors[0]; message preferred, stack appended when it
 *   adds frames) so failure clustering can group by signature. A
 *   failure with no error object stays error-less on purpose: the
 *   clusterer names it "(no error message: missing)" rather than
 *   inventing text here.
 */

interface PwError {
  message?: string;
  stack?: string;
}
interface PwResult {
  status?: string;
  duration?: number;
  error?: PwError;
  errors?: PwError[];
}
interface PwTest {
  results?: PwResult[];
}
interface PwSpec {
  id?: string;
  title?: string;
  file?: string;
  line?: number;
  tests?: PwTest[];
}
interface PwSuite {
  specs?: PwSpec[];
  suites?: PwSuite[];
}

function mapStatus(status: string | undefined): TestStatus {
  switch (status) {
    case "passed":
      return "passed";
    case "failed":
    case "timedOut":
    case "interrupted":
      return "failed";
    case "skipped":
      return "skipped";
    default:
      throw new Error(`unknown Playwright result status: ${String(status)}`);
  }
}

function errorText(result: PwResult): string | undefined {
  const error = result.error ?? result.errors?.[0];
  if (!error) return undefined;
  const message = typeof error.message === "string" ? error.message : undefined;
  const stack = typeof error.stack === "string" ? error.stack : undefined;
  if (message && stack) {
    // Playwright stacks repeat the message header on line one; keep
    // the frames, drop the duplicate header.
    const stackLines = stack.split(/\r?\n/);
    const rest = message.includes((stackLines[0] ?? "").trim()) ? stackLines.slice(1) : stackLines;
    return rest.length > 0 ? `${message}\n${rest.join("\n")}` : message;
  }
  return message ?? stack;
}

/** stats.startTime of a Playwright JSON report, when present and valid. */
export function playwrightReportStartTime(report: unknown): string | undefined {
  if (!report || typeof report !== "object") return undefined;
  const stats = (report as { stats?: { startTime?: unknown } }).stats;
  const startTime = stats?.startTime;
  if (typeof startTime !== "string" || Number.isNaN(Date.parse(startTime))) return undefined;
  return new Date(startTime).toISOString();
}

export function parsePlaywrightJsonReport(report: unknown): TestRunResult[] {
  if (!report || typeof report !== "object") throw new Error("Playwright report is not an object");
  const suites = (report as { suites?: unknown }).suites;
  if (!Array.isArray(suites)) throw new Error("Playwright report has no suites array");
  const results: TestRunResult[] = [];
  const walk = (suite: PwSuite): void => {
    for (const spec of suite.specs ?? []) {
      const title = spec.title ?? "(untitled)";
      const testId = spec.id ?? `${spec.file ?? "unknown"}:${spec.line ?? 0}:${title}`;
      for (const test of spec.tests ?? []) {
        const attempts = test.results ?? [];
        if (attempts.length === 0) throw new Error(`spec ${testId} has a test with no results`);
        const last = attempts[attempts.length - 1] as PwResult;
        const result: TestRunResult = { testId, title, status: mapStatus(last.status) };
        if (typeof last.duration === "number") result.durationMs = last.duration;
        if (result.status === "failed") {
          const error = errorText(last);
          if (error !== undefined) result.error = error;
        }
        results.push(result);
      }
    }
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const suite of suites as PwSuite[]) walk(suite);
  return results;
}
