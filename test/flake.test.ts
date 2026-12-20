import { describe, expect, it } from "vitest";
import { analyzeRuns, gateExitCode, type TestRunResult, type TestStatus } from "../src/flake.js";

function run(...entries: [string, TestStatus][]): TestRunResult[] {
  return entries.map(([testId, status]) => ({ testId, title: `title ${testId}`, status }));
}

describe("analyzeRuns", () => {
  it("stable pass: flake rate 0, never quarantined", () => {
    const analysis = analyzeRuns([run(["a", "passed"]), run(["a", "passed"]), run(["a", "passed"])]);
    const a = analysis.tests[0];
    expect(a?.verdict).toBe("stable-pass");
    expect(a?.flakeRate).toBe(0);
    expect(a?.quarantined).toBe(false);
    expect(analysis.quarantined).toEqual([]);
    expect(gateExitCode(analysis)).toBe(0);
  });

  it("stable fail is breakage, not a flake: not quarantined, gate fails", () => {
    const analysis = analyzeRuns([run(["a", "failed"]), run(["a", "failed"]), run(["a", "failed"])]);
    const a = analysis.tests[0];
    expect(a?.verdict).toBe("stable-fail");
    expect(a?.flakeRate).toBe(0);
    expect(a?.quarantined).toBe(false);
    expect(analysis.stableFailures.map((t) => t.testId)).toEqual(["a"]);
    expect(gateExitCode(analysis)).toBe(1);
  });

  it("mixed outcomes above threshold are quarantined with exact math", () => {
    // 3 passes, 1 fail -> flakeRate 1/4 = 0.25 > 0.1
    const analysis = analyzeRuns([
      run(["a", "passed"]),
      run(["a", "passed"]),
      run(["a", "failed"]),
      run(["a", "passed"]),
    ]);
    const a = analysis.tests[0];
    expect(a?.verdict).toBe("flaky");
    expect(a?.flakeRate).toBeCloseTo(0.25);
    expect(a?.passRate).toBeCloseTo(0.75);
    expect(a?.transitions).toBe(2);
    expect(a?.quarantined).toBe(true);
    expect(analysis.quarantined.map((t) => t.testId)).toEqual(["a"]);
    // Quarantined flakes alone do not fail the gate.
    expect(gateExitCode(analysis)).toBe(0);
  });

  it("exactly at the threshold is not quarantined (strict >)", () => {
    // 8 passes, 2 fails -> flakeRate 0.2; threshold 0.2 -> not quarantined.
    const runs = [
      ...Array.from({ length: 8 }, () => run(["a", "passed"] as [string, TestStatus])),
      run(["a", "failed"]),
      run(["a", "failed"]),
    ];
    const analysis = analyzeRuns(runs, { threshold: 0.2 });
    expect(analysis.tests[0]?.flakeRate).toBeCloseTo(0.2);
    expect(analysis.tests[0]?.verdict).toBe("flaky");
    expect(analysis.tests[0]?.quarantined).toBe(false);
    expect(analysis.quarantined).toEqual([]);
  });

  it("below threshold flaky tests stay in the suite", () => {
    // 19 passes, 1 fail -> 0.05 < 0.1
    const runs = [
      ...Array.from({ length: 19 }, () => run(["a", "passed"] as [string, TestStatus])),
      run(["a", "failed"]),
    ];
    const analysis = analyzeRuns(runs);
    expect(analysis.tests[0]?.flakeRate).toBeCloseTo(0.05);
    expect(analysis.tests[0]?.quarantined).toBe(false);
  });

  it("single observation is insufficient-data and never quarantined", () => {
    const analysis = analyzeRuns([run(["a", "failed"], ["b", "passed"]), run(["b", "passed"])]);
    const a = analysis.tests.find((t) => t.testId === "a");
    expect(a?.verdict).toBe("insufficient-data");
    expect(a?.quarantined).toBe(false);
    expect(gateExitCode(analysis)).toBe(0);
  });

  it("skipped results do not count as observations but are tallied", () => {
    const analysis = analyzeRuns([
      run(["a", "passed"]),
      run(["a", "skipped"]),
      run(["a", "passed"]),
    ]);
    const a = analysis.tests[0];
    expect(a?.runs).toBe(2);
    expect(a?.skips).toBe(1);
    expect(a?.verdict).toBe("stable-pass");
  });

  it("quarantine list is sorted by flake rate descending", () => {
    const analysis = analyzeRuns([
      run(["low", "passed"], ["high", "passed"]),
      run(["low", "passed"], ["high", "failed"]),
      run(["low", "passed"], ["high", "failed"]),
      run(["low", "failed"], ["high", "passed"]),
    ]);
    // low: 1/4 = 0.25, high: 2/4 = 0.5
    expect(analysis.quarantined.map((t) => t.testId)).toEqual(["high", "low"]);
  });

  it("rejects empty runs, bad thresholds, duplicates, and bad statuses", () => {
    expect(() => analyzeRuns([])).toThrow(/at least one run/);
    expect(() => analyzeRuns([run(["a", "passed"])], { threshold: 1.5 })).toThrow(/threshold/);
    expect(() => analyzeRuns([run(["a", "passed"])], { minRuns: 0 })).toThrow(/minRuns/);
    expect(() => analyzeRuns([run(["a", "passed"], ["a", "failed"])])).toThrow(/duplicate testId/);
    expect(() =>
      analyzeRuns([[{ testId: "a", title: "a", status: "exploded" as TestStatus }]]),
    ).toThrow(/invalid status/);
  });

  it("summary counts add up", () => {
    const analysis = analyzeRuns([
      run(["p", "passed"], ["f", "failed"], ["x", "passed"]),
      run(["p", "passed"], ["f", "failed"], ["x", "failed"]),
    ]);
    expect(analysis.summary).toEqual({
      totalTests: 3,
      stablePass: 1,
      stableFail: 1,
      flaky: 1,
      quarantined: 1,
      insufficientData: 0,
    });
    expect(analysis.totalRuns).toBe(2);
  });
});
