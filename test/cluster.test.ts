import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  clusterFailures,
  clusterIdsByTestId,
  normalizeErrorSignature,
  renderClusterReportJson,
  renderClusterReportMarkdown,
  type ClusterSource,
} from "../src/cluster.js";
import { analyzeRuns, type TestRunResult } from "../src/flake.js";
import { renderFlakeJunitXml, renderMergedShardJunitXml } from "../src/junit.js";
import { parsePlaywrightJsonReport, playwrightReportStartTime } from "../src/playwrightJson.js";
import { aggregateShardReports } from "../src/shard.js";
import { runClusterCli } from "../src/cli.js";

const meta = { suite: "checkout e2e", generatedAt: "2026-12-29T00:00:00.000Z" };

function fail(testId: string, error?: string): TestRunResult {
  return { testId, title: `title ${testId}`, status: "failed", ...(error === undefined ? {} : { error }) };
}
function pass(testId: string): TestRunResult {
  return { testId, title: `title ${testId}`, status: "passed" };
}

const TIMEOUT_A =
  "TimeoutError: locator.click: Timeout 30000ms exceeded at http://localhost:3100/orders?cart=1 " +
  "(2026-12-27T09:00:05.000Z) request 550e8400-e29b-41d4-a716-446655440000 " +
  "in /home/ci/work/e2e/checkout.spec.ts:42:7";
const TIMEOUT_B =
  "TimeoutError: locator.click: Timeout 5s exceeded at http://localhost:4173/orders?cart=99 " +
  "(2026-12-29T23:59:59.000Z) request 9b2f2076-3c1a-4e5d-8f00-123456789abc " +
  "in /Users/dev/repo/e2e/checkout.spec.ts:99:13";

describe("normalizeErrorSignature", () => {
  it("same root cause with different paths, lines, timestamps, UUIDs, ports, durations -> same signature", () => {
    const a = normalizeErrorSignature(TIMEOUT_A);
    const b = normalizeErrorSignature(TIMEOUT_B);
    expect(b).toEqual(a);
    expect(a.skeleton).toBe(
      "TimeoutError: locator.click: Timeout <duration> exceeded at http://localhost:<port>/orders?<query> " +
        "(<timestamp>) request <uuid> in <path>",
    );
    expect(a.id).toMatch(/^cluster-[0-9a-f]{12}$/);
    expect(a.empty).toBe(false);
  });

  it("strips Windows paths, addresses, hex ids, pids, and stack frames", () => {
    const sig = normalizeErrorSignature(
      "Error: seed failed C:\\Users\\ci\\data\\seed.json pid 4242 at 0x7f8a1b2c sha abc1234def5678\n" +
        "    at seed (src/seed.ts:10:5)\n    at main (src/main.ts:3:1)",
    );
    expect(sig.skeleton).toBe("Error: seed failed <path> pid <pid> at <addr> sha <hex>");
  });

  it("different errors stay different: status codes and routes are preserved", () => {
    const a = normalizeErrorSignature("Error: expect(received).toBe(expected) Expected: 200 Received: 404");
    const b = normalizeErrorSignature("Error: expect(received).toBe(expected) Expected: 201 Received: 500");
    expect(a.id).not.toBe(b.id);
    expect(normalizeErrorSignature("Error: GET /orders failed").id).not.toBe(
      normalizeErrorSignature("Error: GET /login failed").id,
    );
    expect(normalizeErrorSignature("TimeoutError: click").id).not.toBe(
      normalizeErrorSignature("TypeError: click").id,
    );
  });

  it("empty variants are named, distinct, and never merge with real errors", () => {
    const variants = [
      normalizeErrorSignature(undefined),
      normalizeErrorSignature(null),
      normalizeErrorSignature(""),
      normalizeErrorSignature("  \n\t "),
      normalizeErrorSignature("    at checkout (src/cart.ts:10:5)"),
      normalizeErrorSignature("    at refund (src/cart.ts:10:5)"),
    ];
    expect(variants.map((v) => v.skeleton)).toEqual([
      "(no error message: missing)",
      "(no error message: missing)",
      "(no error message: empty)",
      "(no error message: whitespace-only)",
      "(no error message: stack-only) at checkout",
      "(no error message: stack-only) at refund",
    ]);
    expect(new Set(variants.map((v) => v.id)).size).toBe(5);
    expect(variants.every((v) => v.empty)).toBe(true);
    const report = clusterFailures([
      { id: "run-1", results: [fail("a"), fail("b", ""), fail("c", "Error: real")] },
    ]);
    expect(report.totalClusters).toBe(3);
    expect(report.clusters.every((c) => c.size === 1)).toBe(true);
  });
});

describe("clusterFailures", () => {
  it("clusters across runs and shards with affected tests and quarantine overlap named", () => {
    const sources: ClusterSource[] = [
      {
        id: "run-1",
        kind: "run",
        timestamp: "2026-12-27T09:00:00.000Z",
        results: [fail("checkout-flow", TIMEOUT_A), fail("broken", "Error: boom"), pass("steady")],
      },
      {
        id: "shard-0",
        kind: "shard",
        timestamp: "2026-12-28T09:00:00.000Z",
        results: [fail("refund-flow", TIMEOUT_B), fail("checkout-flow", TIMEOUT_B)],
      },
      {
        id: "shard-1",
        kind: "shard",
        timestamp: "2026-12-28T09:05:00.000Z",
        results: [fail("refund-flow", TIMEOUT_A)],
      },
    ];
    const report = clusterFailures(sources, { quarantinedTestIds: ["checkout-flow", "unrelated"] });
    expect(report.totalFailures).toBe(5);
    expect(report.totalClusters).toBe(2);
    const [big, small] = report.clusters;
    expect(big?.size).toBe(4);
    expect(big?.affectedTestIds).toEqual(["checkout-flow", "refund-flow"]);
    // equal failure counts tie-break by testId
    expect(big?.affectedTests).toEqual([
      { testId: "checkout-flow", title: "title checkout-flow", failures: 2 },
      { testId: "refund-flow", title: "title refund-flow", failures: 2 },
    ]);
    expect(big?.sourceIds).toEqual(["run-1", "shard-0", "shard-1"]);
    expect(big?.quarantineOverlap).toEqual(["checkout-flow"]);
    expect(big?.firstSeen).toEqual({
      sourceId: "run-1",
      sourceKind: "run",
      sourceIndex: 0,
      timestamp: "2026-12-27T09:00:00.000Z",
    });
    expect(small?.signature).toBe("Error: boom");
    expect(small?.quarantineOverlap).toEqual([]);
    // every occurrence carries its cluster id for JSON consumers
    expect(report.clusters.flatMap((c) => c.occurrences.map((o) => o.clusterId))).toEqual([
      big?.id,
      big?.id,
      big?.id,
      big?.id,
      small?.id,
    ]);
    expect(clusterIdsByTestId(report)["checkout-flow"]).toEqual([big?.id]);
  });

  it("first-seen is recomputed from timestamps, not input order", () => {
    const late: ClusterSource = {
      id: "run-late",
      kind: "run",
      timestamp: "2026-12-29T09:00:00.000Z",
      results: [fail("a", "Error: boom")],
    };
    const early: ClusterSource = {
      id: "run-early",
      kind: "run",
      timestamp: "2026-12-27T09:00:00.000Z",
      results: [fail("b", "Error: boom")],
    };
    const both = clusterFailures([late, early]);
    expect(both.clusters[0]?.firstSeen.sourceId).toBe("run-early");
    expect(both.clusters[0]?.lastSeen.sourceId).toBe("run-late");
    // dropping the earliest source moves first-seen; nothing is cached
    expect(clusterFailures([late]).clusters[0]?.firstSeen.sourceId).toBe("run-late");
    // without timestamps, input order decides
    const untimed = clusterFailures([
      { id: "first-in", results: [fail("a", "Error: boom")] },
      { id: "second-in", results: [fail("b", "Error: boom")] },
    ]);
    expect(untimed.clusters[0]?.firstSeen.sourceId).toBe("first-in");
    expect(untimed.clusters[0]?.lastSeen.sourceId).toBe("second-in");
  });

  it("sorts by size descending with signature tie-break, deterministically", () => {
    const report = clusterFailures([
      {
        id: "run-1",
        results: [
          fail("a", "Error: zebra"),
          fail("b", "Error: apple"),
          fail("c", "Error: mango"),
          fail("d", "Error: mango"),
        ],
      },
    ]);
    expect(report.clusters.map((c) => [c.signature, c.size])).toEqual([
      ["Error: mango", 2],
      ["Error: apple", 1],
      ["Error: zebra", 1],
    ]);
    expect(renderClusterReportMarkdown(report, meta)).toBe(renderClusterReportMarkdown(report, meta));
  });

  it("rejects malformed input by name instead of clustering garbage", () => {
    expect(() => clusterFailures([])).toThrow(/at least one source/);
    expect(() =>
      clusterFailures([
        { id: "run-1", results: [] },
        { id: "run-1", results: [] },
      ]),
    ).toThrow(/duplicate cluster source id/);
    expect(() => clusterFailures([{ id: "run-1", timestamp: "not-a-date", results: [] }])).toThrow(
      /invalid timestamp/,
    );
    expect(() =>
      clusterFailures([
        { id: "run-1", results: [fail("a", "Error: x"), fail("a", "Error: y")] },
      ]),
    ).toThrow(/duplicate testId in source run-1/);
    expect(() => clusterFailures([{ id: "run-1", results: [] }], { quarantinedTestIds: [""] })).toThrow(
      /quarantinedTestIds/,
    );
  });

  it("markdown and JSON reports name size, first-seen, overlap, and the heuristic boundary", () => {
    const report = clusterFailures(
      [{ id: "run-1", kind: "run", results: [fail("a", TIMEOUT_A), fail("b", TIMEOUT_B)] }],
      { quarantinedTestIds: ["b"] },
    );
    const md = renderClusterReportMarkdown(report, meta);
    expect(md).toContain("# Failure clusters — checkout e2e");
    expect(md).toContain("failures: 2 · clusters: 1");
    expect(md).toContain("not root-cause proof");
    expect(md).toContain("Quarantine overlap: b");
    const json = JSON.parse(renderClusterReportJson(report, meta)) as {
      totalFailures: number;
      clusters: { id: string; size: number; occurrences: { clusterId: string }[] }[];
    };
    expect(json.totalFailures).toBe(2);
    expect(json.clusters[0]?.occurrences.every((o) => o.clusterId === json.clusters[0]?.id)).toBe(true);
    const empty = clusterFailures([{ id: "run-1", results: [pass("a")] }]);
    expect(renderClusterReportMarkdown(empty, meta)).toContain("No failures to cluster.");
  });
});

describe("cluster ids in JUnit export", () => {
  it("flake export carries clusterId on failing tests; merged export only on failing occurrences", () => {
    const runs: TestRunResult[][] = [
      [fail("broken", "Error: boom"), pass("steady")],
      [fail("broken", "Error: boom"), pass("steady")],
    ];
    const report = clusterFailures(runs.map((results, i) => ({ id: `run-${i + 1}`, kind: "run" as const, results })));
    const xml = renderFlakeJunitXml(analyzeRuns(runs), meta, undefined, {
      clusterIdsByTestId: clusterIdsByTestId(report),
    });
    expect(xml).toContain(`<property name="clusterId" value="${report.clusters[0]?.id}"/>`);
    expect(xml.match(/clusterId/g)).toHaveLength(1);

    const shards: TestRunResult[][] = [[fail("a", "Error: boom")], [pass("a")]];
    const shardReport = clusterFailures(
      shards.map((results, i) => ({ id: `shard-${i}`, kind: "shard" as const, results })),
    );
    const mergedXml = renderMergedShardJunitXml(aggregateShardReports(shards), meta, {
      clusterIdByOccurrence: { "0:a": shardReport.clusters[0]?.id as string, "1:a": "cluster-should-not-appear" },
    });
    expect(mergedXml).toContain(`<property name="clusterId" value="${shardReport.clusters[0]?.id}"/>`);
    expect(mergedXml).not.toContain("cluster-should-not-appear");
    expect(() =>
      renderMergedShardJunitXml(aggregateShardReports(shards), meta, { clusterIdByOccurrence: { "0:a": "" } }),
    ).toThrow(/invalid clusterIdByOccurrence/);
  });
});

describe("Playwright error ingestion", () => {
  it("keeps error text and startTime so real reports cluster by signature", () => {
    const doc = {
      stats: { startTime: "2026-12-27T09:00:00.000Z" },
      suites: [
        {
          specs: [
            {
              id: "t1",
              title: "checkout",
              tests: [
                {
                  results: [
                    {
                      status: "failed",
                      duration: 10,
                      error: { message: TIMEOUT_A, stack: "TimeoutError: locator.click\n    at checkout (e2e/x.ts:1:1)" },
                    },
                  ],
                },
              ],
            },
            { id: "t2", title: "silent", tests: [{ results: [{ status: "failed", duration: 5 }] }] },
          ],
        },
      ],
    };
    const results = parsePlaywrightJsonReport(doc);
    expect(results[0]?.error).toContain("TimeoutError: locator.click: Timeout 30000ms");
    expect(results[0]?.error).not.toContain("TimeoutError: locator.click\nTimeoutError");
    expect(results[1]?.error).toBeUndefined();
    expect(playwrightReportStartTime(doc)).toBe("2026-12-27T09:00:00.000Z");
    expect(playwrightReportStartTime({ stats: { startTime: "junk" } })).toBeUndefined();
  });
});

function pwReport(specs: { id: string; status: string; error?: string }[], startTime: string): string {
  return JSON.stringify({
    stats: { startTime },
    suites: [
      {
        specs: specs.map((s) => ({
          id: s.id,
          title: `title ${s.id}`,
          tests: [
            {
              results: [
                {
                  status: s.status,
                  duration: 100,
                  ...(s.error ? { error: { message: s.error } } : {}),
                },
              ],
            },
          ],
        })),
      },
    ],
  });
}

describe("runClusterCli", () => {
  it("clusters a runs dir, names quarantine overlap from the flake analysis, writes md/json/junit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qa-cluster-"));
    const runsDir = join(dir, "runs");
    const outDir = join(dir, "out");
    await mkdir(runsDir);
    // flaky-one fails 1/3 with the timeout; refund-flow fails 3/3 with
    // the same root cause in different volatile clothing.
    await writeFile(
      join(runsDir, "run-1.json"),
      pwReport(
        [
          { id: "flaky-one", status: "passed" },
          { id: "refund-flow", status: "failed", error: TIMEOUT_A },
        ],
        "2026-12-27T09:00:00.000Z",
      ),
    );
    await writeFile(
      join(runsDir, "run-2.json"),
      pwReport(
        [
          { id: "flaky-one", status: "failed", error: TIMEOUT_B },
          { id: "refund-flow", status: "failed", error: TIMEOUT_B },
        ],
        "2026-12-28T09:00:00.000Z",
      ),
    );
    await writeFile(
      join(runsDir, "run-3.json"),
      pwReport(
        [
          { id: "flaky-one", status: "passed" },
          { id: "refund-flow", status: "failed", error: TIMEOUT_A },
        ],
        "2026-12-29T09:00:00.000Z",
      ),
    );
    const junitPath = join(outDir, "junit.xml");
    const result = await runClusterCli(["--runs-dir", runsDir, "--out", outDir, "--junit", junitPath]);
    expect(result.exitCode).toBe(0);
    expect(result.totalFailures).toBe(4);
    expect(result.totalClusters).toBe(1);
    expect(result.report.clusters[0]?.quarantineOverlap).toEqual(["flaky-one"]);
    expect(result.report.clusters[0]?.firstSeen.sourceId).toBe("run:run-1.json");
    const md = await readFile(result.reportMarkdownPath, "utf8");
    expect(md).toContain("## " + (result.clusterIds[0] as string));
    const json = JSON.parse(await readFile(result.reportJsonPath, "utf8")) as { totalClusters: number };
    expect(json.totalClusters).toBe(1);
    const xml = await readFile(junitPath, "utf8");
    expect(xml).toContain(`<property name="clusterId" value="${result.clusterIds[0]}"/>`);
  });

  it("clusters a shards dir with per-occurrence JUnit cluster ids, and rejects ambiguous input", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qa-cluster-shard-"));
    const shardsDir = join(dir, "shards");
    const outDir = join(dir, "out");
    await mkdir(shardsDir);
    await writeFile(
      join(shardsDir, "shard-0.json"),
      pwReport([{ id: "a", status: "failed", error: TIMEOUT_A }], "2026-12-28T09:00:00.000Z"),
    );
    await writeFile(
      join(shardsDir, "shard-1.json"),
      pwReport([{ id: "b", status: "failed", error: TIMEOUT_B }], "2026-12-28T09:05:00.000Z"),
    );
    const junitPath = join(outDir, "junit.xml");
    const result = await runClusterCli([
      "--shards-dir",
      shardsDir,
      "--out",
      outDir,
      "--quarantine",
      "b",
      "--junit",
      junitPath,
    ]);
    expect(result.totalFailures).toBe(2);
    expect(result.totalClusters).toBe(1);
    expect(result.report.clusters[0]?.quarantineOverlap).toEqual(["b"]);
    const xml = await readFile(junitPath, "utf8");
    expect(xml.match(/name="clusterId"/g)).toHaveLength(2);

    await expect(runClusterCli([])).rejects.toThrow(/--runs-dir/);
    await expect(runClusterCli(["--runs-dir"])).rejects.toThrow(/requires a value/);
    await expect(
      runClusterCli(["--runs-dir", shardsDir, "--shards-dir", shardsDir, "--junit", junitPath]),
    ).rejects.toThrow(/ambiguous/);
  });
});
