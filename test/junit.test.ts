import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { analyzeRuns, type TestRunResult } from "../src/flake.js";
import {
  escapeXmlAttr,
  escapeXmlText,
  renderFlakeJunitXml,
  renderMergedShardJunitXml,
  sanitizeXmlChars,
} from "../src/junit.js";
import { renderFlakeReportJson } from "../src/report.js";
import { aggregateShardReports } from "../src/shard.js";
import { runFlakeCli, runMergeCli } from "../src/cli.js";

const meta = { suite: "checkout e2e", generatedAt: "2026-12-27T14:30:00.000Z" };

function mk(testId: string, status: TestRunResult["status"], durationMs?: number): TestRunResult {
  return { testId, title: `title ${testId}`, status, ...(durationMs === undefined ? {} : { durationMs }) };
}

/** steady pass, stable fail, quarantined flake (1/3), tolerated flake (1/10 at threshold), one-shot. */
function verdictRuns(): TestRunResult[][] {
  const runs: TestRunResult[][] = [];
  for (let i = 0; i < 10; i += 1) {
    const run: TestRunResult[] = [
      mk("steady", "passed"),
      mk("broken", "failed"),
      mk("tolerated", i === 0 ? "failed" : "passed"),
    ];
    if (i < 3) run.push(mk("quarantined-one", i === 1 ? "failed" : "passed"));
    if (i === 0) run.push(mk("one-shot", "failed"));
    runs.push(run);
  }
  return runs;
}

function rootAttrs(xml: string): Record<string, string> {
  const match = xml.match(/<testsuites ([^>]*)>/);
  const attrs: Record<string, string> = {};
  for (const pair of (match?.[1] ?? "").matchAll(/(\w+)="([^"]*)"/g)) attrs[pair[1] as string] = pair[2] as string;
  return attrs;
}

describe("renderFlakeJunitXml", () => {
  it("maps verdicts gate-aligned: stable-fail failure, quarantined + insufficient skipped, tolerated flake passes", () => {
    const xml = renderFlakeJunitXml(analyzeRuns(verdictRuns()), meta);
    expect(xml).toContain(`<failure message="stable failure: failed all 10 observed runs`);
    expect(xml).toContain(`type="stable-failure"`);
    // quarantined: skipped with named property, never a bare pass
    expect(xml).toContain(`<skipped message="quarantined flake: flakeRate 0.3333 &gt; threshold 0.1`);
    expect(xml).toContain(`<property name="quarantined" value="true"/>`);
    expect(xml).toContain(`<property name="verdict" value="flaky"/>`);
    // insufficient-data single failure is visible as skipped, not hidden as pass or failed
    expect(xml).toContain(`<skipped message="insufficient data: 1 non-skipped observation (0 passes, 1 fails)`);
    // tolerated flake (exactly at threshold) has no failure/skipped child
    const tolerated = xml.split("\n").filter((l) => l.includes("tolerated") || l.includes("flakeRate"));
    expect(tolerated.some((l) => l.includes(`value="0.1000"`))).toBe(true);
    expect(xml.match(/<failure /g)).toHaveLength(1);
    expect(xml.match(/<skipped /g)).toHaveLength(2);
  });

  it("counts reconcile with the JSON report summary", () => {
    const analysis = analyzeRuns(verdictRuns());
    const json = JSON.parse(renderFlakeReportJson(analysis, meta)) as {
      summary: { totalTests: number; stableFail: number; quarantined: number; insufficientData: number };
    };
    const attrs = rootAttrs(renderFlakeJunitXml(analysis, meta));
    expect(Number(attrs.tests)).toBe(json.summary.totalTests);
    expect(Number(attrs.failures)).toBe(json.summary.stableFail);
    expect(Number(attrs.skipped)).toBe(json.summary.quarantined + json.summary.insufficientData);
    expect(attrs.errors).toBe("0");
    expect(attrs.name).toBe("checkout e2e");
  });

  it("golden output for a minimal suite", () => {
    const analysis = analyzeRuns([
      [mk("a", "passed")],
      [mk("a", "passed")],
    ]);
    expect(renderFlakeJunitXml(analysis, meta)).toBe(
      [
        `<?xml version="1.0" encoding="UTF-8"?>`,
        `<testsuites name="checkout e2e" tests="1" failures="0" errors="0" skipped="0">`,
        `  <testsuite name="checkout e2e" tests="1" failures="0" errors="0" skipped="0" timestamp="2026-12-27T14:30:00.000Z">`,
        `    <properties>`,
        `      <property name="totalRuns" value="2"/>`,
        `      <property name="flakeThreshold" value="0.1"/>`,
        `      <property name="minRuns" value="2"/>`,
        `    </properties>`,
        `    <testcase classname="checkout e2e" name="title a">`,
        `      <properties>`,
        `        <property name="testId" value="a"/>`,
        `        <property name="verdict" value="stable-pass"/>`,
        `        <property name="quarantined" value="false"/>`,
        `        <property name="flakeRate" value="0.0000"/>`,
        `        <property name="passes" value="2"/>`,
        `        <property name="fails" value="0"/>`,
        `        <property name="skips" value="0"/>`,
        `        <property name="transitions" value="0"/>`,
        `      </properties>`,
        `    </testcase>`,
        `  </testsuite>`,
        `</testsuites>`,
        ``,
      ].join("\n"),
    );
  });

  it("emits durations as seconds that re-add, and omits time when unknown", () => {
    const analysis = analyzeRuns(verdictRuns());
    const withTime = renderFlakeJunitXml(analysis, meta, undefined, {
      durationsMs: { steady: 1500, broken: 250, "quarantined-one": 0, tolerated: 1234, "one-shot": 16 },
    });
    const caseTimes = [...withTime.matchAll(/<testcase [^>]*time="([\d.]+)"/g)].map((m) => Number(m[1]));
    expect(caseTimes).toHaveLength(5);
    expect(caseTimes.reduce((a, b) => a + b, 0)).toBeCloseTo(3.0, 6);
    expect(rootAttrs(withTime).time).toBe("3.000");
    expect(withTime).toContain(`time="1.500"`);
    const without = renderFlakeJunitXml(analysis, meta);
    expect(without).not.toContain(" time=");
    expect(() => renderFlakeJunitXml(analysis, meta, undefined, { durationsMs: { steady: -1 } })).toThrow(
      /invalid durationMs for steady/,
    );
  });

  it("carries governance verdict as suite properties", () => {
    const xml = renderFlakeJunitXml(analyzeRuns(verdictRuns()), meta, {
      verdict: "warn",
      evaluatedAt: meta.generatedAt,
      active: [],
      expiringSoon: [],
      inGrace: [],
      expired: [],
      releaseProposals: [],
      budget: { limit: null, activeCount: 0, exceeded: false },
      reasons: [],
    });
    expect(xml).toContain(`<property name="quarantineGovernanceVerdict" value="warn"/>`);
  });

  it("fails closed on a bad suite name or timestamp, and normalizes the timestamp", () => {
    const analysis = analyzeRuns([[mk("a", "passed")], [mk("a", "passed")]]);
    expect(() => renderFlakeJunitXml(analysis, { suite: "  ", generatedAt: meta.generatedAt })).toThrow(/suite/);
    expect(() => renderFlakeJunitXml(analysis, { suite: "s", generatedAt: "not-a-date" })).toThrow(/generatedAt/);
    expect(renderFlakeJunitXml(analysis, { suite: "s", generatedAt: "2026-12-27T22:30:00+08:00" })).toContain(
      `timestamp="2026-12-27T14:30:00.000Z"`,
    );
  });
});

describe("XML escaping and sanitizing", () => {
  it("escapes attribute and text metacharacters including whitespace controls", () => {
    expect(escapeXmlAttr(`a & <b> "c"\n\t\r`)).toBe("a &amp; &lt;b&gt; &quot;c&quot;&#10;&#9;&#13;");
    expect(escapeXmlText(`x ]]> & <y>\r`)).toBe("x ]]&gt; &amp; &lt;y&gt;&#13;");
  });

  it("strips XML-illegal control characters but keeps CJK and astral characters", () => {
    expect(sanitizeXmlChars("a\u0000b\u0007c\u001fd")).toBe("abcd");
    expect(sanitizeXmlChars("结账 \u{1F600} ok")).toBe("结账 \u{1F600} ok");
    const analysis = analyzeRuns([
      [{ testId: "evil", title: `pay <now> & "go"\u0001`, status: "failed" }],
      [{ testId: "evil", title: `pay <now> & "go"\u0001`, status: "failed" }],
    ]);
    const xml = renderFlakeJunitXml(analysis, meta);
    expect(xml).toContain(`name="pay &lt;now&gt; &amp; &quot;go&quot;"`);
    expect(xml).not.toContain("\u0001");
  });
});

describe("renderMergedShardJunitXml", () => {
  it("renders one suite per shard with counts reconciling to merged totals and flake named", () => {
    const merged = aggregateShardReports([
      [mk("a", "passed", 100), mk("shared", "passed", 50), mk("skip-me", "skipped")],
      [mk("b", "failed", 200), mk("shared", "failed", 60)],
      [],
    ]);
    const xml = renderMergedShardJunitXml(merged, meta);
    const attrs = rootAttrs(xml);
    expect(Number(attrs.tests)).toBe(merged.totalResults);
    expect(Number(attrs.failures)).toBe(merged.failed);
    expect(Number(attrs.skipped)).toBe(merged.skipped);
    expect(attrs.time).toBe("0.410");
    expect(xml).toContain(`<testsuite name="checkout e2e shard 2" tests="0" failures="0" errors="0" skipped="0"`);
    // cross-shard flake failing occurrence is a failure, named as a flake
    expect(xml).toContain("cross-shard flake; merged gate does not fail on this alone");
    expect(xml).toContain(`<property name="crossShardFlake" value="true"/>`);
    expect(xml).toContain(`<property name="crossShardConflict" value="true"/>`);
    // stable failure named too
    expect(xml).toContain(`<property name="stableFailure" value="true"/>`);
    expect(xml.match(/<testcase /g)).toHaveLength(5);
  });

  it("omits time for missing or unusable durations", () => {
    const merged = aggregateShardReports([[mk("a", "passed"), mk("b", "passed", -5)]]);
    const xml = renderMergedShardJunitXml(merged, meta);
    expect(xml).not.toContain(" time=");
  });
});

describe("CLI --junit", () => {
  function pwReport(entries: [string, string, number][]): string {
    return JSON.stringify({
      suites: [
        {
          specs: entries.map(([id, status, duration]) => ({
            id,
            title: `title ${id}`,
            tests: [{ results: [{ status, duration }] }],
          })),
        },
      ],
    });
  }

  it("flake --junit writes a gate-aligned report with summed durations", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qa-junit-"));
    const runsDir = join(dir, "runs");
    await mkdir(runsDir);
    await writeFile(join(runsDir, "run-1.json"), pwReport([["t1", "passed", 100], ["t2", "passed", 200]]));
    await writeFile(join(runsDir, "run-2.json"), pwReport([["t1", "failed", 300], ["t2", "passed", 200]]));
    await writeFile(join(runsDir, "run-3.json"), pwReport([["t1", "passed", 100], ["t2", "passed", 200]]));
    const junitPath = join(dir, "ci", "junit.xml");
    const result = await runFlakeCli(["--runs-dir", runsDir, "--out", join(dir, "out"), "--junit", junitPath]);
    expect(result.junitPath).toBe(junitPath);
    const xml = await readFile(junitPath, "utf8");
    expect(rootAttrs(xml)).toMatchObject({ tests: "2", failures: "0", skipped: "1", time: "1.100" });
    expect(xml).toContain("quarantined flake");
  });

  it("merge --junit writes per-shard suites; a valueless --junit is a named error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qa-junit-merge-"));
    const shardsDir = join(dir, "shards");
    await mkdir(shardsDir);
    await writeFile(join(shardsDir, "shard-0.json"), pwReport([["a", "passed", 100]]));
    await writeFile(join(shardsDir, "shard-1.json"), pwReport([["b", "failed", 50]]));
    const junitPath = join(dir, "junit.xml");
    const result = await runMergeCli(["--shards-dir", shardsDir, "--out", join(dir, "m.json"), "--junit", junitPath]);
    expect(result.junitPath).toBe(junitPath);
    const xml = await readFile(junitPath, "utf8");
    expect(rootAttrs(xml)).toMatchObject({ tests: "2", failures: "1", skipped: "0" });
    expect(xml).toContain(`name="agentic-qa-harness shard 1"`);
    await expect(runMergeCli(["--shards-dir", shardsDir, "--junit"])).rejects.toThrow(/--junit requires/);
    await expect(runFlakeCli(["--runs-dir", shardsDir, "--junit", "--no-gate"])).rejects.toThrow(/--junit requires/);
  });
});
