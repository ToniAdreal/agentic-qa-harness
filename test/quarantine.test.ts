import { describe, expect, it } from "vitest";
import { analyzeRuns, type TestRunResult } from "../src/flake.js";
import {
  addQuarantine,
  confirmRelease,
  createQuarantineLedger,
  evaluateQuarantineGovernance,
  parseQuarantineLedger,
  quarantineGateExitCode,
  serializeQuarantineLedger,
  type QuarantineLedger,
} from "../src/quarantine.js";
import { renderFlakeReportJson, renderFlakeReportMarkdown } from "../src/report.js";

const T0 = "2026-12-01T00:00:00.000Z";

function ledgerWith(testId = "checkout-flaky", ttlDays = 14): QuarantineLedger {
  return addQuarantine(createQuarantineLedger(), {
    testId,
    reason: "intermittent PSP callback timeout",
    owner: "qa-oncall",
    quarantinedAt: T0,
    ttlDays,
    flakeRateSnapshot: 1 / 3,
  });
}

function runsOf(statuses: TestRunResult["status"][], testId = "checkout-flaky"): TestRunResult[][] {
  return statuses.map((status) => [{ testId, title: testId, status }]);
}

describe("quarantine ledger", () => {
  it("records owner, reason, expiry from ttlDays, and the flake-rate snapshot", () => {
    const ledger = ledgerWith();
    expect(ledger.entries).toHaveLength(1);
    expect(ledger.entries[0]).toMatchObject({
      testId: "checkout-flaky",
      owner: "qa-oncall",
      quarantinedAt: T0,
      expiresAt: "2026-12-15T00:00:00.000Z",
      status: "active",
    });
    expect(ledger.entries[0].flakeRateSnapshot).toBeCloseTo(1 / 3);
  });

  it("round-trips through JSON serialization unchanged", () => {
    const released = confirmRelease(ledgerWith(), "checkout-flaky", {
      releasedBy: "qa-oncall",
      releasedAt: "2026-12-10T00:00:00.000Z",
      note: "callback race fixed",
    });
    expect(parseQuarantineLedger(serializeQuarantineLedger(released))).toEqual(released);
  });

  it("rejects a second active quarantine for the same test, allows re-quarantine after release", () => {
    const ledger = ledgerWith();
    expect(() =>
      addQuarantine(ledger, {
        testId: "checkout-flaky",
        reason: "again",
        owner: "someone-else",
        quarantinedAt: T0,
        ttlDays: 7,
        flakeRateSnapshot: 0.5,
      }),
    ).toThrow(/already has an active quarantine/);
    const released = confirmRelease(ledger, "checkout-flaky", {
      releasedBy: "qa-oncall",
      releasedAt: "2026-12-10T00:00:00.000Z",
    });
    const again = addQuarantine(released, {
      testId: "checkout-flaky",
      reason: "regressed",
      owner: "qa-oncall",
      quarantinedAt: "2026-12-20T00:00:00.000Z",
      ttlDays: 7,
      flakeRateSnapshot: 0.25,
    });
    expect(again.entries).toHaveLength(2);
    expect(again.entries.filter((e) => e.status === "active")).toHaveLength(1);
  });

  it("fails closed on missing owner, inverted dates, and out-of-range flake rate", () => {
    const base = {
      testId: "t",
      reason: "r",
      owner: "o",
      quarantinedAt: T0,
      ttlDays: 7,
      flakeRateSnapshot: 0.2,
    };
    expect(() => addQuarantine(createQuarantineLedger(), { ...base, owner: " " })).toThrow(
      /invalid owner/,
    );
    expect(() =>
      addQuarantine(createQuarantineLedger(), {
        ...base,
        ttlDays: undefined,
        expiresAt: T0,
      }),
    ).toThrow(/expiry must be after/);
    expect(() =>
      addQuarantine(createQuarantineLedger(), { ...base, flakeRateSnapshot: 1.5 }),
    ).toThrow(/flakeRateSnapshot/);
    expect(() =>
      addQuarantine(createQuarantineLedger(), { ...base, ttlDays: undefined }),
    ).toThrow(/needs expiresAt or ttlDays/);
  });

  it("rejects malformed ledger documents instead of guessing", () => {
    expect(() => parseQuarantineLedger("not json")).toThrow(/not valid JSON/);
    expect(() => parseQuarantineLedger('{"version":2,"entries":[]}')).toThrow(/version/);
    const dup = ledgerWith();
    const text = JSON.stringify({ version: 1, entries: [dup.entries[0], dup.entries[0]] });
    expect(() => parseQuarantineLedger(text)).toThrow(/two active entries/);
  });
});

describe("expiry governance", () => {
  it("fails the gate exactly at expiry when there is no grace period, naming the entry", () => {
    const report = evaluateQuarantineGovernance(ledgerWith(), {
      now: "2026-12-15T00:00:00.000Z",
    });
    expect(report.verdict).toBe("fail");
    expect(quarantineGateExitCode(report)).toBe(1);
    expect(report.expired.map((e) => e.testId)).toEqual(["checkout-flaky"]);
    expect(report.reasons[0]).toContain("checkout-flaky");
    expect(report.reasons[0]).toContain("qa-oncall");
  });

  it("only warns inside the grace period and fails once grace runs out", () => {
    const ledger = ledgerWith();
    const inGrace = evaluateQuarantineGovernance(ledger, {
      now: "2026-12-17T00:00:00.000Z",
      graceDays: 3,
    });
    expect(inGrace.verdict).toBe("warn");
    expect(quarantineGateExitCode(inGrace)).toBe(0);
    expect(inGrace.inGrace).toHaveLength(1);
    expect(inGrace.expired).toHaveLength(0);

    const pastGrace = evaluateQuarantineGovernance(ledger, {
      now: "2026-12-18T00:00:00.000Z",
      graceDays: 3,
    });
    expect(pastGrace.verdict).toBe("fail");
    expect(pastGrace.expired).toHaveLength(1);
  });

  it("flags entries expiring soon as a warning before they rot", () => {
    const report = evaluateQuarantineGovernance(ledgerWith(), {
      now: "2026-12-12T00:00:00.000Z",
      expiringSoonDays: 7,
    });
    expect(report.verdict).toBe("warn");
    expect(report.expiringSoon.map((e) => e.testId)).toEqual(["checkout-flaky"]);
    const comfortable = evaluateQuarantineGovernance(ledgerWith(), {
      now: "2026-12-05T00:00:00.000Z",
      expiringSoonDays: 7,
    });
    expect(comfortable.verdict).toBe("pass");
    expect(comfortable.reasons).toEqual([]);
  });
});

describe("fix verification and release", () => {
  it("proposes release after the required trailing consecutive passes", () => {
    const report = evaluateQuarantineGovernance(ledgerWith(), {
      now: "2026-12-05T00:00:00.000Z",
      runs: runsOf(["failed", "passed", "skipped", "passed", "passed"]),
      verificationStreak: 3,
    });
    expect(report.releaseProposals).toEqual([
      { testId: "checkout-flaky", owner: "qa-oncall", streak: 3, requiredStreak: 3 },
    ]);
    // A proposal alone does not change the verdict: a human confirms.
    expect(report.verdict).toBe("pass");
  });

  it("does not propose release when a recent failure breaks the streak", () => {
    const report = evaluateQuarantineGovernance(ledgerWith(), {
      now: "2026-12-10T00:00:00.000Z",
      runs: runsOf(["passed", "passed", "failed", "passed"]),
      verificationStreak: 3,
    });
    expect(report.releaseProposals).toEqual([]);
  });

  it("confirming the release restores the gate and keeps the history entry", () => {
    const expiredLedger = ledgerWith();
    expect(
      evaluateQuarantineGovernance(expiredLedger, { now: "2026-12-20T00:00:00.000Z" }).verdict,
    ).toBe("fail");
    const released = confirmRelease(expiredLedger, "checkout-flaky", {
      releasedBy: "qa-oncall",
      releasedAt: "2026-12-20T01:00:00.000Z",
      note: "verified green x3",
    });
    const report = evaluateQuarantineGovernance(released, {
      now: "2026-12-20T02:00:00.000Z",
    });
    expect(report.verdict).toBe("pass");
    expect(report.active).toHaveLength(0);
    expect(released.entries[0]).toMatchObject({
      status: "released",
      releasedBy: "qa-oncall",
      releaseNote: "verified green x3",
    });
    // The original ledger is not mutated.
    expect(expiredLedger.entries[0].status).toBe("active");
  });

  it("refuses to release a test with no active quarantine", () => {
    expect(() =>
      confirmRelease(createQuarantineLedger(), "nope", {
        releasedBy: "qa-oncall",
        releasedAt: T0,
      }),
    ).toThrow(/no active quarantine/);
  });
});

describe("quarantine budget", () => {
  function threeActive(): QuarantineLedger {
    let ledger = createQuarantineLedger();
    for (const testId of ["a", "b", "c"]) {
      ledger = addQuarantine(ledger, {
        testId,
        reason: "flake",
        owner: "qa-oncall",
        quarantinedAt: T0,
        ttlDays: 30,
        flakeRateSnapshot: 0.4,
      });
    }
    return ledger;
  }

  it("fails the gate when active quarantines exceed the budget in fail mode", () => {
    const report = evaluateQuarantineGovernance(threeActive(), {
      now: "2026-12-05T00:00:00.000Z",
      budgetLimit: 2,
    });
    expect(report.verdict).toBe("fail");
    expect(report.budget).toEqual({ limit: 2, activeCount: 3, exceeded: true });
    expect(report.reasons.join("\n")).toContain("budget exceeded");
  });

  it("only warns in warn mode, and passes at exactly the budget", () => {
    const warned = evaluateQuarantineGovernance(threeActive(), {
      now: "2026-12-05T00:00:00.000Z",
      budgetLimit: 2,
      budgetMode: "warn",
    });
    expect(warned.verdict).toBe("warn");
    const atBudget = evaluateQuarantineGovernance(threeActive(), {
      now: "2026-12-05T00:00:00.000Z",
      budgetLimit: 3,
    });
    expect(atBudget.verdict).toBe("pass");
    expect(atBudget.budget.exceeded).toBe(false);
  });
});

describe("governance in reports", () => {
  it("renders the governance section in markdown and JSON when supplied", () => {
    const analysis = analyzeRuns(runsOf(["passed", "failed", "passed"]));
    const governance = evaluateQuarantineGovernance(ledgerWith(), {
      now: "2026-12-20T00:00:00.000Z",
      budgetLimit: 5,
    });
    const meta = { suite: "checkout e2e", generatedAt: "2026-12-20T00:00:00.000Z" };
    const md = renderFlakeReportMarkdown(analysis, meta, governance);
    expect(md).toContain("## Quarantine governance");
    expect(md).toContain("Verdict: fail");
    expect(md).toContain("quarantine expired: checkout-flaky");
    const parsed = JSON.parse(renderFlakeReportJson(analysis, meta, governance)) as {
      quarantineGovernance: { verdict: string; expired: string[] };
    };
    expect(parsed.quarantineGovernance.verdict).toBe("fail");
    expect(parsed.quarantineGovernance.expired).toEqual(["checkout-flaky"]);
    // Without governance the report shape is unchanged.
    expect(renderFlakeReportMarkdown(analysis, meta)).not.toContain("Quarantine governance");
    expect(JSON.parse(renderFlakeReportJson(analysis, meta))).not.toHaveProperty(
      "quarantineGovernance",
    );
  });
});
