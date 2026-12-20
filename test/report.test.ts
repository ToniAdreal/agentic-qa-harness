import { describe, expect, it } from "vitest";
import { analyzeRuns, type TestRunResult } from "../src/flake.js";
import { renderFlakeReportJson, renderFlakeReportMarkdown } from "../src/report.js";

const meta = { suite: "checkout e2e", generatedAt: "2026-12-20T00:00:00.000Z" };

function runs(): TestRunResult[][] {
  const mk = (testId: string, status: TestRunResult["status"]): TestRunResult => ({
    testId,
    title: `title | ${testId}`,
    status,
  });
  return [
    [mk("flaky-one", "passed"), mk("broken", "failed"), mk("steady", "passed")],
    [mk("flaky-one", "failed"), mk("broken", "failed"), mk("steady", "passed")],
    [mk("flaky-one", "passed"), mk("broken", "failed"), mk("steady", "passed")],
  ];
}

describe("renderFlakeReportMarkdown", () => {
  it("lists quarantined and stable-failure tests with escaped titles", () => {
    const md = renderFlakeReportMarkdown(analyzeRuns(runs()), meta);
    expect(md).toContain("# Flake report — checkout e2e");
    expect(md).toContain("## Quarantine list");
    expect(md).toContain("flaky-one");
    expect(md).toContain("## Stable failures");
    expect(md).toContain("broken");
    // pipe in title is escaped so the table stays intact
    expect(md).toContain("title \\| flaky-one");
    // flaky-one: 1 fail / 3 = 33.3%
    expect(md).toContain("33.3%");
  });

  it("says so plainly when nothing is quarantined", () => {
    const md = renderFlakeReportMarkdown(
      analyzeRuns([
        [{ testId: "a", title: "a", status: "passed" }],
        [{ testId: "a", title: "a", status: "passed" }],
      ]),
      meta,
    );
    expect(md).toContain("No tests quarantined.");
    expect(md).toContain("No stable failures.");
  });

  it("is deterministic for identical input", () => {
    const analysis = analyzeRuns(runs());
    expect(renderFlakeReportMarkdown(analysis, meta)).toBe(renderFlakeReportMarkdown(analysis, meta));
  });
});

describe("renderFlakeReportJson", () => {
  it("round-trips the quarantine and stable-failure id lists", () => {
    const parsed = JSON.parse(renderFlakeReportJson(analyzeRuns(runs()), meta)) as {
      quarantined: string[];
      stableFailures: string[];
      summary: { totalTests: number };
    };
    expect(parsed.quarantined).toEqual(["flaky-one"]);
    expect(parsed.stableFailures).toEqual(["broken"]);
    expect(parsed.summary.totalTests).toBe(3);
  });
});
