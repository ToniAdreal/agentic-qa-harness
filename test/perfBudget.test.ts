import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runFlakeCli, runPerfCli } from "../src/cli.js";
import { renderPerfBudgetJunitXml } from "../src/junit.js";
import {
  evaluatePerfBudget,
  parsePerfBudgetPolicy,
  parseRouteMetrics,
  perfBudgetGateExitCode,
  renderPerfBudgetJson,
  renderPerfBudgetMarkdown,
} from "../src/perfBudget.js";

const meta = { suite: "agentic-qa-harness", generatedAt: "2026-12-29T12:00:00.000Z" };
const defaults = { lcpMs: 2500, cls: 0.1, inpMs: 200, ttfbMs: 800 };

describe("evaluatePerfBudget absolute gate", () => {
  it("passes exactly at budget and breaches any amount over, named by route/metric/actual/budget", () => {
    const at = evaluatePerfBudget(
      [{ route: "/", lcpMs: 2500, cls: 0.1, inpMs: 200, ttfbMs: 800 }],
      { defaults },
    );
    expect(at.verdict).toBe("pass");
    expect(perfBudgetGateExitCode(at)).toBe(0);

    const over = evaluatePerfBudget(
      [{ route: "/checkout", lcpMs: 2501, cls: 0.05, inpMs: 120, ttfbMs: 400 }],
      { defaults },
    );
    expect(over.verdict).toBe("fail");
    expect(over.breaches).toEqual(["/checkout lcpMs"]);
    expect(over.reasons[0]).toContain("/checkout lcpMs 2501ms exceeds budget 2500ms");
    const check = over.checks.find((c) => c.metric === "lcpMs");
    expect(check).toMatchObject({ route: "/checkout", actual: 2501, budget: 2500, status: "breach" });
  });

  it("per-route override wins over the global default", () => {
    const report = evaluatePerfBudget(
      [{ route: "/checkout", lcpMs: 2900, cls: 0.05, inpMs: 120, ttfbMs: 400 }],
      { defaults, routes: { "/checkout": { lcpMs: 3000 } } },
    );
    expect(report.verdict).toBe("pass");
    expect(report.checks.find((c) => c.metric === "lcpMs")?.budget).toBe(3000);
  });

  it("missing budgeted metric fails by name and is never treated as 0", () => {
    const report = evaluatePerfBudget([{ route: "/", cls: 0.02, inpMs: 100, ttfbMs: 300 }], { defaults });
    expect(report.verdict).toBe("fail");
    expect(report.missing).toEqual(["/ lcpMs"]);
    const check = report.checks.find((c) => c.metric === "lcpMs");
    expect(check?.actual).toBeNull();
    expect(check?.status).toBe("missing");
    expect(report.reasons[0]).toContain("missing is not treated as 0");
  });

  it("requiredMetrics names a missing metric even without a budget", () => {
    const report = evaluatePerfBudget([{ route: "/", lcpMs: 1000 }], {
      defaults: { lcpMs: 2500 },
      requiredMetrics: ["cls"],
    });
    expect(report.missing).toEqual(["/ cls"]);
    expect(report.verdict).toBe("fail");
  });
});

describe("evaluatePerfBudget regression gate", () => {
  const baseline = [{ route: "/", lcpMs: 2000, cls: 0.05, inpMs: 150, ttfbMs: 500 }];

  it("regression delta recomputes against baseline; improvements are named, not failures", () => {
    const report = evaluatePerfBudget(
      [{ route: "/", lcpMs: 2400, cls: 0.04, inpMs: 150, ttfbMs: 500 }],
      { defaults, regressionTolerancePct: 0.1 },
      { baseline },
    );
    // lcp +20% regresses (still within absolute 2500), cls improves.
    expect(report.regressions).toEqual(["/ lcpMs"]);
    expect(report.improvements).toEqual(["/ cls"]);
    expect(report.breaches).toEqual([]);
    expect(report.verdict).toBe("fail");
    const check = report.checks.find((c) => c.kind === "regression" && c.metric === "lcpMs");
    expect(check?.delta).toBe(400);
    expect(check?.deltaPct).toBeCloseTo(0.2, 10);
    expect(check?.baseline).toBe(2000);
  });

  it("absolute floor keeps a negligible relative move from failing", () => {
    const report = evaluatePerfBudget(
      [{ route: "/", lcpMs: 2000, cls: 0.012, inpMs: 150, ttfbMs: 500 }],
      { defaults, regressionTolerancePct: 0.1, regressionToleranceAbs: { cls: 0.01 } },
      { baseline: [{ route: "/", lcpMs: 2000, cls: 0.01, inpMs: 150, ttfbMs: 500 }] },
    );
    expect(report.regressions).toEqual([]);
    expect(report.verdict).toBe("pass");
  });

  it("absolute and regression gates switch off independently; both off is rejected", () => {
    const current = [{ route: "/", lcpMs: 2400, cls: 0.04, inpMs: 150, ttfbMs: 500 }];
    const noRegression = evaluatePerfBudget(
      current,
      { defaults, enableRegression: false },
      { baseline },
    );
    expect(noRegression.regressionEnabled).toBe(false);
    expect(noRegression.verdict).toBe("pass");

    const noAbsolute = evaluatePerfBudget(
      [{ route: "/", lcpMs: 9000, cls: 0.04, inpMs: 150, ttfbMs: 500 }],
      { defaults, enableAbsolute: false, regressionTolerancePct: 10 },
      { baseline },
    );
    expect(noAbsolute.absoluteEnabled).toBe(false);
    expect(noAbsolute.breaches).toEqual([]);
    expect(noAbsolute.verdict).toBe("pass");

    expect(() =>
      evaluatePerfBudget(current, { defaults, enableAbsolute: false, enableRegression: false }, { baseline }),
    ).toThrow(/enables no gate/);
    expect(() => evaluatePerfBudget(current, { defaults, enableRegression: true })).toThrow(/no baseline/);
  });

  it("new and removed routes and baseline-missing metrics are named, not invented", () => {
    const report = evaluatePerfBudget(
      [
        { route: "/", lcpMs: 2000, cls: 0.05, inpMs: 150, ttfbMs: 500 },
        { route: "/new", lcpMs: 1000, cls: 0.01, inpMs: 80, ttfbMs: 200 },
      ],
      { defaults },
      {
        baseline: [
          { route: "/", lcpMs: 2000, cls: 0.05, inpMs: 150 },
          { route: "/gone", lcpMs: 1000, cls: 0.01, inpMs: 80, ttfbMs: 200 },
        ],
      },
    );
    expect(report.newRoutes).toEqual(["/new"]);
    expect(report.removedRoutes).toEqual(["/gone"]);
    expect(report.regressionSkipped).toEqual(["/ ttfbMs (absent in baseline)"]);
    expect(report.verdict).toBe("pass");
  });
});

describe("perf input validation (fail-closed)", () => {
  it("rejects malformed records and policies by name", () => {
    expect(() => parseRouteMetrics([{ route: "/", lcpMs: -1 }])).toThrow(/invalid perf value/);
    expect(() => parseRouteMetrics([{ route: "/", fidMs: 10 }])).toThrow(/unknown perf metric/);
    expect(() => parseRouteMetrics([{ route: "/" }, { route: "/" }])).toThrow(/duplicate route/);
    expect(() => parseRouteMetrics([{ lcpMs: 10 }])).toThrow(/non-empty route/);
    expect(() => parseRouteMetrics("nope")).toThrow(/must be a JSON array/);
    expect(() => parsePerfBudgetPolicy({ defaults: { lcpMs: 1 }, bogus: true })).toThrow(/unknown perf budget/);
    expect(() => parsePerfBudgetPolicy({})).toThrow(/sets no budget/);
    expect(() => parsePerfBudgetPolicy({ defaults: { cls: Number.NaN } })).toThrow(/invalid perf value/);
  });
});

describe("perf report rendering", () => {
  it("markdown and JSON agree; JUnit counts reconcile with checks", () => {
    const report = evaluatePerfBudget(
      [{ route: "/checkout", lcpMs: 3100, cls: 0.05, inpMs: 120 }],
      { defaults },
    );
    const md = renderPerfBudgetMarkdown(report, meta);
    expect(md).toContain("Verdict: fail");
    expect(md).toContain("/checkout lcpMs 3100ms exceeds budget 2500ms");
    expect(md).toContain("missing");
    const json = JSON.parse(renderPerfBudgetJson(report, meta)) as {
      perfBudget: { verdict: string; breaches: string[]; missing: string[] };
    };
    expect(json.perfBudget.verdict).toBe("fail");
    expect(json.perfBudget.breaches).toEqual(["/checkout lcpMs"]);
    expect(json.perfBudget.missing).toEqual(["/checkout ttfbMs"]);

    const xml = renderPerfBudgetJunitXml(report, meta);
    const failures = report.breaches.length + report.missing.length + report.regressions.length;
    expect(xml).toContain(`tests="${report.checks.length}" failures="${failures}"`);
    expect(xml).toContain('type="perf-breach"');
    expect(xml).toContain('type="perf-missing"');
    expect(xml).toContain('name="/checkout lcpMs (absolute)"');
  });
});

describe("perf CLI", () => {
  it("standalone perf command writes reports + junit and gates", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qa-perf-"));
    const metrics = join(dir, "metrics.json");
    const budget = join(dir, "budget.json");
    const junit = join(dir, "junit.xml");
    await writeFile(metrics, JSON.stringify([{ route: "/", lcpMs: 2100, cls: 0.04, inpMs: 150, ttfbMs: 420 }]));
    await writeFile(budget, JSON.stringify({ defaults }));
    const ok = await runPerfCli([
      "--perf-metrics", metrics, "--perf-budget", budget, "--out", join(dir, "out"), "--junit", junit,
    ]);
    expect(ok.exitCode).toBe(0);
    expect(await readFile(ok.reportMarkdownPath, "utf8")).toContain("Verdict: pass");
    expect(await readFile(junit, "utf8")).toContain('failures="0"');

    await writeFile(metrics, JSON.stringify([{ route: "/", lcpMs: 4000, cls: 0.04, inpMs: 150, ttfbMs: 420 }]));
    const bad = await runPerfCli(["--perf-metrics", metrics, "--perf-budget", budget, "--out", join(dir, "out2")]);
    expect(bad.exitCode).toBe(1);
    await expect(runPerfCli(["--perf-metrics", metrics])).rejects.toThrow(/must be supplied together/);
  });

  it("flake command composes flake + flake-budget + perf gates in pinned order", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qa-perf-flake-"));
    const runsDir = join(dir, "runs");
    await mkdir(runsDir);
    const pw = JSON.stringify({
      suites: [{ specs: [{ id: "t1", title: "steady", tests: [{ results: [{ status: "passed" }] }] }] }],
    });
    await writeFile(join(runsDir, "run-1.json"), pw);
    await writeFile(join(runsDir, "run-2.json"), pw);
    await writeFile(join(runsDir, "run-3.json"), pw);
    const metrics = join(dir, "metrics.json");
    await writeFile(metrics, JSON.stringify([{ route: "/", lcpMs: 4000, cls: 0.04, inpMs: 150, ttfbMs: 420 }]));
    const result = await runFlakeCli([
      "--runs-dir", runsDir,
      "--out", join(dir, "out"),
      "--perf-metrics", metrics,
      "--perf-budget", JSON.stringify({ defaults }),
    ]);
    // Flake side is clean; perf breach alone must fail the combined gate.
    expect(result.stableFailures).toEqual([]);
    expect(result.perfBudget?.verdict).toBe("fail");
    expect(result.exitCode).toBe(1);
    const json = JSON.parse(await readFile(result.reportJsonPath, "utf8")) as {
      perfBudget: { breaches: string[] };
    };
    expect(json.perfBudget.breaches).toEqual(["/ lcpMs"]);
    expect(await readFile(result.reportMarkdownPath, "utf8")).toContain("## Performance budget");
  });
});
