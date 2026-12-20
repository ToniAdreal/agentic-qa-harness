import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { analyzeRuns, gateExitCode } from "./flake.js";
import { generateCases, type PageSnapshot } from "./generate.js";
import { parsePlaywrightJsonReport } from "./playwrightJson.js";
import { renderFlakeReportJson, renderFlakeReportMarkdown } from "./report.js";

function flagValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

export interface FlakeCliResult {
  exitCode: number;
  reportMarkdownPath: string;
  reportJsonPath: string;
  quarantined: string[];
  stableFailures: string[];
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
  const meta = { suite: flagValue(argv, "--suite") ?? "agentic-qa-harness", generatedAt: new Date().toISOString() };
  await mkdir(outDir, { recursive: true });
  const reportMarkdownPath = join(outDir, "flake-report.md");
  const reportJsonPath = join(outDir, "flake-report.json");
  await writeFile(reportMarkdownPath, renderFlakeReportMarkdown(analysis, meta));
  await writeFile(reportJsonPath, renderFlakeReportJson(analysis, meta));
  return {
    exitCode: argv.includes("--no-gate") ? 0 : gateExitCode(analysis),
    reportMarkdownPath,
    reportJsonPath,
    quarantined: analysis.quarantined.map((t) => t.testId),
    stableFailures: analysis.stableFailures.map((t) => t.testId),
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

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "flake") {
    const result = await runFlakeCli(rest);
    console.log(`flake report: ${result.reportMarkdownPath}`);
    console.log(`quarantined: ${result.quarantined.length ? result.quarantined.join(", ") : "(none)"}`);
    console.log(`stable failures: ${result.stableFailures.length ? result.stableFailures.join(", ") : "(none)"}`);
    return result.exitCode;
  }
  if (command === "generate") {
    const result = await runGenerateCli(rest);
    console.log(`candidates accepted: ${result.accepted}, rejected: ${result.rejected}`);
    return result.exitCode;
  }
  console.error("usage: cli.js <flake|generate> [options]");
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
