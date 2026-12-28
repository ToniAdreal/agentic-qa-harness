import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { analyzeRuns, type TestRunResult, type TestStatus } from "../src/flake.js";
import {
  evaluateFlakeBudget,
  flakeBudgetGateExitCode,
  parseFlakeBudgetPolicy,
} from "../src/flakeBudget.js";
import { renderFlakeReportJson, renderFlakeReportMarkdown } from "../src/report.js";
import { runFlakeCli, runMergeCli } from "../src/cli.js";

/** Build runs from per-test outcome strings, e.g. { a: "PPF", b: "PPP" }. */
function analysis(outcomes: Record<string, string>, threshold = 0.1) {
  const ids = Object.keys(outcomes);
  const rounds = Math.max(...ids.map((id) => (outcomes[id] as string).length));
  const map: Record<string, TestStatus> = { P: "passed", F: "failed", S: "skipped" };
  const runs: TestRunResult[][] = [];
  for (let round = 0; round < rounds; round += 1) {
    const run: TestRunResult[] = [];
    for (const id of ids) {
      const code = (outcomes[id] as string)[round];
      if (code) run.push({ testId: id, title: id, status: map[code] as TestStatus });
    }
    runs.push(run);
  }
  return analyzeRuns(runs, { threshold });
}

describe("evaluateFlakeBudget", () => {
  it("passes exactly at every budget and breaches one step over, naming tests", () => {
    // 4 eligible, 1 flaky (rate 1/4, quarantined), suite rate 1/4, share 1/4.
    const a = analysis({ flaky: "PPPF", b: "PPPP", c: "PPPP", d: "PPPP" });
    const atBudget = evaluateFlakeBudget(a, {
      maxSuiteFlakeRate: 0.25,
      maxQuarantinedCount: 1,
      maxQuarantinedShare: 0.25,
      maxPerTestFlakeRate: 0.25,
    });
    expect(atBudget.verdict).toBe("pass");
    expect(atBudget.suiteFlakeRate).toBe(0.25);
    expect(atBudget.quarantinedShare).toBe(0.25);
    expect(atBudget.checks.every((c) => c.status === "pass" && c.breachingTests.length === 0)).toBe(true);
    expect(flakeBudgetGateExitCode(atBudget)).toBe(0);

    const over = evaluateFlakeBudget(a, {
      maxSuiteFlakeRate: 0.24,
      maxQuarantinedCount: 0,
      maxQuarantinedShare: 0.24,
      maxPerTestFlakeRate: 0.24,
    });
    expect(over.verdict).toBe("fail");
    expect(flakeBudgetGateExitCode(over)).toBe(1);
    expect(over.checks.map((c) => c.status)).toEqual(["breach", "breach", "breach", "breach"]);
    for (const check of over.checks) {
      expect(check.breachingTests).toEqual([{ testId: "flaky", flakeRate: 0.25 }]);
    }
    expect(over.reasons.join("\n")).toContain("flaky");
  });

  it("excludes insufficient-data tests from denominators and names them", () => {
    // "new" observed once: excluded, so suite rate is 1/2, not 1/3.
    const a = analysis({ flaky: "PF", steady: "PP", new: "P" });
    const report = evaluateFlakeBudget(a, { maxSuiteFlakeRate: 0.4 });
    expect(report.eligibleTests).toBe(2);
    expect(report.insufficientDataTestIds).toEqual(["new"]);
    expect(report.suiteFlakeRate).toBe(0.5);
    expect(report.verdict).toBe("fail");
    expect(report.checks[0]?.message).toContain("1 of 2 eligible");
  });

  it("recomputes quarantined share from the eligible denominator", () => {
    const a = analysis({ q1: "PFPP", q2: "PFPP", b: "PPPP", c: "PPPP", extra: "P" });
    const report = evaluateFlakeBudget(a, { maxQuarantinedShare: 0.5, maxQuarantinedCount: 2 });
    expect(report.quarantinedTestIds).toEqual(["q1", "q2"]);
    expect(report.quarantinedShare).toBe(0.5); // 2 of 4 eligible, "extra" excluded
    expect(report.verdict).toBe("pass");
  });

  it("per-test hard cap names only the tests over it, worst first", () => {
    const a = analysis({ bad: "PFFF", mild: "PPPF", steady: "PPPP" });
    const report = evaluateFlakeBudget(a, { maxPerTestFlakeRate: 0.5 });
    expect(report.verdict).toBe("fail");
    expect(report.checks[0]?.actual).toBe(0.75);
    expect(report.checks[0]?.breachingTests).toEqual([{ testId: "bad", flakeRate: 0.75 }]);
    expect(report.checks[0]?.message).toContain("bad at 75.0%");
    expect(report.checks[0]?.message).not.toContain("mild");
  });

  it("stable failures do not trip the per-test flake cap", () => {
    const a = analysis({ broken: "FFFF", steady: "PPPP" });
    const report = evaluateFlakeBudget(a, { maxPerTestFlakeRate: 0, maxSuiteFlakeRate: 0 });
    expect(report.verdict).toBe("pass");
    expect(report.flakyTestIds).toEqual([]);
  });

  it("warns instead of passing or failing when no test is eligible", () => {
    const a = analysis({ only: "P", skipped: "SS" });
    const report = evaluateFlakeBudget(a, { maxSuiteFlakeRate: 0.1, maxQuarantinedCount: 0 });
    expect(report.verdict).toBe("warn");
    expect(flakeBudgetGateExitCode(report)).toBe(0);
    expect(report.suiteFlakeRate).toBeNull();
    expect(report.checks[0]?.status).toBe("insufficient-data");
    expect(report.checks[0]?.message).toContain("only");
    expect(report.checks[1]?.status).toBe("pass");
  });

  it("rejects empty, unknown-key, and out-of-range policies fail-closed", () => {
    const a = analysis({ b: "PP" });
    expect(() => evaluateFlakeBudget(a, {})).toThrow(/sets no budget/);
    expect(() => evaluateFlakeBudget(a, { maxSuiteFlakeRate: 1.5 })).toThrow(/maxSuiteFlakeRate/);
    expect(() => evaluateFlakeBudget(a, { maxQuarantinedCount: -1 })).toThrow(/maxQuarantinedCount/);
    expect(() => evaluateFlakeBudget(a, { maxQuarantinedCount: 1.5 })).toThrow(/maxQuarantinedCount/);
    expect(() => parseFlakeBudgetPolicy({ maxFlake: 0.1 })).toThrow(/unknown flake budget policy key/);
    expect(() => parseFlakeBudgetPolicy([0.1])).toThrow(/must be a JSON object/);
    expect(parseFlakeBudgetPolicy({ maxSuiteFlakeRate: 0.1 })).toEqual({ maxSuiteFlakeRate: 0.1 });
  });

  it("renders the budget verdict into markdown and JSON reports", () => {
    const a = analysis({ flaky: "PF", steady: "PP" });
    const budget = evaluateFlakeBudget(a, { maxSuiteFlakeRate: 0.25 });
    const meta = { suite: "s", generatedAt: "2026-12-28T00:00:00.000Z" };
    const md = renderFlakeReportMarkdown(a, meta, undefined, budget);
    expect(md).toContain("## Flake budget");
    expect(md).toContain("Verdict: fail");
    expect(md).toContain("suite-flake-rate: breach");
    const json = JSON.parse(renderFlakeReportJson(a, meta, undefined, budget)) as {
      flakeBudget: { verdict: string; checks: { name: string }[] };
    };
    expect(json.flakeBudget.verdict).toBe("fail");
    expect(json.flakeBudget.checks[0]?.name).toBe("suite-flake-rate");
    // Without a budget the reports stay byte-compatible with before.
    expect(renderFlakeReportJson(a, meta)).not.toContain("flakeBudget");
  });
});

function pwReport(specs: [string, string][]): string {
  return JSON.stringify({
    suites: [
      {
        specs: specs.map(([id, status]) => ({
          id,
          title: id,
          tests: [{ results: [{ status }] }],
        })),
      },
    ],
  });
}

describe("CLI --flake-budget", () => {
  it("flake: budget breach fails the gate even with no stable failure", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qa-budget-"));
    const runsDir = join(dir, "runs");
    await mkdir(runsDir);
    await writeFile(join(runsDir, "run-1.json"), pwReport([["t1", "passed"], ["t2", "passed"]]));
    await writeFile(join(runsDir, "run-2.json"), pwReport([["t1", "failed"], ["t2", "passed"]]));
    const policyPath = join(dir, "budget.json");
    await writeFile(policyPath, JSON.stringify({ maxSuiteFlakeRate: 0.25 }));

    const result = await runFlakeCli(["--runs-dir", runsDir, "--out", join(dir, "out"), "--flake-budget", policyPath]);
    expect(result.stableFailures).toEqual([]);
    expect(result.flakeBudget?.verdict).toBe("fail");
    expect(result.exitCode).toBe(1);
    const json = JSON.parse(await readFile(result.reportJsonPath, "utf8")) as {
      flakeBudget: { suiteFlakeRate: number };
    };
    expect(json.flakeBudget.suiteFlakeRate).toBe(0.5);
    expect(await readFile(result.reportMarkdownPath, "utf8")).toContain("## Flake budget");

    const noGate = await runFlakeCli([
      "--runs-dir", runsDir, "--out", join(dir, "out2"), "--flake-budget", policyPath, "--no-gate",
    ]);
    expect(noGate.exitCode).toBe(0);
    expect(noGate.flakeBudget?.verdict).toBe("fail");

    const inline = await runFlakeCli([
      "--runs-dir", runsDir, "--out", join(dir, "out3"), "--flake-budget", '{"maxSuiteFlakeRate":0.5}',
    ]);
    expect(inline.flakeBudget?.verdict).toBe("pass"); // exactly at budget
    expect(inline.exitCode).toBe(0);
  });

  it("flake: valueless, missing-file, and malformed policies are named errors", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qa-budget-err-"));
    const runsDir = join(dir, "runs");
    await mkdir(runsDir);
    await writeFile(join(runsDir, "run-1.json"), pwReport([["t1", "passed"]]));
    await expect(runFlakeCli(["--runs-dir", runsDir, "--flake-budget"])).rejects.toThrow(/--flake-budget requires/);
    await expect(
      runFlakeCli(["--runs-dir", runsDir, "--flake-budget", join(dir, "nope.json")]),
    ).rejects.toThrow(/not readable/);
    await expect(runFlakeCli(["--runs-dir", runsDir, "--flake-budget", "{oops"])).rejects.toThrow(/not valid JSON/);
    await expect(
      runFlakeCli(["--runs-dir", runsDir, "--flake-budget", '{"maxFlake":0.1}']),
    ).rejects.toThrow(/unknown flake budget policy key/);
  });

  it("merge: budget is judged on the shard-merged picture", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qa-budget-merge-"));
    const shardsDir = join(dir, "shards");
    await mkdir(shardsDir);
    // t1 passes in shard 1, fails in shard 2 (cross-shard flake); t2, t3 steady.
    await writeFile(join(shardsDir, "shard-1.json"), pwReport([["t1", "passed"], ["t2", "passed"]]));
    await writeFile(join(shardsDir, "shard-2.json"), pwReport([["t1", "failed"], ["t3", "passed"]]));

    const breached = await runMergeCli([
      "--shards-dir", shardsDir, "--out", join(dir, "merged.json"),
      "--flake-budget", '{"maxSuiteFlakeRate":0.25}',
    ]);
    expect(breached.verdict).toBe("pass"); // merged gate alone would pass
    expect(breached.flakeBudget?.suiteFlakeRate).toBeCloseTo(1 / 3);
    expect(breached.flakeBudget?.flakyTestIds).toEqual(["t1"]);
    expect(breached.exitCode).toBe(1);
    const written = JSON.parse(await readFile(breached.outPath, "utf8")) as {
      flakeBudget: { verdict: string };
    };
    expect(written.flakeBudget.verdict).toBe("fail");

    const within = await runMergeCli([
      "--shards-dir", shardsDir, "--out", join(dir, "merged2.json"),
      "--flake-budget", '{"maxQuarantinedCount":1}',
    ]);
    expect(within.flakeBudget?.quarantinedTestIds).toEqual(["t1"]);
    expect(within.exitCode).toBe(0);
  });
});
