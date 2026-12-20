import { describe, expect, it } from "vitest";
import { parsePlaywrightJsonReport } from "../src/playwrightJson.js";

const report = {
  suites: [
    {
      title: "checkout.spec.ts",
      specs: [
        {
          id: "spec-1",
          title: "registers and checks out",
          file: "e2e/checkout.spec.ts",
          line: 10,
          tests: [{ results: [{ status: "failed", duration: 100 }, { status: "passed", duration: 90 }] }],
        },
      ],
      suites: [
        {
          title: "nested",
          specs: [
            {
              title: "redirects when unauthenticated",
              file: "e2e/checkout.spec.ts",
              line: 40,
              tests: [{ results: [{ status: "timedOut", duration: 30000 }] }],
            },
            {
              id: "spec-3",
              title: "skipped case",
              file: "e2e/checkout.spec.ts",
              line: 55,
              tests: [{ results: [{ status: "skipped" }] }],
            },
          ],
        },
      ],
    },
  ],
};

describe("parsePlaywrightJsonReport", () => {
  it("flattens nested suites, prefers spec ids, and takes the last retry result", () => {
    const results = parsePlaywrightJsonReport(report);
    expect(results).toHaveLength(3);
    expect(results[0]).toEqual({
      testId: "spec-1",
      title: "registers and checks out",
      status: "passed",
      durationMs: 90,
    });
    expect(results[1]?.testId).toBe("e2e/checkout.spec.ts:40:redirects when unauthenticated");
    expect(results[1]?.status).toBe("failed");
    expect(results[2]?.status).toBe("skipped");
  });

  it("rejects malformed reports and unknown statuses", () => {
    expect(() => parsePlaywrightJsonReport(null)).toThrow(/not an object/);
    expect(() => parsePlaywrightJsonReport({})).toThrow(/no suites/);
    expect(() =>
      parsePlaywrightJsonReport({ suites: [{ specs: [{ title: "x", tests: [{ results: [{ status: "weird" }] }] }] }] }),
    ).toThrow(/unknown Playwright result status/);
    expect(() =>
      parsePlaywrightJsonReport({ suites: [{ specs: [{ title: "x", tests: [{ results: [] }] }] }] }),
    ).toThrow(/no results/);
  });
});
