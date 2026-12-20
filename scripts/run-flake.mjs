/**
 * Run the Playwright suite N times, then analyze the collected JSON
 * reports into a flake report with a quarantine list.
 *
 *   node scripts/run-flake.mjs [--runs 3] [--threshold 0.1]
 *
 * Exit code comes from the flake gate: stable failures fail the gate,
 * quarantined flakes are reported but do not fail it on their own.
 * A run whose Playwright process itself errors (no JSON produced)
 * aborts the whole flake session instead of being silently skipped.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const harnessDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : fallback;
};
const runs = Number(flag("--runs", "3"));
const threshold = flag("--threshold", "0.1");
if (!Number.isInteger(runs) || runs < 1) throw new Error(`invalid --runs: ${runs}`);

const runsDir = join(harnessDir, "runs");
rmSync(runsDir, { recursive: true, force: true });
mkdirSync(runsDir, { recursive: true });

for (let i = 1; i <= runs; i += 1) {
  const outFile = join(runsDir, `run-${i}.json`);
  console.log(`\n=== flake run ${i}/${runs} ===`);
  const result = spawnSync("npx", ["playwright", "test"], {
    cwd: harnessDir,
    stdio: "inherit",
    env: { ...process.env, PW_JSON_OUT: outFile },
  });
  if (!existsSync(outFile)) {
    throw new Error(`playwright run ${i} produced no JSON report (exit ${result.status}); aborting flake session`);
  }
}

console.log("\n=== flake analysis ===");
const analysis = spawnSync(
  "node",
  ["dist/cli.js", "flake", "--runs-dir", runsDir, "--out", join(harnessDir, "reports"), "--threshold", threshold],
  { cwd: harnessDir, stdio: "inherit" },
);
process.exit(analysis.status ?? 2);
