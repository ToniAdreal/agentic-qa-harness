import type { FlakeAnalysis, TestFlakeStats } from "./flake.js";
import type { GovernanceReport } from "./quarantine.js";
import type { FlakeBudgetReport } from "./flakeBudget.js";
import type { PerfBudgetReport } from "./perfBudget.js";

export interface ReportMeta {
  suite: string;
  generatedAt: string;
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function pct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function row(t: TestFlakeStats): string {
  return `| ${escapeCell(t.testId)} | ${escapeCell(t.title)} | ${t.runs} | ${t.passes} | ${t.fails} | ${pct(t.flakeRate)} | ${t.transitions} | ${t.verdict} | ${t.quarantined ? "yes" : "no"} |`;
}

const TABLE_HEADER =
  "| testId | title | runs | passes | fails | flake rate | transitions | verdict | quarantined |\n| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |";

export function renderFlakeReportMarkdown(
  analysis: FlakeAnalysis,
  meta: ReportMeta,
  governance?: GovernanceReport,
  budget?: FlakeBudgetReport,
  perf?: PerfBudgetReport,
): string {
  const s = analysis.summary;
  const sorted = [...analysis.tests].sort(
    (a, b) => b.flakeRate - a.flakeRate || b.transitions - a.transitions || a.testId.localeCompare(b.testId),
  );
  const lines: string[] = [
    `# Flake report — ${meta.suite}`,
    "",
    `Generated: ${meta.generatedAt}`,
    `Runs analyzed: ${analysis.totalRuns} · quarantine threshold: flake rate > ${pct(analysis.threshold)} · min runs for a verdict: ${analysis.minRuns}`,
    "",
    "## Summary",
    "",
    `- Tests: ${s.totalTests} (stable-pass ${s.stablePass}, stable-fail ${s.stableFail}, flaky ${s.flaky}, insufficient-data ${s.insufficientData})`,
    `- Quarantined: ${s.quarantined}`,
    "",
    "## Quarantine list",
    "",
  ];
  if (analysis.quarantined.length === 0) {
    lines.push("No tests quarantined.");
  } else {
    lines.push(TABLE_HEADER, ...analysis.quarantined.map(row));
  }
  lines.push("", "## Stable failures", "");
  if (analysis.stableFailures.length === 0) {
    lines.push("No stable failures. A stable failure failed every run and is treated as real breakage, not a flake.");
  } else {
    lines.push(TABLE_HEADER, ...analysis.stableFailures.map(row));
  }
  lines.push("", "## Per-test results", "", TABLE_HEADER, ...sorted.map(row), "");
  if (governance) {
    lines.push("", "## Quarantine governance", "");
    lines.push(
      `- Verdict: ${governance.verdict} (evaluated ${governance.evaluatedAt})`,
      `- Active quarantines: ${governance.active.length}` +
        (governance.budget.limit !== null
          ? ` (budget ${governance.budget.limit}${governance.budget.exceeded ? ", exceeded" : ""})`
          : ""),
      `- Expiring soon: ${governance.expiringSoon.length} · in grace: ${governance.inGrace.length} · expired: ${governance.expired.length}`,
      `- Release proposals: ${governance.releaseProposals.length}`,
    );
    if (governance.reasons.length === 0) {
      lines.push("", "No governance findings. Every quarantine has an owner and time left.");
    } else {
      lines.push("", ...governance.reasons.map((r) => `- ${escapeCell(r)}`));
    }
    lines.push("");
  }
  if (budget) {
    lines.push("", "## Flake budget", "");
    lines.push(
      `- Verdict: ${budget.verdict} (${budget.eligibleTests} eligible tests of ${budget.totalTests}; insufficient-data excluded from denominators: ${budget.insufficientDataTestIds.join(", ") || "none"})`,
    );
    for (const check of budget.checks) {
      lines.push(`- ${check.name}: ${check.status} — ${escapeCell(check.message)}`);
    }
    lines.push("");
  }
  if (perf) {
    lines.push("", "## Performance budget", "");
    lines.push(
      `- Verdict: ${perf.verdict} (${perf.routesEvaluated} routes; absolute gate ${perf.absoluteEnabled ? "on" : "off"}, regression gate ${perf.regressionEnabled ? "on" : "off"})`,
    );
    for (const check of perf.checks) {
      lines.push(`- ${escapeCell(check.route)} ${check.metric} (${check.kind}): ${check.status} — ${escapeCell(check.message)}`);
    }
    if (perf.improvements.length > 0) lines.push(`- Improvements vs baseline: ${perf.improvements.join(", ")}`);
    lines.push("");
  }
  lines.push(
    "Flake rate = fails / (passes + fails) for tests that both passed and failed, else 0.",
    "Quarantine applies when flake rate is strictly greater than the threshold.",
    "",
  );
  return lines.join("\n");
}

export function renderFlakeReportJson(
  analysis: FlakeAnalysis,
  meta: ReportMeta,
  governance?: GovernanceReport,
  budget?: FlakeBudgetReport,
  perf?: PerfBudgetReport,
): string {
  return `${JSON.stringify(
    {
      suite: meta.suite,
      generatedAt: meta.generatedAt,
      totalRuns: analysis.totalRuns,
      threshold: analysis.threshold,
      minRuns: analysis.minRuns,
      summary: analysis.summary,
      quarantined: analysis.quarantined.map((t) => t.testId),
      stableFailures: analysis.stableFailures.map((t) => t.testId),
      tests: analysis.tests,
      ...(budget ? { flakeBudget: budget } : {}),
      ...(perf ? { perfBudget: perf } : {}),
      ...(governance
        ? {
            quarantineGovernance: {
              verdict: governance.verdict,
              evaluatedAt: governance.evaluatedAt,
              active: governance.active.map((e) => e.testId),
              expiringSoon: governance.expiringSoon.map((e) => e.testId),
              inGrace: governance.inGrace.map((e) => e.testId),
              expired: governance.expired.map((e) => e.testId),
              releaseProposals: governance.releaseProposals,
              budget: governance.budget,
              reasons: governance.reasons,
            },
          }
        : {}),
    },
    null,
    2,
  )}\n`;
}
