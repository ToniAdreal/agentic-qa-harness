import { describe, expect, it } from "vitest";
import {
  evaluateMutationScore,
  mutationScoreGateExitCode,
  parseMutationPolicy,
  parseMutationReport,
  renderMutationScoreJson,
  renderMutationScoreMarkdown,
  type MutantRecord,
  type MutantStatus,
} from "../src/mutationScore.js";

let seq = 0;
function mutant(file: string, status: MutantStatus, overrides: Partial<MutantRecord> = {}): MutantRecord {
  seq += 1;
  return { id: `m${seq}`, file, mutatorName: "ConditionalExpression", status, line: seq, ...overrides };
}
function many(file: string, status: MutantStatus, n: number): MutantRecord[] {
  return Array.from({ length: n }, () => mutant(file, status));
}

describe("mutation score math", () => {
  it("counts Timeout as detected and NoCoverage as undetected", () => {
    const report = evaluateMutationScore(
      [...many("src/a.ts", "Killed", 6), mutant("src/a.ts", "Timeout"), mutant("src/a.ts", "Survived"), ...many("src/a.ts", "NoCoverage", 2)],
      { minMutationScore: 0.7, minFileScore: 0.5 },
    );
    expect(report.detected).toBe(7);
    expect(report.findings[0].detected).toBe(7);
    expect(report.findings[0].mutationScore).toBeCloseTo(0.7);
    expect(report.undetected).toBe(3);
    expect(report.mutationScore).toBeCloseTo(0.7);
    // Covered score drops NoCoverage: 7 / (7 + 1).
    expect(report.coveredScore).toBeCloseTo(0.875);
    expect(report.verdict).toBe("pass");
    expect(mutationScoreGateExitCode(report)).toBe(0);
  });

  it("exactly at the global and per-file floors passes", () => {
    const report = evaluateMutationScore(
      [...many("src/a.ts", "Killed", 4), mutant("src/a.ts", "Survived"), mutant("src/b.ts", "Killed"), mutant("src/b.ts", "Survived")],
      { minMutationScore: 5 / 7, minFileScore: 0.5 },
    );
    expect(report.mutationScore).toBeCloseTo(5 / 7);
    expect(report.findings.find((f) => f.file === "src/b.ts")?.mutationScore).toBe(0.5);
    expect(report.verdict).toBe("pass");
  });

  it("one strong file cannot carry a file below its floor", () => {
    const report = evaluateMutationScore(
      [...many("src/a.ts", "Killed", 19), mutant("src/a.ts", "Survived"), mutant("src/b.ts", "Killed"), ...many("src/b.ts", "Survived", 3)],
      { minMutationScore: 0.8, minFileScore: 0.5 },
    );
    expect(report.globalBreach).toBe(false);
    expect(report.belowFloor).toEqual(["src/b.ts"]);
    expect(report.verdict).toBe("fail");
    expect(report.worstOffenders[0]).toBe("src/b.ts");
    expect(report.reasons.join(" ")).toContain("src/b.ts mutation score 25.00% below min 50.00%");
  });

  it("fileOverrides replace the per-file floor", () => {
    const records = [...many("src/a.ts", "Killed", 3), mutant("src/a.ts", "Survived")];
    expect(evaluateMutationScore(records, { minFileScore: 0.9 }).verdict).toBe("fail");
    expect(
      evaluateMutationScore(records, { minMutationScore: 0.7, minFileScore: 0.9, fileOverrides: { "src/a.ts": 0.75 } }).verdict,
    ).toBe("pass");
  });

  it("minCoveredScore gates assertion strength separately from reachability", () => {
    const records = [...many("src/a.ts", "Killed", 8), ...many("src/a.ts", "Survived", 2), ...many("src/a.ts", "NoCoverage", 10)];
    const report = evaluateMutationScore(records, { minMutationScore: 0.4, minFileScore: 0.4, minCoveredScore: 0.9 });
    expect(report.mutationScore).toBeCloseTo(0.4);
    expect(report.coveredScore).toBeCloseTo(0.8);
    expect(report.coveredBreach).toBe(true);
    expect(report.verdict).toBe("fail");
  });

  it("names survived mutants in file/line order", () => {
    const report = evaluateMutationScore(
      [
        mutant("src/b.ts", "Survived", { id: "b1", line: 9, mutatorName: "ArithmeticOperator", replacement: "-" }),
        mutant("src/a.ts", "Survived", { id: "a1", line: 3 }),
        ...many("src/a.ts", "Killed", 8),
        ...many("src/b.ts", "Killed", 8),
      ],
      { minMutationScore: 0.5, minFileScore: 0.5 },
    );
    expect(report.survivedMutants.map((m) => `${m.file}:${m.line}`)).toEqual(["src/a.ts:3", "src/b.ts:9"]);
    expect(report.survivedMutants[1].replacement).toBe("-");
  });
});

describe("invalid, ignored, and vacuous runs", () => {
  it("invalid mutants leave the denominator but fail by default", () => {
    const records = [...many("src/a.ts", "Killed", 9), mutant("src/a.ts", "Survived"), mutant("src/a.ts", "CompileError"), mutant("src/a.ts", "RuntimeError")];
    const report = evaluateMutationScore(records, {});
    expect(report.mutationScore).toBeCloseTo(0.9);
    expect(report.invalid).toBe(2);
    expect(report.verdict).toBe("fail");
    expect(evaluateMutationScore(records, { failOnInvalid: false }).verdict).toBe("pass");
  });

  it("ignored mutants are excluded and only warned about", () => {
    const report = evaluateMutationScore([...many("src/a.ts", "Killed", 4), mutant("src/a.ts", "Ignored")], {
      minMutationScore: 1,
      minFileScore: 1,
    });
    expect(report.mutationScore).toBe(1);
    expect(report.verdict).toBe("pass");
    expect(report.warnings.join(" ")).toContain("1 ignored mutant(s)");
  });

  it("zero mutants fails instead of passing vacuously", () => {
    const report = evaluateMutationScore([], {});
    expect(report.mutationScore).toBeNull();
    expect(report.verdict).toBe("fail");
    expect(report.reasons.join(" ")).toContain("zero mutants");
  });

  it("zero valid mutants reports a null score, never 100%", () => {
    const report = evaluateMutationScore([mutant("src/a.ts", "Ignored"), mutant("src/a.ts", "CompileError")], {
      failOnInvalid: false,
    });
    expect(report.mutationScore).toBeNull();
    expect(report.noValidMutants).toEqual(["src/a.ts"]);
    expect(report.verdict).toBe("fail");
  });
});

describe("equivalent-mutant allowlist", () => {
  const records = () => [
    ...many("src/a.ts", "Killed", 8),
    mutant("src/a.ts", "Survived", { id: "eq1", line: 42, mutatorName: "StringLiteral" }),
    mutant("src/a.ts", "Survived", { id: "real1", line: 7 }),
  ];
  const policy = {
    minMutationScore: 0.85,
    minFileScore: 0.5,
    equivalentMutants: [
      { file: "src/a.ts", mutatorName: "StringLiteral", line: 42, reason: "log message only", expiresAt: "2027-06-01T00:00:00Z" },
    ],
  };

  it("an unexpired entry excludes the survived mutant and names it", () => {
    const report = evaluateMutationScore(records(), policy, { now: "2027-01-01T00:00:00Z" });
    expect(report.mutationScore).toBeCloseTo(8 / 9);
    expect(report.equivalentExcluded).toBe(1);
    expect(report.equivalentMutants[0]).toMatchObject({ id: "eq1", reason: "log message only" });
    expect(report.survivedMutants.map((m) => m.id)).toEqual(["real1"]);
    expect(report.verdict).toBe("pass");
  });

  it("at expiry the entry stops applying and the mutant counts again", () => {
    const report = evaluateMutationScore(records(), policy, { now: "2027-06-01T00:00:00Z" });
    expect(report.equivalentExcluded).toBe(0);
    expect(report.expiredAllowlist).toEqual(["src/a.ts StringLiteral:42"]);
    expect(report.mutationScore).toBeCloseTo(0.8);
    expect(report.verdict).toBe("fail");
  });

  it("allowlist entries require a clock, fail-closed", () => {
    expect(() => evaluateMutationScore(records(), policy)).toThrow(/options\.now/);
  });

  it("a stale entry matching no survived mutant is named", () => {
    const report = evaluateMutationScore(records(), {
      ...policy,
      minMutationScore: 0.5,
      equivalentMutants: [
        { file: "src/a.ts", mutatorName: "Regex", reason: "gone", expiresAt: "2027-06-01T00:00:00Z" },
      ],
    }, { now: "2027-01-01T00:00:00Z" });
    expect(report.staleAllowlist).toEqual(["src/a.ts Regex"]);
    expect(report.equivalentExcluded).toBe(0);
  });

  it("duplicate allowlist entries are rejected", () => {
    const entry = policy.equivalentMutants[0];
    expect(() =>
      evaluateMutationScore(records(), { equivalentMutants: [entry, entry] }, { now: "2027-01-01T00:00:00Z" }),
    ).toThrow(/duplicate equivalent-mutant/);
  });
});

describe("baseline regression", () => {
  const records = () => [...many("src/a.ts", "Killed", 8), ...many("src/a.ts", "Survived", 2)];

  it("a drop beyond tolerance fails globally and per file", () => {
    const report = evaluateMutationScore(records(), { minMutationScore: 0.5, minFileScore: 0.5 }, {
      baseline: { mutationScore: 0.9, fileScores: { "src/a.ts": 0.9, "src/gone.ts": 0.7 } },
    });
    expect(report.verdict).toBe("fail");
    expect(report.regressed).toEqual(["src/a.ts"]);
    expect(report.missingBaselineFiles).toEqual(["src/gone.ts"]);
    expect(report.reasons.join(" ")).toContain("regressed 90.00% -> 80.00%");
  });

  it("a drop exactly at tolerance passes", () => {
    const report = evaluateMutationScore(records(), { minMutationScore: 0.5, minFileScore: 0.5, maxScoreRegression: 0.1 }, {
      baseline: { mutationScore: 0.9, fileScores: { "src/a.ts": 0.9 } },
    });
    expect(report.verdict).toBe("pass");
  });
});

describe("parsing", () => {
  it("parses the Stryker JSON shape and recomputes from records", () => {
    const records = parseMutationReport({
      schemaVersion: "1.7",
      files: {
        "src/checkout.ts": {
          language: "typescript",
          source: "...",
          mutants: [
            { id: "1", mutatorName: "ConditionalExpression", status: "Killed", location: { start: { line: 10, column: 5 }, end: { line: 10, column: 20 } }, replacement: "true", killedBy: ["t1"] },
            { id: "2", mutatorName: "ArithmeticOperator", status: "Survived", location: { start: { line: 12, column: 3 } }, replacement: "-" },
          ],
        },
      },
    });
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ id: "1", file: "src/checkout.ts", line: 10, column: 5 });
    const report = evaluateMutationScore(records, { minMutationScore: 0.5, minFileScore: 0.5 });
    expect(report.mutationScore).toBe(0.5);
  });

  it("rejects unknown statuses, duplicate ids, and missing locations", () => {
    const base = { id: "1", mutatorName: "X", status: "Killed", location: { start: { line: 1 } } };
    expect(() => parseMutationReport({ files: { "src/a.ts": { mutants: [{ ...base, status: "Pending" }] } } })).toThrow(/unknown mutant status/);
    expect(() => parseMutationReport({ files: { "src/a.ts": { mutants: [base, base] } } })).toThrow(/duplicate mutant id/);
    expect(() => parseMutationReport({ files: { "src/a.ts": { mutants: [{ id: "1", mutatorName: "X", status: "Killed" }] } } })).toThrow(/location\.start\.line/);
    expect(() => parseMutationReport({})).toThrow(/files object/);
  });

  it("policy parsing rejects unknown keys and out-of-range ratios", () => {
    expect(() => parseMutationPolicy({ minScore: 0.8 })).toThrow(/unknown key/);
    expect(() => parseMutationPolicy({ minMutationScore: 1.2 })).toThrow(/between 0 and 1/);
    expect(parseMutationPolicy({ minMutationScore: 0.75 })).toEqual({ minMutationScore: 0.75 });
  });

  it("duplicate mutant ids in direct records are rejected", () => {
    const record = mutant("src/a.ts", "Killed", { id: "dup" });
    expect(() => evaluateMutationScore([record, record], {})).toThrow(/duplicate mutant id/);
  });
});

describe("rendering", () => {
  it("markdown and JSON carry the verdict, counts, and survived list", () => {
    const report = evaluateMutationScore(
      [...many("src/a.ts", "Killed", 3), mutant("src/a.ts", "Survived", { id: "s1", line: 5 })],
      { minMutationScore: 0.9, minFileScore: 0.5 },
    );
    const meta = { suite: "checkout", generatedAt: "2027-01-01T00:00:00Z" };
    const markdown = renderMutationScoreMarkdown(report, meta);
    expect(markdown).toContain("# Mutation score report — checkout");
    expect(markdown).toContain("Verdict: **fail**");
    expect(markdown).toContain("src/a.ts:5 ConditionalExpression (id s1)");
    const json = JSON.parse(renderMutationScoreJson(report, meta)) as Record<string, unknown>;
    expect(json.verdict).toBe("fail");
    expect(json.mutationScore).toBe(0.75);
    expect(json.suite).toBe("checkout");
    expect(mutationScoreGateExitCode(report)).toBe(1);
  });
});
