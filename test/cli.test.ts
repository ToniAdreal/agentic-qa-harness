import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runFlakeCli, runGenerateCli } from "../src/cli.js";

function pwReport(status: string): string {
  return JSON.stringify({
    suites: [
      {
        specs: [
          { id: "t1", title: "checkout flow", tests: [{ results: [{ status }] }] },
          { id: "t2", title: "steady flow", tests: [{ results: [{ status: "passed" }] }] },
        ],
      },
    ],
  });
}

describe("runFlakeCli", () => {
  it("writes markdown + json reports and gates on stable failures only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qa-flake-"));
    const runsDir = join(dir, "runs");
    const outDir = join(dir, "out");
    await import("node:fs/promises").then((fs) => fs.mkdir(runsDir));
    await writeFile(join(runsDir, "run-1.json"), pwReport("passed"));
    await writeFile(join(runsDir, "run-2.json"), pwReport("failed"));
    await writeFile(join(runsDir, "run-3.json"), pwReport("passed"));
    const result = await runFlakeCli(["--runs-dir", runsDir, "--out", outDir]);
    expect(result.quarantined).toEqual(["t1"]);
    expect(result.stableFailures).toEqual([]);
    expect(result.exitCode).toBe(0);
    const md = await readFile(result.reportMarkdownPath, "utf8");
    expect(md).toContain("## Quarantine list");
    expect(md).toContain("t1");
    const json = JSON.parse(await readFile(result.reportJsonPath, "utf8")) as { quarantined: string[] };
    expect(json.quarantined).toEqual(["t1"]);
  });

  it("fails loudly on a missing runs dir argument or empty dir", async () => {
    await expect(runFlakeCli([])).rejects.toThrow(/--runs-dir/);
    const dir = await mkdtemp(join(tmpdir(), "qa-empty-"));
    await expect(runFlakeCli(["--runs-dir", dir])).rejects.toThrow(/no .json run reports/);
  });
});

describe("runGenerateCli", () => {
  it("writes validated candidates for a snapshot file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qa-gen-"));
    const snapshotPath = join(dir, "snapshot.json");
    const outPath = join(dir, "candidates.json");
    await writeFile(
      snapshotPath,
      JSON.stringify({
        url: "http://127.0.0.1:3100/",
        title: "Cartline",
        elements: [
          { role: "button", name: "Check out" },
          { role: "heading", name: "Products" },
        ],
      }),
    );
    const result = await runGenerateCli(["--snapshot", snapshotPath, "--out", outPath]);
    expect(result).toEqual({ exitCode: 0, accepted: 2, rejected: 0 });
    const written = JSON.parse(await readFile(outPath, "utf8")) as { accepted: { id: string }[] };
    expect(written.accepted).toHaveLength(2);
  });
});
