import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  accessibilityGateExitCode,
  evaluateAccessibilityGate,
  parseAxeAudit,
  parseRouteAudits,
  renderAccessibilityMarkdown,
  type RouteAudit,
} from "../src/accessibility.js";
import { runAccessibilityCli } from "../src/cli.js";

const NOW = "2026-12-30T00:00:00.000Z";

function audit(overrides: Partial<RouteAudit> = {}): RouteAudit {
  return {
    route: "/checkout",
    violations: [
      {
        ruleId: "color-contrast",
        level: "AA",
        impact: "serious",
        nodes: [".price", ".total"],
        wcagCriteria: ["1.4.3"],
      },
    ],
    ...overrides,
  };
}

describe("accessibility gate budgets and scope", () => {
  it("counts node instances, not rules, against the default serious cap of 0", () => {
    const report = evaluateAccessibilityGate([audit()], {}, { now: NOW });
    expect(report.verdict).toBe("fail");
    expect(report.countedInstances).toBe(2);
    expect(report.countedByImpact.serious).toBe(2);
    expect(report.reasons.join(" ")).toContain("serious accessibility instances 2 exceed budget 0");
    expect(report.reasons.join(" ")).toContain("/checkout color-contrast x2");
    expect(accessibilityGateExitCode(report)).toBe(1);
  });

  it("exactly at a cap passes and one over fails, with no epsilon", () => {
    const atCap = evaluateAccessibilityGate([audit()], { maxInstancesByImpact: { serious: 2 } }, { now: NOW });
    expect(atCap.verdict).toBe("pass");
    const over = evaluateAccessibilityGate([audit()], { maxInstancesByImpact: { serious: 1 } }, { now: NOW });
    expect(over.verdict).toBe("fail");
  });

  it("moderate and minor are unlimited by default but can be capped", () => {
    const minor: RouteAudit = {
      route: "/",
      violations: [{ ruleId: "landmark-one-main", level: "best-practice", impact: "moderate", nodes: ["body"] }],
    };
    // best-practice is out of scope at AA, so use an in-scope moderate rule too
    const inScope: RouteAudit = {
      route: "/about",
      violations: [{ ruleId: "heading-order", level: "A", impact: "moderate", nodes: ["h3", "h5"] }],
    };
    expect(evaluateAccessibilityGate([minor, inScope], {}, { now: NOW }).verdict).toBe("pass");
    const capped = evaluateAccessibilityGate([inScope], { maxInstancesByImpact: { moderate: 1 } }, { now: NOW });
    expect(capped.verdict).toBe("fail");
    expect(capped.reasons.join(" ")).toContain("moderate accessibility instances 2 exceed budget 1");
  });

  it("violations above the target level are named out of scope, and AAA brings them in", () => {
    const aaa: RouteAudit = {
      route: "/",
      violations: [{ ruleId: "color-contrast-enhanced", level: "AAA", impact: "serious", nodes: [".fine-print"] }],
    };
    const aa = evaluateAccessibilityGate([aaa], {}, { now: NOW });
    expect(aa.verdict).toBe("pass");
    expect(aa.outOfScope).toEqual(["/ color-contrast-enhanced (AAA)"]);
    expect(aa.countedInstances).toBe(0);
    const aaaReport = evaluateAccessibilityGate([aaa], { targetLevel: "AAA" }, { now: NOW });
    expect(aaaReport.verdict).toBe("fail");
    expect(aaaReport.countedInstances).toBe(1);
  });

  it("zero audited routes fails by name instead of passing vacuously", () => {
    const report = evaluateAccessibilityGate([], {}, { now: NOW });
    expect(report.verdict).toBe("fail");
    expect(report.reasons.join(" ")).toContain("no routes were audited");
  });
});

describe("accessibility allowlist", () => {
  const policy = {
    allowlist: [
      {
        ruleId: "color-contrast",
        route: "/checkout",
        reason: "brand palette redesign tracked in issue 42",
        expiresAt: "2027-01-31T00:00:00.000Z",
      },
    ],
  };

  it("a live entry suppresses and is named with its reason", () => {
    const report = evaluateAccessibilityGate([audit()], policy, { now: NOW });
    expect(report.verdict).toBe("pass");
    expect(report.allowlisted).toEqual(["/checkout color-contrast"]);
    expect(report.findings[0].message).toContain("brand palette redesign");
    expect(report.countedInstances).toBe(0);
  });

  it("an entry at its expiry instant no longer suppresses and is named expired", () => {
    const report = evaluateAccessibilityGate([audit()], policy, { now: "2027-01-31T00:00:00.000Z" });
    expect(report.verdict).toBe("fail");
    expect(report.expiredAllowlist).toEqual(["/checkout color-contrast"]);
    expect(report.countedInstances).toBe(2);
    expect(report.reasons.join(" ")).toContain("allowlist entry expired");
  });

  it("a route-scoped entry does not suppress the same rule on another route", () => {
    const other = audit({ route: "/cart" });
    const report = evaluateAccessibilityGate([other], policy, { now: NOW });
    expect(report.verdict).toBe("fail");
    expect(report.allowlisted).toEqual([]);
  });

  it("judging an allowlist without now is rejected, as are reason-less entries", () => {
    expect(() => evaluateAccessibilityGate([audit()], policy)).toThrow(/without options\.now/);
    expect(() =>
      evaluateAccessibilityGate(
        [audit()],
        { allowlist: [{ ruleId: "color-contrast", reason: " ", expiresAt: "2027-01-31T00:00:00.000Z" }] },
        { now: NOW },
      ),
    ).toThrow(/requires a reason/);
  });
});

describe("accessibility baseline regression and incomplete", () => {
  it("new counted instances fail by fingerprint and fixed ones are named", () => {
    const baseline: RouteAudit[] = [
      {
        route: "/checkout",
        violations: [
          { ruleId: "color-contrast", level: "AA", impact: "serious", nodes: [".price", ".old-banner"] },
        ],
      },
    ];
    const report = evaluateAccessibilityGate(
      [audit()],
      { maxInstancesByImpact: { serious: 5 } },
      { now: NOW, baseline },
    );
    expect(report.newViolations).toEqual(["/checkout|color-contrast|.total"]);
    expect(report.fixedViolations).toEqual(["/checkout|color-contrast|.old-banner"]);
    expect(report.verdict).toBe("fail");
    const relaxed = evaluateAccessibilityGate(
      [audit()],
      { maxInstancesByImpact: { serious: 5 }, failOnNewViolations: false },
      { now: NOW, baseline },
    );
    expect(relaxed.verdict).toBe("pass");
    expect(relaxed.newViolations).toHaveLength(1);
  });

  it("allowlisted instances never count as new vs baseline", () => {
    const report = evaluateAccessibilityGate(
      [audit()],
      {
        allowlist: [
          { ruleId: "color-contrast", reason: "tracked", expiresAt: "2027-01-31T00:00:00.000Z" },
        ],
      },
      { now: NOW, baseline: [{ route: "/checkout", violations: [] }] },
    );
    expect(report.newViolations).toEqual([]);
    expect(report.verdict).toBe("pass");
  });

  it("incomplete results are named, pass by default, and fail when policy says so", () => {
    const withIncomplete: RouteAudit = {
      route: "/",
      violations: [],
      incomplete: [{ ruleId: "color-contrast", level: "AA", impact: "serious", nodes: [".hero", ".cta"] }],
    };
    const report = evaluateAccessibilityGate([withIncomplete], {}, { now: NOW });
    expect(report.verdict).toBe("pass");
    expect(report.incompleteInstances).toBe(2);
    expect(report.incomplete).toEqual(["/ color-contrast x2"]);
    expect(evaluateAccessibilityGate([withIncomplete], { failOnIncomplete: true }, { now: NOW }).verdict).toBe("fail");
    expect(
      evaluateAccessibilityGate([withIncomplete], { maxIncompleteInstances: 2 }, { now: NOW }).verdict,
    ).toBe("pass");
    expect(
      evaluateAccessibilityGate([withIncomplete], { maxIncompleteInstances: 1 }, { now: NOW }).verdict,
    ).toBe("fail");
  });
});

describe("accessibility parsing", () => {
  it("rejects malformed records fail-closed", () => {
    expect(() => parseRouteAudits([{ route: "/", violations: [] }, { route: "/", violations: [] }])).toThrow(
      /duplicate route/,
    );
    expect(() =>
      parseRouteAudits([
        { route: "/", violations: [{ ruleId: "x", level: "AA", impact: "serious", nodes: [] }] },
      ]),
    ).toThrow(/non-empty nodes/);
    expect(() =>
      parseRouteAudits([
        { route: "/", violations: [{ ruleId: "x", level: "AA", impact: "blocker", nodes: ["a"] }] },
      ]),
    ).toThrow(/invalid impact/);
    expect(() => evaluateAccessibilityGate([audit()], { bogus: true } as never, { now: NOW })).toThrow(
      /unknown accessibility policy key/,
    );
  });

  it("converts an axe-core result: level and criteria from tags, target paths joined", () => {
    const converted = parseAxeAudit("/checkout", {
      violations: [
        {
          id: "color-contrast",
          impact: "serious",
          tags: ["cat.color", "wcag2aa", "wcag143"],
          help: "Elements must meet minimum color contrast ratio thresholds",
          nodes: [{ target: [".price"] }, { target: ["#pay-frame", ".total"] }],
        },
        {
          id: "landmark-one-main",
          impact: "moderate",
          tags: ["cat.semantics", "best-practice"],
          nodes: [{ target: ["body"] }],
        },
      ],
      incomplete: [
        { id: "color-contrast", impact: "serious", tags: ["wcag2aa", "wcag143"], nodes: [{ target: [".hero"] }] },
      ],
    });
    expect(converted.violations[0].level).toBe("AA");
    expect(converted.violations[0].wcagCriteria).toEqual(["1.4.3"]);
    expect(converted.violations[0].nodes).toEqual([".price", "#pay-frame >> .total"]);
    expect(converted.violations[1].level).toBe("best-practice");
    expect(converted.incomplete).toHaveLength(1);
    expect(() =>
      parseAxeAudit("/", { violations: [{ id: "x", impact: null, tags: [], nodes: [{ target: ["a"] }] }] }),
    ).toThrow(/no usable impact/);
  });

  it("renders a markdown report naming failures and the honest boundary", () => {
    const report = evaluateAccessibilityGate([audit()], {}, { now: NOW });
    const md = renderAccessibilityMarkdown(report, { suite: "s", generatedAt: NOW });
    expect(md).toContain("Verdict: fail");
    expect(md).toContain("| /checkout | color-contrast | AA | serious | 2 | counted | 1.4.3 |");
    expect(md).toContain("does not run an accessibility audit itself");
  });
});

describe("accessibility CLI", () => {
  it("a11y command writes reports and gates on the policy", async () => {
    const dir = await mkdtemp(join(tmpdir(), "a11y-cli-"));
    const auditsPath = join(dir, "audits.json");
    const policyPath = join(dir, "policy.json");
    await writeFile(auditsPath, JSON.stringify([audit()]));
    await writeFile(policyPath, JSON.stringify({ targetLevel: "AA" }));
    const result = await runAccessibilityCli([
      "--a11y-audits",
      auditsPath,
      "--a11y-policy",
      policyPath,
      "--out",
      join(dir, "out"),
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.accessibility.verdict).toBe("fail");
    const md = await readFile(result.reportMarkdownPath, "utf8");
    expect(md).toContain("color-contrast");
    const json = JSON.parse(await readFile(result.reportJsonPath, "utf8")) as {
      accessibility: { countedInstances: number };
    };
    expect(json.accessibility.countedInstances).toBe(2);
  });

  it("a11y flags are all-or-named-error", async () => {
    await expect(runAccessibilityCli(["--a11y-audits", "x.json"])).rejects.toThrow(/must be supplied together/);
    await expect(runAccessibilityCli([])).rejects.toThrow(/a11y requires/);
  });
});
