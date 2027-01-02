import { describe, expect, it } from "vitest";
import {
  contractGateExitCode,
  evaluateContracts,
  parseContractBundle,
  renderContractJson,
  renderContractJunitXml,
  renderContractMarkdown,
  selectAffectedConsumers,
  type ContractBundle,
} from "../src/contract.js";

function bundle(overrides: Partial<ContractBundle> = {}): ContractBundle {
  return {
    provider: "orders-api",
    providerVersion: "2.0.0",
    contracts: [
      {
        consumer: "web-checkout",
        consumerVersion: "1.4.0",
        interactions: [
          { description: "a request for an order", method: "GET", path: "/orders/1" },
          { description: "a request to create an order", method: "POST", path: "/orders" },
        ],
      },
      {
        consumer: "mobile-app",
        consumerVersion: "3.1.0",
        interactions: [{ description: "a request for an order", method: "GET", path: "/orders/1" }],
      },
    ],
    verifications: [
      {
        consumer: "web-checkout",
        consumerVersion: "1.4.0",
        providerVersion: "2.0.0",
        results: [
          { description: "a request for an order", success: true },
          { description: "a request to create an order", success: true },
        ],
      },
      {
        consumer: "mobile-app",
        consumerVersion: "3.1.0",
        providerVersion: "2.0.0",
        results: [{ description: "a request for an order", success: true }],
      },
    ],
    ...overrides,
  };
}

describe("contract compatibility gate", () => {
  it("passes when every consumer contract verifies against the gated provider version", () => {
    const report = evaluateContracts(bundle());
    expect(report.verdict).toBe("pass");
    expect(report.canDeploy).toBe(true);
    expect(report.verifiedCount).toBe(2);
    expect(contractGateExitCode(report)).toBe(0);
  });

  it("names a missing verification CONTRACT_UNVERIFIED instead of passing it", () => {
    const input = bundle();
    input.verifications = input.verifications.slice(0, 1);
    const report = evaluateContracts(input);
    expect(report.verdict).toBe("fail");
    expect(report.canDeploy).toBe(false);
    const finding = report.findings.find((f) => f.consumer === "mobile-app");
    expect(finding?.status).toBe("unverified");
    expect(finding?.message).toContain("CONTRACT_UNVERIFIED");
    expect(finding?.unverifiedInteractions).toEqual(["a request for an order"]);
    expect(contractGateExitCode(report)).toBe(1);
  });

  it("does not carry a verification against an older provider version forward", () => {
    const input = bundle();
    input.verifications[1].providerVersion = "1.9.0";
    const report = evaluateContracts(input);
    const finding = report.findings.find((f) => f.consumer === "mobile-app");
    expect(finding?.status).toBe("unverified");
    expect(finding?.staleVerificationVersions).toEqual(["1.9.0"]);
    expect(finding?.message).toContain("verification exists only for provider 1.9.0");
  });

  it("blocks deploy when a failed interaction breaks a deployed consumer contract", () => {
    const input = bundle();
    input.verifications[0].results[1] = {
      description: "a request to create an order",
      success: false,
      error: "expected status 201, got 400",
    };
    const report = evaluateContracts(input);
    const finding = report.findings.find((f) => f.consumer === "web-checkout");
    expect(finding?.status).toBe("broken");
    expect(finding?.message).toContain("CONTRACT_BROKEN");
    expect(finding?.failedInteractions).toEqual([
      { description: "a request to create an order", error: "expected status 201, got 400" },
    ]);
    expect(report.brokenCount).toBe(1);
  });

  it("leaves partially verified interactions unverified by name", () => {
    const input = bundle();
    input.verifications[0].results = input.verifications[0].results.slice(0, 1);
    const report = evaluateContracts(input);
    const finding = report.findings.find((f) => f.consumer === "web-checkout");
    expect(finding?.status).toBe("unverified");
    expect(finding?.passedInteractions).toEqual(["a request for an order"]);
    expect(finding?.unverifiedInteractions).toEqual(["a request to create an order"]);
  });

  it("names extra results without failing, and orphaned verifications without gating", () => {
    const input = bundle();
    input.verifications[1].results.push({ description: "a health check", success: true });
    input.verifications.push({
      consumer: "retired-consumer",
      consumerVersion: "0.9.0",
      providerVersion: "2.0.0",
      results: [{ description: "a request for an order", success: false }],
    });
    const report = evaluateContracts(input);
    expect(report.verdict).toBe("pass");
    expect(report.findings.find((f) => f.consumer === "mobile-app")?.extraResults).toEqual([
      "a health check",
    ]);
    expect(report.orphanedVerifications).toEqual(["retired-consumer@0.9.0 vs provider 2.0.0"]);
  });

  it("scopes gating to deployed consumer versions and names the rest", () => {
    const input = bundle();
    input.verifications = input.verifications.slice(0, 1);
    const report = evaluateContracts(input, {
      deployedConsumers: [{ consumer: "web-checkout", consumerVersion: "1.4.0" }],
    });
    expect(report.verdict).toBe("pass");
    expect(report.notDeployedCount).toBe(1);
    expect(report.findings.find((f) => f.consumer === "mobile-app")?.status).toBe(
      "not-deployed",
    );
  });

  it("fails a deployed consumer version whose contract was never supplied", () => {
    const report = evaluateContracts(bundle(), {
      deployedConsumers: [
        { consumer: "web-checkout", consumerVersion: "1.4.0" },
        { consumer: "mobile-app", consumerVersion: "3.1.0" },
        { consumer: "partner-portal", consumerVersion: "0.3.0" },
      ],
    });
    expect(report.verdict).toBe("fail");
    const finding = report.findings.find((f) => f.consumer === "partner-portal");
    expect(finding?.status).toBe("unverified");
    expect(finding?.message).toContain("no contract was supplied");
  });

  it("fails an empty bundle instead of reporting a vacuous can-deploy", () => {
    const report = evaluateContracts(bundle({ contracts: [], verifications: [] }));
    expect(report.verdict).toBe("fail");
    expect(report.canDeploy).toBe(false);
    expect(report.reasons[0]).toContain("empty bundle");
  });
});

describe("contract waivers", () => {
  const broken = (): ContractBundle => {
    const input = bundle();
    input.verifications[0].results[1].success = false;
    return input;
  };

  it("excuses a named consumer until expiry, exactly at expiry it gates again", () => {
    const waivers = [
      {
        consumer: "web-checkout",
        consumerVersion: "1.4.0",
        reason: "consumer ships fix in 1.4.1",
        expiresAt: "2027-02-01T00:00:00Z",
      },
    ];
    const before = evaluateContracts(broken(), { waivers, now: "2027-01-31T23:59:59Z" });
    expect(before.verdict).toBe("pass");
    expect(before.waivedCount).toBe(1);
    expect(before.findings[0].waiverReason).toBe("consumer ships fix in 1.4.1");

    const at = evaluateContracts(broken(), { waivers, now: "2027-02-01T00:00:00Z" });
    expect(at.verdict).toBe("fail");
    expect(at.findings[0].status).toBe("broken");
    expect(at.expiredWaivers).toEqual(["web-checkout@1.4.0"]);
    expect(at.staleWaivers).toEqual([]);
  });

  it("requires a clock to judge waiver expiry, fail-closed", () => {
    expect(() =>
      evaluateContracts(broken(), {
        waivers: [{ consumer: "web-checkout", reason: "r", expiresAt: "2027-02-01T00:00:00Z" }],
      }),
    ).toThrow(/require options\.now/);
  });

  it("names a waiver that excused nothing as stale, and a version-scoped waiver misses other versions", () => {
    const report = evaluateContracts(bundle(), {
      waivers: [
        {
          consumer: "web-checkout",
          consumerVersion: "9.9.9",
          reason: "wrong version",
          expiresAt: "2027-02-01T00:00:00Z",
        },
      ],
      now: "2027-01-15T00:00:00Z",
    });
    expect(report.verdict).toBe("pass");
    expect(report.staleWaivers).toEqual(["web-checkout@9.9.9"]);
  });
});

describe("contract ingestion validation", () => {
  it("rejects malformed bundles fail-closed", () => {
    expect(() => parseContractBundle(null)).toThrow(/must be an object/);
    expect(() => parseContractBundle({ ...bundle(), surprise: true })).toThrow(/unknown key/);
    const dupInteraction = bundle();
    dupInteraction.contracts[0].interactions.push({ description: "a request for an order" });
    expect(() => parseContractBundle(dupInteraction)).toThrow(/declares interaction twice/);
    const dupContract = bundle();
    dupContract.contracts.push(dupContract.contracts[0]);
    expect(() => parseContractBundle(dupContract)).toThrow(/duplicate contract/);
    const dupVerification = bundle();
    dupVerification.verifications.push(dupVerification.verifications[0]);
    expect(() => parseContractBundle(dupVerification)).toThrow(/duplicate verification/);
    const emptyInteractions = bundle();
    emptyInteractions.contracts[0].interactions = [];
    expect(() => parseContractBundle(emptyInteractions)).toThrow(/non-empty array/);
    const badSuccess = bundle() as unknown as { verifications: { results: unknown[] }[] };
    badSuccess.verifications[0].results[0] = { description: "x", success: "yes" };
    expect(() => parseContractBundle(badSuccess)).toThrow(/must be a boolean/);
  });
});

describe("affected consumer selection", () => {
  it("selects only consumers exercising the touched interactions", () => {
    const contracts = bundle().contracts;
    expect(
      selectAffectedConsumers(contracts, { descriptions: ["a request to create an order"] }),
    ).toEqual([
      {
        consumer: "web-checkout",
        consumerVersion: "1.4.0",
        matchedInteractions: ["a request to create an order"],
      },
    ]);
    const byRoute = selectAffectedConsumers(contracts, {
      routes: [{ method: "get", path: "/orders/1" }],
    });
    expect(byRoute.map((entry) => entry.consumer)).toEqual(["web-checkout", "mobile-app"]);
    expect(selectAffectedConsumers(contracts, {})).toEqual([]);
    expect(
      selectAffectedConsumers(contracts, { routes: [{ method: "DELETE", path: "/orders/1" }] }),
    ).toEqual([]);
  });
});

describe("contract report rendering", () => {
  it("renders JSON, Markdown, and JUnit with reconciling counts", () => {
    const input = bundle();
    input.verifications[0].results[1].success = false;
    input.verifications = input.verifications.slice(0, 1);
    const report = evaluateContracts(input, {
      waivers: [
        { consumer: "mobile-app", reason: "mobile ships weekly", expiresAt: "2027-02-01T00:00:00Z" },
      ],
      now: "2027-01-15T00:00:00Z",
    });
    expect(report.verdict).toBe("fail");
    expect(JSON.parse(renderContractJson(report)).canDeploy).toBe(false);
    const markdown = renderContractMarkdown(report);
    expect(markdown).toContain("CONTRACT_BROKEN");
    expect(markdown).toContain("can deploy: no");
    const junit = renderContractJunitXml(report, {
      suite: "qa",
      generatedAt: "2027-01-15T00:00:00Z",
    });
    // 2 findings + global case; failures = broken finding + global; skipped = waived.
    expect(junit).toContain('tests="3" failures="2" skipped="1"');
    expect(junit).toContain('type="CONTRACT_BROKEN"');
    expect(junit).toContain("<skipped");
    expect(junit).toContain('name="canDeploy" value="false"');
  });

  it("escapes XML in consumer names and failure text", () => {
    const input = bundle();
    input.contracts[0].consumer = 'web<&"checkout';
    input.verifications[0].consumer = 'web<&"checkout';
    input.verifications[0].results[0] = {
      description: "a request for an order",
      success: false,
      error: "expected <total> & got none",
    };
    const report = evaluateContracts(input);
    const junit = renderContractJunitXml(report, {
      suite: "qa",
      generatedAt: "2027-01-15T00:00:00Z",
    });
    expect(junit).toContain("web&lt;&amp;&quot;checkout");
    expect(junit).not.toContain('web<&"checkout');
    expect(renderContractMarkdown(report)).toContain("expected <total> & got none");
  });
});
