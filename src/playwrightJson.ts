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
 */

interface PwResult {
  status?: string;
  duration?: number;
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
        results.push(result);
      }
    }
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const suite of suites as PwSuite[]) walk(suite);
  return results;
}
