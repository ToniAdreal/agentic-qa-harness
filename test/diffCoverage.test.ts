import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runDiffCoverageCli } from "../src/cli.js";
import {
  diffCoverageGateExitCode,
  evaluateDiffCoverage,
  parseChangedFileCoverage,
  parseChangedLines,
  parseDiffCoveragePolicy,
  renderDiffCoverageJson,
  renderDiffCoverageMarkdown,
  type ChangedFileCoverage,
} from "../src/diffCoverage.js";
import { renderDiffCoverageJunitXml } from "../src/junit.js";

const meta = { suite: "demo", generatedAt: "2026-12-31T00:00:00.000Z" };
const now = "2026-12-31T00:00:00.000Z";

function file(overrides: Partial<ChangedFileCoverage> = {}): ChangedFileCoverage {
  return { file: "src/a.ts", changedLines: [1, 2, 3, 4, 5], coveredLines: [1, 2, 3, 4], ...overrides };
}

describe("evaluateDiffCoverage floors", () => {
  it("recomputes diff coverage from line sets and passes exactly at both floors", () => {
    // 4/5 = 80% global exactly; per-file floor 0.8 exactly.
    const report = evaluateDiffCoverage([file()], { minDiffCoverage: 0.8, minFileCoverage: 0.8 });
    expect(report.verdict).toBe("pass");
    expect(report.diffCoverage).toBeCloseTo(0.8);
    expect(report.coveredChangedLines).toBe(4);
    expect(report.executableChangedLines).toBe(5);
    expect(report.uncoveredByFile).toEqual({ "src/a.ts": [5] });
    expect(diffCoverageGateExitCode(report)).toBe(0);
  });

  it("fails below the global floor naming uncovered lines per file", () => {
    const report = evaluateDiffCoverage(
      [file({ coveredLines: [1, 2] }), file({ file: "src/b.ts", changedLines: [7, 8], coveredLines: [7, 8] })],
      { minDiffCoverage: 0.8, minFileCoverage: 0.3 },
    );
    // (2 + 2) / 7 = 57.14% < 80%; each file clears its 30% floor.
    expect(report.verdict).toBe("fail");
    expect(report.globalBreach).toBe(true);
    expect(report.belowFloor).toEqual([]);
    expect(report.reasons[0]).toContain("diff coverage 57.14% below min 80.00% (4 of 7");
    expect(report.worstOffenders).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("per-file floor catches an untested file a global pass would carry", () => {
    const report = evaluateDiffCoverage(
      [
        file({ file: "src/big.ts", changedLines: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], coveredLines: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }),
        file({ file: "src/small.ts", changedLines: [1, 2], coveredLines: [] }),
      ],
      { minDiffCoverage: 0.8, minFileCoverage: 0.5 },
    );
    // Global 10/12 = 83.33% passes; small.ts at 0% breaches its floor.
    expect(report.globalBreach).toBe(false);
    expect(report.verdict).toBe("fail");
    expect(report.belowFloor).toEqual(["src/small.ts"]);
    expect(report.reasons.join(" ")).toContain("uncovered: 1, 2");
  });

  it("fileOverrides replace the per-file floor for the named file only", () => {
    const report = evaluateDiffCoverage([file()], {
      minDiffCoverage: 0.8,
      minFileCoverage: 0.9,
      fileOverrides: { "src/a.ts": 0.8 },
    });
    expect(report.verdict).toBe("pass");
    expect(report.findings[0]?.minFileCoverage).toBe(0.8);
  });

  it("zero files fails by name instead of passing vacuously", () => {
    const report = evaluateDiffCoverage([], {});
    expect(report.verdict).toBe("fail");
    expect(report.diffCoverage).toBeNull();
    expect(report.reasons[0]).toContain("no changed files evaluated");
  });
});

describe("evaluateDiffCoverage unknown and exemptions", () => {
  it("missing coverage data is UNKNOWN: counted uncovered, named, and failing", () => {
    const report = evaluateDiffCoverage(
      [file(), file({ file: "src/legacy.ts", changedLines: [5, 6], coveredLines: undefined })],
      { minDiffCoverage: 0.5, minFileCoverage: 0.5 },
    );
    // Global 4/7 = 57.14% clears 50%, but unknown data still fails.
    expect(report.globalBreach).toBe(false);
    expect(report.verdict).toBe("fail");
    expect(report.unknown).toEqual(["src/legacy.ts"]);
    expect(report.unknownByFile).toEqual({ "src/legacy.ts": [5, 6] });
    expect(report.unknownChangedLines).toBe(2);
    expect(report.reasons.join(" ")).toContain("coverage UNKNOWN for changed lines 5, 6");
  });

  it("failOnUnknown false downgrades unknown to a warning but keeps the denominator penalty", () => {
    const report = evaluateDiffCoverage(
      [file({ file: "src/legacy.ts", changedLines: [5, 6], coveredLines: undefined })],
      { minDiffCoverage: 0, minFileCoverage: 0, failOnUnknown: false },
    );
    expect(report.verdict).toBe("pass");
    expect(report.diffCoverage).toBe(0);
    expect(report.warnings.join(" ")).toContain("UNKNOWN");
  });

  it("empty coveredLines is known-zero, distinct from unknown", () => {
    const report = evaluateDiffCoverage([file({ coveredLines: [] })], { minDiffCoverage: 0, minFileCoverage: 0.5 });
    expect(report.unknown).toEqual([]);
    expect(report.belowFloor).toEqual(["src/a.ts"]);
    expect(report.uncoveredByFile).toEqual({ "src/a.ts": [1, 2, 3, 4, 5] });
  });

  it("pure deletions and non-executable changes are exempt; coverage is null, never invented", () => {
    const report = evaluateDiffCoverage(
      [
        file({ file: "src/old.ts", changedLines: [], deletedLineCount: 12, coveredLines: undefined }),
        file({ file: "src/banner.ts", changedLines: [1, 2], executableLines: [3, 4], coveredLines: [3, 4] }),
      ],
      {},
    );
    expect(report.verdict).toBe("pass");
    expect(report.diffCoverage).toBeNull();
    expect(report.exempt).toEqual(["src/banner.ts", "src/old.ts"]);
    expect(report.exemptChangedLines).toBe(2);
    expect(renderDiffCoverageMarkdown(report, meta)).toContain("not invented as 100%");
  });

  it("non-executable changed lines leave the denominator in a mixed file", () => {
    const report = evaluateDiffCoverage(
      [file({ changedLines: [1, 2, 3], executableLines: [2, 3, 9], coveredLines: [2, 3] })],
      { minDiffCoverage: 1, minFileCoverage: 1 },
    );
    expect(report.verdict).toBe("pass");
    expect(report.executableChangedLines).toBe(2);
    expect(report.findings[0]?.exemptChangedLines).toEqual([1]);
  });

  it("exclusions suppress until expiry, then the file counts again by name", () => {
    const policy = {
      minDiffCoverage: 0.8,
      minFileCoverage: 0.5,
      exclusions: [{ file: "src/gen.ts", reason: "generated client", expiresAt: "2027-01-31T00:00:00.000Z" }],
    };
    const files = [file(), file({ file: "src/gen.ts", changedLines: [1, 2, 3], coveredLines: [] })];
    const active = evaluateDiffCoverage(files, policy, { now });
    expect(active.verdict).toBe("pass");
    expect(active.excluded).toEqual(["src/gen.ts"]);
    expect(active.executableChangedLines).toBe(5);

    const expired = evaluateDiffCoverage(files, policy, { now: "2027-01-31T00:00:00.000Z" });
    expect(expired.verdict).toBe("fail");
    expect(expired.expiredExclusions).toEqual(["src/gen.ts"]);
    expect(expired.reasons.join(" ")).toContain("exclusion for src/gen.ts expired");
  });

  it("exclusions require a clock and a reason", () => {
    const files = [file()];
    expect(() =>
      evaluateDiffCoverage(files, { exclusions: [{ file: "src/a.ts", reason: "gen", expiresAt: "2027-01-01T00:00:00Z" }] }),
    ).toThrow(/requires options\.now/);
    expect(() =>
      evaluateDiffCoverage(files, { exclusions: [{ file: "src/a.ts", reason: " ", expiresAt: "2027-01-01T00:00:00Z" }] }, { now }),
    ).toThrow(/non-empty reason/);
  });
});

describe("evaluateDiffCoverage stale coverage vs impact", () => {
  it("affected tests that did not execute fail by name; all executed is current", () => {
    const stale = evaluateDiffCoverage([file()], { minDiffCoverage: 0.8, minFileCoverage: 0.8 }, {
      impact: { affectedTests: ["a-flow", "b-flow"], executedTests: ["a-flow"] },
    });
    expect(stale.verdict).toBe("fail");
    expect(stale.staleCoverage).toMatchObject({ status: "stale", missingTests: ["b-flow"] });
    expect(stale.reasons.join(" ")).toContain("coverage may be stale");

    const current = evaluateDiffCoverage([file()], { minDiffCoverage: 0.8, minFileCoverage: 0.8 }, {
      impact: { affectedTests: ["a-flow"], executedTests: ["a-flow", "extra-flow"] },
    });
    expect(current.verdict).toBe("pass");
    expect(current.staleCoverage.status).toBe("current");
  });

  it("failOnStaleCoverage false downgrades staleness to a warning", () => {
    const report = evaluateDiffCoverage([file()], { minDiffCoverage: 0.8, minFileCoverage: 0.8, failOnStaleCoverage: false }, {
      impact: { affectedTests: ["a-flow", "b-flow"], executedTests: [] },
    });
    expect(report.verdict).toBe("pass");
    expect(report.warnings.join(" ")).toContain("coverage may be stale");
  });
});

describe("diff coverage input validation", () => {
  it("rejects malformed records fail-closed", () => {
    expect(() => parseChangedFileCoverage([{ file: "src/a.ts", changedLines: [0] }])).toThrow(/positive integer/);
    expect(() => parseChangedFileCoverage([{ file: "src/a.ts", changedLines: [1, 1] }])).toThrow(/duplicate line/);
    expect(() =>
      parseChangedFileCoverage([
        { file: "src/a.ts", changedLines: [1] },
        { file: "./src/a.ts", changedLines: [2] },
      ]),
    ).toThrow(/duplicate file/);
    expect(() => parseChangedFileCoverage([{ file: "src/a.ts", changedLines: [] }])).toThrow(/neither changed nor deleted/);
    expect(() => parseChangedFileCoverage([{ file: "/etc/passwd", changedLines: [1] }])).toThrow(/repo-relative/);
    expect(() => parseChangedFileCoverage([{ file: "src/a.ts", changedLines: [1], branchCoverage: 0.5 }])).toThrow(/unknown key/);
    expect(() =>
      parseChangedFileCoverage([{ file: "src/a.ts", changedLines: [1], executableLines: [1], coveredLines: [2] }]),
    ).toThrow(/outside the executable set/);
    expect(() => parseDiffCoveragePolicy({ minDiffCoverage: 1.2 })).toThrow(/between 0 and 1/);
    expect(() => parseDiffCoveragePolicy({ threshold: 0.8 })).toThrow(/unknown diff coverage policy key/);
  });

  it("parseChangedLines expands ranges and rejects malformed specs", () => {
    expect(parseChangedLines("3,7-9,12")).toEqual([3, 7, 8, 9, 12]);
    expect(parseChangedLines(" 5 ")).toEqual([5]);
    expect(() => parseChangedLines("9-7")).toThrow(/reversed/);
    expect(() => parseChangedLines("0")).toThrow(/lines start at 1/);
    expect(() => parseChangedLines("3,3")).toThrow(/duplicate/);
    expect(() => parseChangedLines("")).toThrow(/non-empty/);
    expect(() => parseChangedLines("3,,4")).toThrow(/invalid/);
  });
});

describe("diff coverage reports and CLI", () => {
  const exampleFiles: ChangedFileCoverage[] = [
    { file: "src/checkout.ts", changedLines: [10, 11, 12, 13, 14], coveredLines: [10, 11, 12, 40, 41] },
    { file: "src/money.ts", changedLines: [20, 21, 22, 23], coveredLines: [20, 21, 22, 23] },
    { file: "src/legacy.ts", changedLines: [5, 6] },
    { file: "src/banner.ts", changedLines: [1, 2], executableLines: [3, 4], coveredLines: [3, 4] },
    { file: "src/old.ts", changedLines: [], deletedLineCount: 12 },
  ];

  it("worked example: 7 of 11 covered, unknown and stale named, JUnit counts reconcile", () => {
    const report = evaluateDiffCoverage(exampleFiles, { minDiffCoverage: 0.8, minFileCoverage: 0.5 }, {
      impact: { affectedTests: ["checkout-flow", "money-flow", "refund-flow"], executedTests: ["checkout-flow", "money-flow"] },
    });
    expect(report.diffCoverage).toBeCloseTo(7 / 11);
    expect(report.reasons).toHaveLength(3);
    const xml = renderDiffCoverageJunitXml(report, meta);
    // 5 files + 1 global; failures = global + legacy unknown; skipped = 2 exempt.
    expect(xml).toContain('tests="6" failures="2" errors="0" skipped="2"');
    expect(xml).toContain('name="unknownLines" value="5,6"');
    expect(xml).toContain('name="uncoveredLines" value="13,14"');
    const json = JSON.parse(renderDiffCoverageJson(report, meta)) as { diffCoverage: { verdict: string } };
    expect(json.diffCoverage.verdict).toBe("fail");
  });

  it("CLI coverage writes reports, exits 1 on breach, and rejects partial flags", async () => {
    const out = await mkdtemp(join(tmpdir(), "diff-coverage-"));
    const result = await runDiffCoverageCli([
      "--coverage-files", "examples/coverage-files.json",
      "--coverage-policy", "examples/coverage-policy.json",
      "--coverage-impact", "examples/coverage-impact.json",
      "--out", out,
      "--junit", join(out, "junit.xml"),
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.diffCoverage.diffCoverage).toBeCloseTo(7 / 11);
    expect(await readFile(result.reportMarkdownPath, "utf8")).toContain("63.64%");
    expect(await readFile(join(out, "junit.xml"), "utf8")).toContain('tests="6"');
    await expect(runDiffCoverageCli(["--coverage-files", "examples/coverage-files.json"])).rejects.toThrow(
      /must be supplied together/,
    );
    await expect(runDiffCoverageCli([])).rejects.toThrow(/coverage requires/);
  });
});
