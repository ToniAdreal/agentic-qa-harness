/**
 * Start the system under test (ToniAdreal/nextjs-checkout-demo) for
 * Playwright's webServer hook.
 *
 * SUT resolution order:
 *   1. $CHECKOUT_DEMO_DIR
 *   2. ../nextjs-checkout-demo (sibling checkout)
 *   3. ./sut/nextjs-checkout-demo, cloned from GitHub on first use
 *
 * The demo's JSON store is pointed at a fresh file under .sut-data/
 * on every start so each e2e session begins from an empty store.
 * Set QA_SUT_REBUILD=1 to force a Next.js rebuild.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const harnessDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = process.env.QA_SUT_PORT ?? "3100";

function resolveSutDir() {
  if (process.env.CHECKOUT_DEMO_DIR) return resolve(process.env.CHECKOUT_DEMO_DIR);
  const sibling = resolve(harnessDir, "..", "nextjs-checkout-demo");
  if (existsSync(join(sibling, "package.json"))) return sibling;
  const local = join(harnessDir, "sut", "nextjs-checkout-demo");
  if (!existsSync(join(local, "package.json"))) {
    console.log(`[sut] cloning nextjs-checkout-demo into ${local}`);
    mkdirSync(dirname(local), { recursive: true });
    const clone = spawnSync("git", ["clone", "--depth", "1", "https://github.com/ToniAdreal/nextjs-checkout-demo.git", local], {
      stdio: "inherit",
    });
    if (clone.status !== 0) throw new Error("failed to clone nextjs-checkout-demo");
  }
  return local;
}

function runOrThrow(command, args, cwd) {
  console.log(`[sut] ${command} ${args.join(" ")} (cwd ${cwd})`);
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} exited ${result.status}`);
}

const sutDir = resolveSutDir();
const dataDir = join(harnessDir, ".sut-data");
mkdirSync(dataDir, { recursive: true });
const dataFile = join(dataDir, "store.json");
rmSync(dataFile, { force: true });

if (!existsSync(join(sutDir, "node_modules"))) runOrThrow("npm", ["install"], sutDir);
if (!existsSync(join(sutDir, ".next", "BUILD_ID")) || process.env.QA_SUT_REBUILD === "1") {
  runOrThrow("npm", ["run", "build"], sutDir);
}

console.log(`[sut] starting next start on 127.0.0.1:${PORT} with fresh store ${dataFile}`);
const server = spawn("npx", ["next", "start", "-p", PORT, "-H", "127.0.0.1"], {
  cwd: sutDir,
  stdio: "inherit",
  env: { ...process.env, CHECKOUT_DEMO_DATA: dataFile },
});
const forward = (signal) => () => server.kill(signal);
process.on("SIGINT", forward("SIGINT"));
process.on("SIGTERM", forward("SIGTERM"));
server.on("exit", (code) => process.exit(code ?? 0));
