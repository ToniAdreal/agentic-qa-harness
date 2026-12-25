import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runMergeCli, runShardCli } from "../src/cli.js";
import type { TestRunResult } from "../src/flake.js";
import { aggregateShardReports, historicalDurations, planShards } from "../src/shard.js";

const r = (testId: string, status: TestRunResult["status"], durationMs?: number): TestRunResult => ({
  testId,
  title: testId,
  status,
  ...(durationMs === undefined ? {} : { durationMs }),
});

describe("planShards", () => {
  it("balances by historical duration, not by test count", () => {
    const plan = planShards(
      [
        { testId: "slow", durationMs: 1000 },
        { testId: "a", durationMs: 100 },
        { testId: "b", durationMs: 100 },
        { testId: "c", durationMs: 100 },
        { testId: "d", durationMs: 100 },
        { testId: "e", durationMs: 100 },
      ],
      2,
    );
    // Count-even splitting would give 1200/300; duration-greedy isolates the slow test.
    expect(plan.shards.map((s) => s.estimatedMs)).toEqual([1000, 500]);
    expect(plan.shards[0]?.testIds).toEqual(["slow"]);
    expect(plan.imbalanceMs).toBe(500);
    expect(plan.totalEstimatedMs).toBe(1500);
  });

  it("reaches a perfectly balanced plan in the README worked example", () => {
    const plan = planShards(
      [
        { testId: "a", durationMs: 900 },
        { testId: "b", durationMs: 800 },
        { testId: "c", durationMs: 700 },
        { testId: "d", durationMs: 100 },
        { testId: "e", durationMs: 100 },
        { testId: "f", durationMs: 100 },
      ],
      3,
    );
    expect(plan.shards.map((s) => s.estimatedMs)).toEqual([900, 900, 900]);
    expect(plan.imbalanceMs).toBe(0);
  });

  it("estimates unknown durations at the mean of known ones and names them", () => {
    const plan = planShards(
      [
        { testId: "known-600", durationMs: 600 },
        { testId: "known-300", durationMs: 300 },
        { testId: "new-test" },
      ],
      2,
    );
    expect(plan.estimatedTestIds).toEqual(["new-test"]);
    // new-test weighs (600+300)/2 = 450 and lands with known-300.
    expect(plan.shards.map((s) => s.estimatedMs)).toEqual([600, 750]);
  });

  it("spreads tests evenly by count when there is no history at all", () => {
    const plan = planShards(
      ["t1", "t2", "t3", "t4", "t5", "t6"].map((testId) => ({ testId })),
      3,
    );
    expect(plan.shards.map((s) => s.testCount)).toEqual([2, 2, 2]);
    expect(plan.estimatedTestIds).toHaveLength(6);
  });

  it("is deterministic regardless of input order", () => {
    const tests = [
      { testId: "a", durationMs: 500 },
      { testId: "b", durationMs: 500 },
      { testId: "c", durationMs: 200 },
      { testId: "d", durationMs: 200 },
    ];
    expect(planShards([...tests].reverse(), 2)).toEqual(planShards(tests, 2));
  });

  it("allows more shards than tests and an empty suite", () => {
    const plan = planShards([{ testId: "only", durationMs: 10 }], 3);
    expect(plan.shards.map((s) => s.testCount)).toEqual([1, 0, 0]);
    expect(planShards([], 2).imbalanceMs).toBe(0);
  });

  it("rejects duplicates, bad shard counts, and bad durations", () => {
    expect(() => planShards([{ testId: "a" }, { testId: "a" }], 2)).toThrow(/duplicate testId/);
    expect(() => planShards([], 0)).toThrow(/shardCount/);
    expect(() => planShards([], 1.5)).toThrow(/shardCount/);
    expect(() => planShards([{ testId: "a", durationMs: -1 }], 1)).toThrow(/durationMs/);
    expect(() => planShards([{ testId: "a", durationMs: Number.NaN }], 1)).toThrow(/durationMs/);
  });

  it("derives mean historical durations, leaving sample-less tests unknown", () => {
    const inputs = historicalDurations([
      [r("a", "passed", 100), r("b", "passed")],
      [r("a", "failed", 300)],
    ]);
    expect(inputs).toEqual([
      { testId: "a", title: "a", durationMs: 200 },
      { testId: "b", title: "b" },
    ]);
  });
});

describe("aggregateShardReports", () => {
  it("merges counts and passes when every shard is green", () => {
    const merged = aggregateShardReports([
      [r("a", "passed", 10), r("b", "skipped")],
      [r("c", "passed", 30)],
    ]);
    expect(merged.verdict).toBe("pass");
    expect([merged.totalResults, merged.uniqueTests, merged.passed, merged.skipped]).toEqual([3, 3, 2, 1]);
    expect(merged.shards.map((s) => s.durationMs)).toEqual([10, 30]);
    expect(merged.conflicts).toEqual([]);
  });

  it("fails the verdict on a stable failure in any shard", () => {
    const merged = aggregateShardReports([[r("a", "passed")], [r("b", "failed")]]);
    expect(merged.verdict).toBe("fail");
    expect(merged.stableFailureTestIds).toEqual(["b"]);
  });

  it("names cross-shard duplicates as conflicts and flags pass+fail as flaky", () => {
    const merged = aggregateShardReports([
      [r("dup", "passed"), r("a", "passed")],
      [r("dup", "failed"), r("b", "passed")],
    ]);
    expect(merged.conflicts).toEqual([{ testId: "dup", shardIndexes: [0, 1], statuses: ["passed", "failed"] }]);
    expect(merged.flakyTestIds).toEqual(["dup"]);
    // Flake semantics: reported, but does not fail the merged verdict alone.
    expect(merged.verdict).toBe("pass");
    expect(merged.uniqueTests).toBe(3);
    expect(merged.totalResults).toBe(4);
  });

  it("a duplicate that failed in every shard is a stable failure, not a flake", () => {
    const merged = aggregateShardReports([[r("dup", "failed")], [r("dup", "failed")]]);
    expect(merged.flakyTestIds).toEqual([]);
    expect(merged.stableFailureTestIds).toEqual(["dup"]);
    expect(merged.verdict).toBe("fail");
  });

  it("rejects duplicates inside one shard and empty input", () => {
    expect(() => aggregateShardReports([[r("a", "passed"), r("a", "failed")]])).toThrow(
      /duplicate testId in shard 0: a/,
    );
    expect(() => aggregateShardReports([])).toThrow(/at least one shard/);
  });
});

describe("shard / merge CLI", () => {
  function pwReport(entries: [string, string, number][]): string {
    return JSON.stringify({
      suites: [
        {
          specs: entries.map(([id, status, duration]) => ({
            id,
            title: id,
            tests: [{ results: [{ status, duration }] }],
          })),
        },
      ],
    });
  }

  it("plans from a tests file and merges per-shard reports with gating", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qa-shard-"));
    const testsPath = join(dir, "tests.json");
    await writeFile(
      testsPath,
      JSON.stringify([
        { testId: "slow", durationMs: 1000 },
        { testId: "a", durationMs: 100 },
        { testId: "b", durationMs: 100 },
      ]),
    );
    const planOut = join(dir, "plan.json");
    const planned = await runShardCli(["--shards", "2", "--tests", testsPath, "--out", planOut]);
    expect(planned.exitCode).toBe(0);
    const plan = JSON.parse(await readFile(planOut, "utf8")) as { shards: { testIds: string[] }[] };
    expect(plan.shards[0]?.testIds).toEqual(["slow"]);

    const shardsDir = join(dir, "shards");
    await import("node:fs/promises").then((fs) => fs.mkdir(shardsDir));
    await writeFile(join(shardsDir, "shard-0.json"), pwReport([["slow", "passed", 1000]]));
    await writeFile(
      join(shardsDir, "shard-1.json"),
      pwReport([
        ["a", "passed", 100],
        ["b", "failed", 100],
      ]),
    );
    const mergedOut = join(dir, "merged.json");
    const merged = await runMergeCli(["--shards-dir", shardsDir, "--out", mergedOut]);
    expect(merged.verdict).toBe("fail");
    expect(merged.exitCode).toBe(1);
    const doc = JSON.parse(await readFile(mergedOut, "utf8")) as { stableFailureTestIds: string[] };
    expect(doc.stableFailureTestIds).toEqual(["b"]);
    const ungated = await runMergeCli(["--merge", shardsDir, "--out", mergedOut, "--no-gate"]);
    expect(ungated.exitCode).toBe(0);
  });

  it("fails loudly on missing shard count or merge dir", async () => {
    await expect(runShardCli(["--tests", "x.json"])).rejects.toThrow(/--shards/);
    await expect(runShardCli(["--shards", "2"])).rejects.toThrow(/--tests/);
    await expect(runMergeCli([])).rejects.toThrow(/--shards-dir/);
  });
});
