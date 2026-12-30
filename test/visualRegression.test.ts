import { describe, expect, it } from "vitest";
import {
  compareRgbaPixels,
  evaluateVisualRegression,
  parseSnapshotComparisons,
  parseVisualRegressionPolicy,
  renderVisualRegressionJson,
  renderVisualRegressionMarkdown,
  visualRegressionGateExitCode,
  type SnapshotComparison,
} from "../src/visualRegression.js";

const meta = { suite: "demo", generatedAt: "2026-12-30T00:00:00.000Z" };
const now = "2026-12-30T00:00:00.000Z";

function snap(overrides: Partial<SnapshotComparison> = {}): SnapshotComparison {
  return { name: "home/desktop", width: 1000, height: 1000, diffPixels: 0, ...overrides };
}

describe("compareRgbaPixels", () => {
  it("counts differing pixels, ratio, max delta, and bounds", () => {
    // 3x2 image, all opaque black except two changed pixels.
    const baseline = new Uint8Array(3 * 2 * 4);
    for (let i = 3; i < baseline.length; i += 4) baseline[i] = 255;
    const actual = new Uint8Array(baseline);
    actual[0] = 10; // pixel (0,0) red +10
    actual[(1 * 3 + 2) * 4 + 1] = 200; // pixel (2,1) green +200
    const diff = compareRgbaPixels(baseline, actual, 3, 2);
    expect(diff.totalPixels).toBe(6);
    expect(diff.diffPixels).toBe(2);
    expect(diff.diffRatio).toBeCloseTo(2 / 6);
    expect(diff.maxChannelDelta).toBe(200);
    expect(diff.bounds).toEqual({ minX: 0, minY: 0, maxX: 2, maxY: 1 });
  });

  it("identical buffers diff to zero with null bounds", () => {
    const buf = [255, 0, 0, 255, 0, 255, 0, 255];
    const diff = compareRgbaPixels(buf, [...buf], 2, 1);
    expect(diff.diffPixels).toBe(0);
    expect(diff.diffRatio).toBe(0);
    expect(diff.bounds).toBeNull();
  });

  it("channelThreshold absorbs small deltas but not larger ones", () => {
    const baseline = [100, 100, 100, 255, 100, 100, 100, 255];
    const actual = [105, 100, 100, 255, 120, 100, 100, 255];
    const diff = compareRgbaPixels(baseline, actual, 2, 1, { channelThreshold: 10 });
    expect(diff.diffPixels).toBe(1);
    expect(diff.maxChannelDelta).toBe(20);
  });

  it("rejects mismatched buffer lengths and bad channel values", () => {
    expect(() => compareRgbaPixels([0, 0, 0], [0, 0, 0, 255], 1, 1)).toThrow(/baseline buffer length/);
    expect(() => compareRgbaPixels([0, 0, 0, 255], [0, 0, 0], 1, 1)).toThrow(/actual buffer length/);
    expect(() => compareRgbaPixels([0, 0, 0, 300], [0, 0, 0, 255], 1, 1)).toThrow(/invalid channel value/);
    expect(() => compareRgbaPixels([], [], 0, 1)).toThrow(/invalid width/);
  });
});

describe("evaluateVisualRegression thresholds", () => {
  it("passes exactly at the default ratio and fails one pixel over", () => {
    const at = evaluateVisualRegression([snap({ diffPixels: 1000 })], {});
    expect(at.verdict).toBe("pass"); // 1000/1e6 = 0.001 exactly
    expect(visualRegressionGateExitCode(at)).toBe(0);
    const over = evaluateVisualRegression([snap({ diffPixels: 1001 })], {});
    expect(over.verdict).toBe("fail");
    expect(over.breaches).toEqual(["home/desktop"]);
    expect(over.reasons[0]).toContain("diff ratio 0.1001% exceeds max 0.1000%");
    expect(visualRegressionGateExitCode(over)).toBe(1);
  });

  it("recomputes the ratio from pixel counts, ignoring any supplied ratio", () => {
    const report = evaluateVisualRegression([snap({ width: 100, height: 100, diffPixels: 50 })], {});
    expect(report.findings[0]?.diffRatio).toBe(0.005);
    expect(report.verdict).toBe("fail");
  });

  it("maxDiffPixels breaches independently of the ratio", () => {
    const report = evaluateVisualRegression([snap({ diffPixels: 500 })], { maxDiffPixels: 499 });
    expect(report.verdict).toBe("fail");
    expect(report.reasons[0]).toContain("diff pixels 500 exceed max 499");
  });

  it("per-snapshot overrides replace defaults field by field", () => {
    const report = evaluateVisualRegression(
      [snap({ diffPixels: 5000 }), snap({ name: "checkout/desktop", diffPixels: 5000 })],
      { overrides: { "home/desktop": { maxDiffRatio: 0.01 } } },
    );
    expect(report.breaches).toEqual(["checkout/desktop"]);
    expect(report.findings.find((f) => f.name === "home/desktop")?.status).toBe("pass");
  });

  it("worst offenders are ordered by diff ratio descending", () => {
    const report = evaluateVisualRegression(
      [snap({ diffPixels: 10 }), snap({ name: "a", diffPixels: 900 }), snap({ name: "b", diffPixels: 100 })],
      {},
    );
    expect(report.worstOffenders).toEqual(["a", "b", "home/desktop"]);
  });
});

describe("missing and mismatched captures", () => {
  it("missing baseline fails by name unless policy allows new snapshots", () => {
    const report = evaluateVisualRegression([snap({ baselinePresent: false })], {});
    expect(report.verdict).toBe("fail");
    expect(report.missingBaseline).toEqual(["home/desktop"]);
    const allowed = evaluateVisualRegression([snap({ baselinePresent: false })], { failOnMissingBaseline: false });
    expect(allowed.verdict).toBe("pass");
  });

  it("missing actual always fails, even with an allowlist entry", () => {
    const report = evaluateVisualRegression([snap({ actualPresent: false })], {
      allowlist: [{ name: "home/desktop", reason: "redesign", expiresAt: "2027-01-31T00:00:00.000Z" }],
    }, { now });
    expect(report.verdict).toBe("fail");
    expect(report.missingActual).toEqual(["home/desktop"]);
  });

  it("dimension mismatch fails by name and is not rescaled", () => {
    const report = evaluateVisualRegression([snap({ baselineWidth: 1280, baselineHeight: 720 })], {});
    expect(report.verdict).toBe("fail");
    expect(report.dimensionMismatch).toEqual(["home/desktop"]);
    expect(report.reasons[0]).toContain("baseline 1280x720 vs actual 1000x1000");
  });

  it("zero snapshots fails instead of passing vacuously", () => {
    const report = evaluateVisualRegression([], {});
    expect(report.verdict).toBe("fail");
    expect(report.snapshotsEvaluated).toBe(0);
    expect(report.reasons[0]).toContain("no snapshots evaluated");
  });
});

describe("masked ratio cap", () => {
  it("fails when masking hides more than the cap, passes exactly at it", () => {
    const over = evaluateVisualRegression([snap({ maskedPixels: 200_001 })], { maxMaskedRatio: 0.2 });
    expect(over.verdict).toBe("fail");
    expect(over.maskedOverCap).toEqual(["home/desktop"]);
    const at = evaluateVisualRegression([snap({ maskedPixels: 200_000 })], { maxMaskedRatio: 0.2 });
    expect(at.verdict).toBe("pass");
    const uncapped = evaluateVisualRegression([snap({ maskedPixels: 900_000 })], {});
    expect(uncapped.verdict).toBe("pass");
  });
});

describe("allowlist expiry", () => {
  const policy = {
    allowlist: [{ name: "home/desktop", reason: "hero redesign in review", expiresAt: "2027-01-15T00:00:00.000Z" }],
  };

  it("suppresses a breach before expiry and names the entry", () => {
    const report = evaluateVisualRegression([snap({ diffPixels: 50_000 })], policy, { now });
    expect(report.verdict).toBe("pass");
    expect(report.allowlisted).toEqual(["home/desktop"]);
    expect(report.findings[0]?.message).toContain("hero redesign in review");
  });

  it("at expiry the breach counts again and the entry is named expired", () => {
    const report = evaluateVisualRegression([snap({ diffPixels: 50_000 })], policy, {
      now: "2027-01-15T00:00:00.000Z",
    });
    expect(report.verdict).toBe("fail");
    expect(report.expiredAllowlist).toEqual(["home/desktop"]);
  });

  it("evaluating an allowlist without now is rejected fail-closed", () => {
    expect(() => evaluateVisualRegression([snap()], policy)).toThrow(/requires options\.now/);
  });
});

describe("previous-run regression", () => {
  it("diff-ratio growth beyond tolerance fails inside the absolute threshold", () => {
    const report = evaluateVisualRegression([snap({ diffPixels: 900 })], {}, {
      previous: [snap({ diffPixels: 100 })],
    });
    // 0.0009 is within the 0.001 ceiling, but +0.0008 growth > 0.0005 tolerance.
    expect(report.verdict).toBe("fail");
    expect(report.regressions).toEqual(["home/desktop"]);
  });

  it("growth within tolerance passes; improvements pass", () => {
    const within = evaluateVisualRegression([snap({ diffPixels: 600 })], {}, { previous: [snap({ diffPixels: 100 })] });
    expect(within.verdict).toBe("pass");
    const improved = evaluateVisualRegression([snap({ diffPixels: 10 })], {}, { previous: [snap({ diffPixels: 900 })] });
    expect(improved.verdict).toBe("pass");
  });

  it("new and removed snapshots vs the previous run are named", () => {
    const report = evaluateVisualRegression([snap(), snap({ name: "new/page" })], {}, {
      previous: [snap(), snap({ name: "old/page" })],
    });
    expect(report.newSnapshots).toEqual(["new/page"]);
    expect(report.removedSnapshots).toEqual(["old/page"]);
  });
});

describe("parsing is fail-closed", () => {
  it("rejects duplicate names, unknown keys, and impossible counts", () => {
    expect(() => parseSnapshotComparisons([snap(), snap()])).toThrow(/duplicate snapshot name/);
    expect(() => parseSnapshotComparisons([{ ...snap(), diffRatio: 0 }])).toThrow(/unknown key/);
    expect(() => parseSnapshotComparisons([snap({ width: 10, height: 10, diffPixels: 101 })])).toThrow(
      /exceeds total pixels/,
    );
    expect(() => parseSnapshotComparisons([snap({ diffPixels: -1 })])).toThrow(/invalid .* diffPixels/);
    expect(() => parseSnapshotComparisons("nope")).toThrow(/must be a JSON array/);
  });

  it("rejects malformed policies", () => {
    expect(() => parseVisualRegressionPolicy({ maxDiffRatio: 2 })).toThrow(/invalid maxDiffRatio/);
    expect(() => parseVisualRegressionPolicy({ nope: true })).toThrow(/unknown visual regression policy key/);
    expect(() =>
      parseVisualRegressionPolicy({ allowlist: [{ name: "x", reason: "", expiresAt: "2027-01-01T00:00:00.000Z" }] }),
    ).toThrow(/non-empty reason/);
    expect(() => parseVisualRegressionPolicy({ overrides: { x: { maxDiffRatio: -0.1 } } })).toThrow(
      /invalid overrides/,
    );
  });
});

describe("rendering", () => {
  it("markdown and JSON reconcile with the report", () => {
    const report = evaluateVisualRegression(
      [snap({ diffPixels: 5000 }), snap({ name: "checkout|mobile", diffPixels: 10 })],
      {},
    );
    const md = renderVisualRegressionMarkdown(report, meta);
    expect(md).toContain("Verdict: fail · snapshots evaluated: 2");
    expect(md).toContain("checkout\\|mobile");
    expect(md).toContain("## Failures");
    const parsed = JSON.parse(renderVisualRegressionJson(report, meta)) as {
      visualRegression: { verdict: string; breaches: string[] };
    };
    expect(parsed.visualRegression.verdict).toBe("fail");
    expect(parsed.visualRegression.breaches).toEqual(["home/desktop"]);
  });
});

describe("visual CLI", () => {
  it("writes reports and gates; partial flags are a named error", async () => {
    const { mkdtemp, readFile, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { runVisualCli } = await import("../src/cli.js");
    const dir = await mkdtemp(join(tmpdir(), "visual-cli-"));
    const comparisonsPath = join(dir, "comparisons.json");
    await writeFile(comparisonsPath, JSON.stringify([snap({ diffPixels: 5000 })]));
    const result = await runVisualCli([
      "--visual-comparisons",
      comparisonsPath,
      "--visual-policy",
      "{}",
      "--out",
      join(dir, "out"),
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.visual.breaches).toEqual(["home/desktop"]);
    const md = await readFile(result.reportMarkdownPath, "utf8");
    expect(md).toContain("# Visual regression report");
    await expect(runVisualCli(["--visual-policy", "{}"])).rejects.toThrow(/must be supplied together/);
    await expect(runVisualCli([])).rejects.toThrow(/visual requires/);
  });
});
