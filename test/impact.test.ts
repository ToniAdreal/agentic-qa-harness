import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runImpactCli } from "../src/cli.js";
import {
  buildImpactIndex,
  isConfigFile,
  selectAffectedTests,
  type SourceFile,
} from "../src/impact.js";

const files: SourceFile[] = [
  { path: "src/money.ts", content: "export const cents = (n: number) => Math.round(n * 100);\n" },
  { path: "src/cart.ts", content: 'import { cents } from "./money.js";\nexport const total = cents;\n' },
  { path: "src/checkout.ts", content: 'import { total } from "./cart";\nexport const pay = total;\n' },
  { path: "src/mail.ts", content: "export const send = () => {};\n" },
  { path: "test/cart.test.ts", content: 'import { total } from "../src/cart.js";\n' },
  { path: "test/checkout.test.ts", content: 'import { pay } from "../src/checkout.js";\n' },
  { path: "test/mail.test.ts", content: 'import { send } from "../src/mail.js";\n' },
  { path: "test/smoke.test.ts", content: "// @smoke\nimport { send } from \"../src/mail.js\";\n" },
];

const selectedIds = (changed: string[], options?: Parameters<typeof selectAffectedTests>[2]) =>
  selectAffectedTests(buildImpactIndex(files), changed, options).selected.map((s) => s.test);

describe("test impact analysis", () => {
  it("selects direct dependents of a changed file", () => {
    expect(selectedIds(["src/cart.ts"])).toContain("test/cart.test.ts");
    expect(selectedIds(["src/cart.ts"])).not.toContain("test/mail.test.ts");
  });

  it("selects transitive dependents with a recomputable reason chain", () => {
    const index = buildImpactIndex(files);
    const selection = selectAffectedTests(index, ["src/money.ts"]);
    const checkout = selection.selected.find((s) => s.test === "test/checkout.test.ts");
    expect(checkout).toBeDefined();
    const reason = checkout!.reasons.find((r) => r.kind === "changed-dependency");
    expect(reason).toMatchObject({
      changedFile: "src/money.ts",
      chain: ["src/money.ts", "src/cart.ts", "src/checkout.ts", "test/checkout.test.ts"],
    });
    // Every chain step must be a real dependents edge in the index.
    if (reason?.kind === "changed-dependency") {
      for (let i = 0; i + 1 < reason.chain.length; i++) {
        expect(index.dependents[reason.chain[i]]).toContain(reason.chain[i + 1]);
      }
    }
    expect(selection.skipped).toContain("test/mail.test.ts");
    expect(selection.mode).toBe("selective");
    expect(selection.estimatedSavingsRatio).toBeCloseTo(selection.skipped.length / 4);
  });

  it("falls back to the full suite for an unknown changed file", () => {
    const selection = selectAffectedTests(buildImpactIndex(files), ["src/ghost.ts"]);
    expect(selection.mode).toBe("full");
    expect(selection.fallbackReasons).toEqual([{ changedFile: "src/ghost.ts", reason: "unknown-file" }]);
    expect(selection.counts).toEqual({ total: 4, selected: 4, skipped: 0 });
    expect(selection.estimatedSavingsRatio).toBe(0);
  });

  it("falls back to the full suite for config and lockfile changes", () => {
    for (const changed of ["package.json", "tsconfig.json", "vitest.config.ts", ".github/workflows/ci.yml"]) {
      const selection = selectAffectedTests(buildImpactIndex(files), [changed]);
      expect(selection.mode).toBe("full");
      expect(selection.fallbackReasons[0].reason).toBe("config-change");
    }
    expect(isConfigFile("src/cart.ts")).toBe(false);
  });

  it("always selects smoke tests, even with an empty change set", () => {
    expect(selectedIds([])).toEqual(["test/smoke.test.ts"]);
    expect(selectedIds(["src/cart.ts"], { smokeTests: ["test/mail.test.ts"] })).toContain(
      "test/mail.test.ts",
    );
  });

  it("selects a changed test file itself", () => {
    expect(selectedIds(["test/mail.test.ts"])).toContain("test/mail.test.ts");
  });

  it("resolves alias imports and index files", () => {
    const index = buildImpactIndex(
      [
        { path: "src/util/index.ts", content: "export const x = 1;\n" },
        { path: "test/util.test.ts", content: 'import { x } from "@/util";\n' },
      ],
      { aliases: { "@/": "src/" } },
    );
    expect(index.dependencies["test/util.test.ts"]).toEqual(["src/util/index.ts"]);
    expect(selectAffectedTests(index, ["src/util/index.ts"]).selected.map((s) => s.test)).toEqual([
      "test/util.test.ts",
    ]);
  });

  it("always runs tests whose closure contains a dynamic import", () => {
    const index = buildImpactIndex([
      { path: "src/plugin.ts", content: "export const load = (name: string) => import(name);\n" },
      { path: "test/plugin.test.ts", content: 'import { load } from "../src/plugin.js";\n' },
      { path: "test/other.test.ts", content: "export {};\n" },
    ]);
    const selection = selectAffectedTests(index, []);
    expect(selection.selected.map((s) => s.test)).toEqual(["test/plugin.test.ts"]);
    expect(selection.selected[0].reasons).toContainEqual({
      kind: "dynamic-import",
      viaFile: "src/plugin.ts",
    });
  });

  it("fails closed on duplicate paths and empty input", () => {
    expect(() => buildImpactIndex([])).toThrow(/at least one/);
    expect(() =>
      buildImpactIndex([
        { path: "src/a.ts", content: "" },
        { path: "./src/a.ts", content: "" },
      ]),
    ).toThrow(/duplicate/);
  });

  it("CLI scans a root, writes the selection report, and names fallbacks", async () => {
    const root = await mkdtemp(join(tmpdir(), "impact-"));
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "test"), { recursive: true });
    await writeFile(join(root, "src/cart.ts"), "export const total = 1;\n");
    await writeFile(join(root, "src/mail.ts"), "export const send = 1;\n");
    await writeFile(join(root, "test/cart.test.ts"), 'import { total } from "../src/cart.js";\n');
    await writeFile(join(root, "test/mail.test.ts"), 'import { send } from "../src/mail.js";\n');
    const outPath = join(root, "reports/impact.json");
    const result = await runImpactCli(["--root", root, "--changed-files", "src/cart.ts", "--out", outPath]);
    expect(result.mode).toBe("selective");
    expect(result.selected).toEqual(["test/cart.test.ts"]);
    const report = JSON.parse(await readFile(outPath, "utf8")) as { counts: unknown };
    expect(report.counts).toEqual({ total: 2, selected: 1, skipped: 1 });

    const full = await runImpactCli(["--root", root, "--changed-files", "src/nope.ts", "--out", outPath]);
    expect(full.mode).toBe("full");
    expect(full.selected).toHaveLength(2);
  });
});
