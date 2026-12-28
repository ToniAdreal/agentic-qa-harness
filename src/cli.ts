import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { analyzeRuns, gateExitCode } from "./flake.js";
import { generateCases, type PageSnapshot } from "./generate.js";
import { parsePlaywrightJsonReport } from "./playwrightJson.js";
import { renderFlakeReportJson, renderFlakeReportMarkdown } from "./report.js";
import { aggregateShardReports, historicalDurations, planShards, type ShardTestInput } from "./shard.js";
import { renderFlakeJunitXml, renderMergedShardJunitXml } from "./junit.js";
import { buildImpactIndex, selectAffectedTests, type SourceFile } from "./impact.js";
import {
  evaluateFlakeBudget,
  flakeBudgetGateExitCode,
  parseFlakeBudgetPolicy,
  type FlakeBudgetPolicy,
  type FlakeBudgetReport,
} from "./flakeBudget.js";

function flagValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

/** --junit <path>: present-but-valueless is a named error, never a silent skip. */
function junitPath(argv: string[]): string | undefined {
  if (!argv.includes("--junit")) return undefined;
  const value = flagValue(argv, "--junit");
  if (!value || value.startsWith("--")) throw new Error("--junit requires a <path> argument");
  return value;
}

/**
 * --flake-budget <policy.json | '{"maxSuiteFlakeRate":0.1}'>: present-but-
 * valueless or malformed is a named error, never a silent skip. The value
 * is a path to a JSON policy file, or inline JSON starting with "{".
 */
async function flakeBudgetPolicy(argv: string[]): Promise<FlakeBudgetPolicy | undefined> {
  if (!argv.includes("--flake-budget")) return undefined;
  const value = flagValue(argv, "--flake-budget");
  if (!value || value.startsWith("--")) {
    throw new Error("--flake-budget requires a <policy.json path or inline JSON> argument");
  }
  let raw: string;
  if (value.trimStart().startsWith("{")) {
    raw = value;
  } else {
    try {
      raw = await readFile(value, "utf8");
    } catch {
      throw new Error(`--flake-budget policy file not readable: ${value}`);
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`--flake-budget policy is not valid JSON: ${value}`);
  }
  return parseFlakeBudgetPolicy(parsed);
}

async function writeTextOut(outPath: string, content: string): Promise<void> {
  const outDir = outPath.includes("/") ? outPath.slice(0, outPath.lastIndexOf("/")) : ".";
  await mkdir(outDir, { recursive: true });
  await writeFile(outPath, content);
}

export interface FlakeCliResult {
  exitCode: number;
  reportMarkdownPath: string;
  reportJsonPath: string;
  quarantined: string[];
  stableFailures: string[];
  junitPath?: string;
  flakeBudget?: FlakeBudgetReport;
}

export async function runFlakeCli(argv: string[]): Promise<FlakeCliResult> {
  const runsDir = flagValue(argv, "--runs-dir");
  const outDir = flagValue(argv, "--out") ?? "reports";
  const thresholdRaw = flagValue(argv, "--threshold");
  const threshold = thresholdRaw === undefined ? 0.1 : Number(thresholdRaw);
  if (!runsDir) throw new Error("flake requires --runs-dir <dir of Playwright JSON reports>");
  const files = (await readdir(runsDir)).filter((f) => f.endsWith(".json")).sort();
  if (files.length === 0) throw new Error(`no .json run reports in ${runsDir}`);
  const runs = [];
  for (const file of files) {
    const parsed: unknown = JSON.parse(await readFile(join(runsDir, file), "utf8"));
    runs.push(parsePlaywrightJsonReport(parsed));
  }
  const analysis = analyzeRuns(runs, { threshold });
  const policy = await flakeBudgetPolicy(argv);
  const budget = policy ? evaluateFlakeBudget(analysis, policy) : undefined;
  const meta = { suite: flagValue(argv, "--suite") ?? "agentic-qa-harness", generatedAt: new Date().toISOString() };
  await mkdir(outDir, { recursive: true });
  const reportMarkdownPath = join(outDir, "flake-report.md");
  const reportJsonPath = join(outDir, "flake-report.json");
  await writeFile(reportMarkdownPath, renderFlakeReportMarkdown(analysis, meta, undefined, budget));
  await writeFile(reportJsonPath, renderFlakeReportJson(analysis, meta, undefined, budget));
  const junit = junitPath(argv);
  if (junit) {
    const durationsMs: Record<string, number> = {};
    for (const run of runs) {
      for (const result of run) {
        if (typeof result.durationMs === "number" && Number.isFinite(result.durationMs) && result.durationMs >= 0) {
          durationsMs[result.testId] = (durationsMs[result.testId] ?? 0) + result.durationMs;
        }
      }
    }
    await writeTextOut(junit, renderFlakeJunitXml(analysis, meta, undefined, { durationsMs }));
  }
  return {
    exitCode:
      argv.includes("--no-gate")
        ? 0
        : gateExitCode(analysis) === 1 || (budget ? flakeBudgetGateExitCode(budget) : 0) === 1
          ? 1
          : 0,
    reportMarkdownPath,
    reportJsonPath,
    quarantined: analysis.quarantined.map((t) => t.testId),
    stableFailures: analysis.stableFailures.map((t) => t.testId),
    ...(junit ? { junitPath: junit } : {}),
    ...(budget ? { flakeBudget: budget } : {}),
  };
}

export async function runGenerateCli(argv: string[]): Promise<{ exitCode: number; accepted: number; rejected: number }> {
  const snapshotPath = flagValue(argv, "--snapshot");
  const outPath = flagValue(argv, "--out") ?? "reports/candidates.json";
  if (!snapshotPath) throw new Error("generate requires --snapshot <page-snapshot.json>");
  const snapshot = JSON.parse(await readFile(snapshotPath, "utf8")) as PageSnapshot;
  const result = await generateCases(snapshot, { mode: "template" });
  const outDir = outPath.includes("/") ? outPath.slice(0, outPath.lastIndexOf("/")) : ".";
  await mkdir(outDir, { recursive: true });
  await writeFile(outPath, `${JSON.stringify(result, null, 2)}\n`);
  return { exitCode: 0, accepted: result.accepted.length, rejected: result.rejected.length };
}


async function readPlaywrightDir(dir: string) {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".json")).sort();
  if (files.length === 0) throw new Error(`no .json reports in ${dir}`);
  const runs = [];
  for (const file of files) {
    runs.push(parsePlaywrightJsonReport(JSON.parse(await readFile(join(dir, file), "utf8")) as unknown));
  }
  return runs;
}

async function writeJsonOut(outPath: string, value: unknown): Promise<void> {
  const outDir = outPath.includes("/") ? outPath.slice(0, outPath.lastIndexOf("/")) : ".";
  await mkdir(outDir, { recursive: true });
  await writeFile(outPath, `${JSON.stringify(value, null, 2)}\n`);
}

/** shard --shards <n> (--tests <tests.json> | --history-dir <dir>) [--out plan.json] */
export async function runShardCli(argv: string[]): Promise<{ exitCode: number; outPath: string; imbalanceMs: number }> {
  const shardsRaw = flagValue(argv, "--shards");
  const shardCount = shardsRaw === undefined ? NaN : Number(shardsRaw);
  if (!Number.isInteger(shardCount) || shardCount < 1) {
    throw new Error("shard requires --shards <positive integer>");
  }
  const testsPath = flagValue(argv, "--tests");
  const historyDir = flagValue(argv, "--history-dir");
  let tests: ShardTestInput[];
  if (testsPath) {
    tests = JSON.parse(await readFile(testsPath, "utf8")) as ShardTestInput[];
  } else if (historyDir) {
    tests = historicalDurations(await readPlaywrightDir(historyDir));
  } else {
    throw new Error("shard requires --tests <tests.json> or --history-dir <dir of Playwright JSON reports>");
  }
  const plan = planShards(tests, shardCount);
  const outPath = flagValue(argv, "--out") ?? "reports/shard-plan.json";
  await writeJsonOut(outPath, plan);
  return { exitCode: 0, outPath, imbalanceMs: plan.imbalanceMs };
}

/** merge --shards-dir <dir of per-shard Playwright JSON> [--out merged.json] [--junit junit.xml] [--suite name] [--flake-budget policy] [--threshold 0.1] [--no-gate] */
export async function runMergeCli(
  argv: string[],
): Promise<{
  exitCode: number;
  outPath: string;
  verdict: string;
  conflicts: string[];
  junitPath?: string;
  flakeBudget?: FlakeBudgetReport;
}> {
  const shardsDir = flagValue(argv, "--shards-dir") ?? flagValue(argv, "--merge");
  if (!shardsDir) throw new Error("merge requires --shards-dir <dir of per-shard Playwright JSON reports>");
  const shardReports = await readPlaywrightDir(shardsDir);
  const merged = aggregateShardReports(shardReports);
  // Budget is judged on the merged picture: each shard report is one
  // observation round, minRuns 1 because a correctly sharded test is
  // observed exactly once; cross-shard duplicates are the flakes.
  const policy = await flakeBudgetPolicy(argv);
  const thresholdRaw = flagValue(argv, "--threshold");
  const budget = policy
    ? evaluateFlakeBudget(
        analyzeRuns(shardReports, { threshold: thresholdRaw === undefined ? 0.1 : Number(thresholdRaw), minRuns: 1 }),
        policy,
      )
    : undefined;
  const outPath = flagValue(argv, "--out") ?? "reports/merged-shards.json";
  await writeJsonOut(outPath, budget ? { ...merged, flakeBudget: budget } : merged);
  const junit = junitPath(argv);
  if (junit) {
    const meta = { suite: flagValue(argv, "--suite") ?? "agentic-qa-harness", generatedAt: new Date().toISOString() };
    await writeTextOut(junit, renderMergedShardJunitXml(merged, meta));
  }
  return {
    exitCode:
      argv.includes("--no-gate")
        ? 0
        : merged.verdict === "fail" || (budget ? flakeBudgetGateExitCode(budget) : 0) === 1
          ? 1
          : 0,
    outPath,
    verdict: merged.verdict,
    conflicts: merged.conflicts.map((c) => c.testId),
    ...(junit ? { junitPath: junit } : {}),
    ...(budget ? { flakeBudget: budget } : {}),
  };
}

const IMPACT_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];
const IMPACT_SKIP_DIRS = new Set(["node_modules", "dist", ".git", "reports", "test-results"]);

async function collectSourceFiles(root: string, dir = root): Promise<SourceFile[]> {
  const out: SourceFile[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!IMPACT_SKIP_DIRS.has(entry.name)) out.push(...(await collectSourceFiles(root, join(dir, entry.name))));
    } else if (IMPACT_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) {
      const full = join(dir, entry.name);
      out.push({ path: relative(root, full), content: await readFile(full, "utf8") });
    }
  }
  return out;
}

/** impact --changed-files a.ts,b.ts [--root <dir>] [--smoke t1,t2] [--out impact.json] */
export async function runImpactCli(
  argv: string[],
): Promise<{ exitCode: number; outPath: string; mode: string; selected: string[] }> {
  const changedRaw = flagValue(argv, "--changed-files");
  if (changedRaw === undefined) throw new Error("impact requires --changed-files <comma-separated paths>");
  const root = flagValue(argv, "--root") ?? ".";
  const files = await collectSourceFiles(root);
  const index = buildImpactIndex(files);
  const smokeRaw = flagValue(argv, "--smoke");
  const selection = selectAffectedTests(index, changedRaw.split(",").map((p) => p.trim()).filter(Boolean), {
    smokeTests: smokeRaw ? smokeRaw.split(",").map((p) => p.trim()).filter(Boolean) : undefined,
  });
  const outPath = flagValue(argv, "--out") ?? "reports/impact.json";
  await writeJsonOut(outPath, selection);
  return { exitCode: 0, outPath, mode: selection.mode, selected: selection.selected.map((s) => s.test) };
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "flake") {
    const result = await runFlakeCli(rest);
    console.log(`flake report: ${result.reportMarkdownPath}`);
    console.log(`quarantined: ${result.quarantined.length ? result.quarantined.join(", ") : "(none)"}`);
    console.log(`stable failures: ${result.stableFailures.length ? result.stableFailures.join(", ") : "(none)"}`);
    if (result.junitPath) console.log(`junit report: ${result.junitPath}`);
    if (result.flakeBudget) {
      console.log(`flake budget: ${result.flakeBudget.verdict}`);
      for (const reason of result.flakeBudget.reasons) console.log(`  ${reason}`);
    }
    return result.exitCode;
  }
  if (command === "generate") {
    const result = await runGenerateCli(rest);
    console.log(`candidates accepted: ${result.accepted}, rejected: ${result.rejected}`);
    return result.exitCode;
  }
  if (command === "shard") {
    const result = await runShardCli(rest);
    console.log(`shard plan: ${result.outPath} (imbalance ${result.imbalanceMs}ms)`);
    return result.exitCode;
  }
  if (command === "merge") {
    const result = await runMergeCli(rest);
    console.log(`merged shard report: ${result.outPath} verdict=${result.verdict}`);
    console.log(`conflicts: ${result.conflicts.length ? result.conflicts.join(", ") : "(none)"}`);
    if (result.junitPath) console.log(`junit report: ${result.junitPath}`);
    if (result.flakeBudget) {
      console.log(`flake budget: ${result.flakeBudget.verdict}`);
      for (const reason of result.flakeBudget.reasons) console.log(`  ${reason}`);
    }
    return result.exitCode;
  }
  if (command === "impact") {
    const result = await runImpactCli(rest);
    console.log(`impact selection: ${result.outPath} mode=${result.mode} selected=${result.selected.length}`);
    return result.exitCode;
  }
  console.error("usage: cli.js <flake|generate|shard|merge|impact> [options]");
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 2;
    },
  );
}
