import { describe, expect, it } from "vitest";
import {
  generateCandidateCases,
  generateCases,
  validateCandidateCases,
  type CandidateCase,
  type PageSnapshot,
} from "../src/generate.js";
import { snapshotFromAriaTree } from "../src/snapshot.js";

const snapshot: PageSnapshot = {
  url: "http://127.0.0.1:3100/",
  title: "Cartline — Next.js checkout demo",
  elements: [
    { role: "heading", name: "Products" },
    { role: "button", name: "Add to cart" },
    { role: "button", name: "Add to cart" },
    { role: "link", name: "Log in", href: "/login" },
    { role: "link", name: "Register", href: "/register" },
    { role: "textbox", name: "Email" },
    { role: "button", name: "Check out" },
    { role: "generic", name: "ignored role" },
    { role: "button", name: "   " },
  ],
};

describe("generateCandidateCases", () => {
  it("is deterministic: same snapshot yields identical candidates and ids", () => {
    const first = generateCandidateCases(snapshot);
    const second = generateCandidateCases(snapshot);
    expect(second).toEqual(first);
    expect(first.map((c) => c.id)).toEqual(second.map((c) => c.id));
    for (const c of first) expect(c.id).toMatch(/^gen-(button|link|textbox|heading)-[0-9a-f]{8}$/);
  });

  it("covers each kind, dedupes repeated elements, ignores unknown roles and blank names", () => {
    const cases = generateCandidateCases(snapshot);
    const kinds = cases.map((c) => c.kind).sort();
    expect(kinds).toEqual(["button", "button", "heading", "link", "link", "textbox"]);
    expect(cases.filter((c) => c.target.name === "Add to cart")).toHaveLength(1);
    expect(cases.some((c) => c.target.name === "ignored role")).toBe(false);
  });

  it("link candidates pin the href, textbox candidates use a typed sample value", () => {
    const cases = generateCandidateCases(snapshot);
    const login = cases.find((c) => c.target.name === "Log in");
    expect(login?.assertions).toContain('link "Log in" href is "/login"');
    const email = cases.find((c) => c.target.name === "Email");
    expect(email?.steps).toEqual(['fill textbox "Email" with "qa@example.com"']);
  });

  it("empty snapshot yields no candidates; maxCases truncates deterministically", () => {
    expect(generateCandidateCases({ url: "u", title: "t", elements: [] })).toEqual([]);
    expect(generateCandidateCases(snapshot, { maxCases: 2 })).toHaveLength(2);
    expect(() => generateCandidateCases(snapshot, { maxCases: 0 })).toThrow(/maxCases/);
  });
});

describe("validateCandidateCases", () => {
  it("accepts every template candidate for its own snapshot", () => {
    const result = validateCandidateCases(generateCandidateCases(snapshot), snapshot);
    expect(result.rejected).toEqual([]);
    expect(result.accepted.length).toBeGreaterThan(0);
  });

  it("rejects off-page targets, assertion-free cases, and duplicate ids with reasons", () => {
    const ghost: CandidateCase = {
      id: "gen-button-deadbeef",
      kind: "button",
      title: "ghost",
      target: { role: "button", name: "Not on page" },
      steps: ["click"],
      assertions: ["visible"],
      source: "llm",
    };
    const bare: CandidateCase = {
      id: "gen-button-00000001",
      kind: "button",
      title: "bare",
      target: { role: "button", name: "Check out" },
      steps: ["click"],
      assertions: [],
      source: "llm",
    };
    const dup: CandidateCase = { ...bare, assertions: ["visible"] };
    const result = validateCandidateCases([ghost, bare, dup], snapshot);
    expect(result.accepted).toEqual([]);
    expect(result.rejected).toHaveLength(3);
    expect(result.rejected[0]?.reasons.join(" ")).toMatch(/target not on page/);
    expect(result.rejected[1]?.reasons.join(" ")).toMatch(/no assertions/);
    expect(result.rejected[2]?.reasons.join(" ")).toMatch(/duplicate candidate id/);
  });
});

describe("generateCases modes", () => {
  it("template mode is the default and needs no model", async () => {
    const result = await generateCases(snapshot);
    expect(result.mode).toBe("template");
    expect(result.rejected).toEqual([]);
    expect(result.accepted.length).toBe(6);
  });

  it("llm mode refuses to run without an injected generator", async () => {
    await expect(generateCases(snapshot, { mode: "llm" })).rejects.toThrow(/injected generator/);
  });

  it("llm proposals still pass through snapshot validation", async () => {
    const valid: CandidateCase = {
      id: "llm-1",
      kind: "button",
      title: "checkout button reachable",
      target: { role: "button", name: "Check out" },
      steps: ["click button \"Check out\""],
      assertions: ["button \"Check out\" is visible"],
      source: "llm",
    };
    const hallucinated: CandidateCase = {
      ...valid,
      id: "llm-2",
      target: { role: "button", name: "Pay with crypto" },
    };
    const result = await generateCases(snapshot, { mode: "llm", llm: async () => [valid, hallucinated] });
    expect(result.mode).toBe("llm");
    expect(result.accepted.map((c) => c.id)).toEqual(["llm-1"]);
    expect(result.rejected.map((r) => r.candidate.id)).toEqual(["llm-2"]);
  });
});

describe("snapshotFromAriaTree", () => {
  it("flattens kept roles and drops unnamed or unknown nodes", () => {
    const snap = snapshotFromAriaTree(
      {
        role: "main",
        children: [
          { role: "heading", name: "Products" },
          { role: "button", name: "Add to cart", children: [{ role: "text", name: "Add to cart" }] },
          { role: "button", name: "" },
          { role: "searchbox", name: "Search" },
        ],
      },
      "http://x/",
      "t",
    );
    expect(snap.elements).toEqual([
      { role: "heading", name: "Products" },
      { role: "button", name: "Add to cart" },
      { role: "searchbox", name: "Search" },
    ]);
    // searchbox maps to a textbox candidate
    expect(generateCandidateCases(snap).some((c) => c.kind === "textbox")).toBe(true);
  });
});
