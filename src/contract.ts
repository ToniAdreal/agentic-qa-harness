import { escapeXmlAttr, escapeXmlText } from "./junit.js";
import type { ReportMeta } from "./report.js";

/**
 * Consumer-driven contract gate: unit tests prove the provider works
 * in isolation, not that it still satisfies what deployed consumers
 * actually call. This gate judges caller-recorded consumer contracts
 * and provider verification results — the shape a Pact-style broker
 * already holds — and answers the can-i-deploy question for one
 * provider version. The harness runs no broker and sends no requests;
 * the caller hands in the recorded contracts and results.
 *
 * Definitions (pinned by test/contract.test.ts):
 * - A contract is one consumer version's expectations of the provider:
 *   a non-empty list of interactions, each named by a unique
 *   description, optionally carrying the request method/path it makes.
 * - A verification is the provider's recorded result against one
 *   contract: consumer + consumer version + provider version, with a
 *   pass/fail result per interaction description.
 * - Compatibility is exact-version: a contract counts as verified
 *   only by a verification recorded against the provider version
 *   being gated. A verification against an older provider version is
 *   named stale and does not carry forward — yesterday's green run
 *   says nothing about today's build.
 * - Missing verification is CONTRACT_UNVERIFIED and fails the gate,
 *   never counted as a pass. A verification that covers only some
 *   interactions leaves the rest unverified by name. A failed
 *   interaction is CONTRACT_BROKEN, named per interaction: a provider
 *   change that breaks a deployed consumer's contract blocks deploy.
 * - Results for interactions the contract does not declare are named
 *   as extra and do not fail the gate (the provider verified more
 *   than this consumer version asked for), but they are never
 *   silently dropped. Verifications for contracts not in the bundle
 *   are named as orphaned.
 * - `deployedConsumers`, when supplied, scopes the gate to the
 *   consumer versions actually in use: contracts outside that set
 *   are named as not-deployed and do not gate, and a deployed
 *   consumer version with no contract in the bundle is
 *   CONTRACT_UNVERIFIED — the gate cannot prove compatibility it
 *   was never shown. Without the option, every contract gates.
 * - A waiver excuses one consumer's unverified/broken contract, by
 *   name, with a reason and an expiry; `consumerVersion` narrows it
 *   to one version. At or past `expiresAt` the waiver stops applying
 *   and the contract gates again, named as expired. Judging expiry
 *   needs a clock, so waivers require `options.now` — fail-closed,
 *   never guessed. A waiver matching no failing contract is named
 *   stale, never silently kept.
 * - Zero contracts fails by name: an empty bundle must not report a
 *   vacuous can-deploy.
 * - Malformed records (empty names, duplicate interaction
 *   descriptions, duplicate contracts or verifications for the same
 *   versions, results naming an interaction twice, unknown keys) are
 *   rejected fail-closed.
 *
 * `selectAffectedConsumers` is the impact-analysis seam: given the
 * interactions a provider change touches (by description, or by
 * request method/path), it names only the consumers whose contracts
 * exercise them, so re-verification can be scoped instead of
 * re-running every consumer.
 *
 * The gate judges recorded results; it cannot tell whether a
 * contract describes what the consumer really sends, only whether
 * the provider was verified against it. Waivers are team policy.
 */

export interface ContractInteraction {
  /** Unique within the contract, e.g. "a request for an order". */
  description: string;
  /** Request the consumer makes, when the contract records one. */
  method?: string;
  path?: string;
}

export interface ConsumerContract {
  consumer: string;
  consumerVersion: string;
  interactions: ContractInteraction[];
}

export interface InteractionResult {
  description: string;
  success: boolean;
  /** Provider-side failure detail, when the verifier recorded one. */
  error?: string;
}

export interface ProviderVerification {
  consumer: string;
  consumerVersion: string;
  providerVersion: string;
  results: InteractionResult[];
}

export interface ContractBundle {
  provider: string;
  /** The provider version being gated (the can-i-deploy candidate). */
  providerVersion: string;
  contracts: ConsumerContract[];
  verifications: ProviderVerification[];
}

export interface ContractWaiver {
  consumer: string;
  /** When set, only this consumer version is excused. */
  consumerVersion?: string;
  reason: string;
  /** ISO timestamp; at or past this instant the waiver stops applying. */
  expiresAt: string;
}

export interface DeployedConsumer {
  consumer: string;
  consumerVersion: string;
}

export interface EvaluateContractOptions {
  /** Required when waivers are supplied. */
  now?: string;
  waivers?: ContractWaiver[];
  /** Consumer versions in use; scopes which contracts gate. */
  deployedConsumers?: DeployedConsumer[];
}

export type ContractStatus =
  | "verified"
  | "broken"
  | "unverified"
  | "waived"
  | "not-deployed";

export interface ContractFinding {
  consumer: string;
  consumerVersion: string;
  status: ContractStatus;
  /** Interactions the provider verified successfully. */
  passedInteractions: string[];
  /** Interactions verified and failed, with recorded error detail. */
  failedInteractions: { description: string; error?: string }[];
  /** Interactions with no result against the gated provider version. */
  unverifiedInteractions: string[];
  /** Results naming interactions this contract does not declare. */
  extraResults: string[];
  /** Provider versions with a verification that is not the gated one. */
  staleVerificationVersions: string[];
  /** Waiver reason when status is waived. */
  waiverReason?: string;
  message: string;
}

export interface ContractReport {
  provider: string;
  providerVersion: string;
  verdict: "pass" | "fail";
  /** True only when every gating contract is verified or waived. */
  canDeploy: boolean;
  contractsEvaluated: number;
  verifiedCount: number;
  brokenCount: number;
  unverifiedCount: number;
  waivedCount: number;
  notDeployedCount: number;
  findings: ContractFinding[];
  /** Verifications naming a consumer version with no contract. */
  orphanedVerifications: string[];
  /** Waivers that excused nothing, by label. */
  staleWaivers: string[];
  /** Waivers past expiry that no longer excuse, by label. */
  expiredWaivers: string[];
  reasons: string[];
}

const BUNDLE_KEYS = new Set(["provider", "providerVersion", "contracts", "verifications"]);
const CONTRACT_KEYS = new Set(["consumer", "consumerVersion", "interactions"]);
const INTERACTION_KEYS = new Set(["description", "method", "path"]);
const VERIFICATION_KEYS = new Set(["consumer", "consumerVersion", "providerVersion", "results"]);
const RESULT_KEYS = new Set(["description", "success", "error"]);
const WAIVER_KEYS = new Set(["consumer", "consumerVersion", "reason", "expiresAt"]);
const DEPLOYED_KEYS = new Set(["consumer", "consumerVersion"]);
const OPTION_KEYS = new Set(["now", "waivers", "deployedConsumers"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkKeys(record: Record<string, unknown>, allowed: Set<string>, what: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw new Error(`${what} has unknown key: ${key}`);
  }
}

function requireName(value: unknown, what: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${what} must be a non-empty string`);
  }
  return value;
}

function contractKey(consumer: string, consumerVersion: string): string {
  return `${consumer}@${consumerVersion}`;
}

function parseInteraction(raw: unknown, what: string): ContractInteraction {
  if (!isRecord(raw)) throw new Error(`${what} must be an object`);
  checkKeys(raw, INTERACTION_KEYS, what);
  const interaction: ContractInteraction = {
    description: requireName(raw.description, `${what}.description`),
  };
  if (raw.method !== undefined) interaction.method = requireName(raw.method, `${what}.method`);
  if (raw.path !== undefined) interaction.path = requireName(raw.path, `${what}.path`);
  return interaction;
}

function parseContract(raw: unknown, index: number): ConsumerContract {
  const what = `contracts[${index}]`;
  if (!isRecord(raw)) throw new Error(`${what} must be an object`);
  checkKeys(raw, CONTRACT_KEYS, what);
  const consumer = requireName(raw.consumer, `${what}.consumer`);
  const consumerVersion = requireName(raw.consumerVersion, `${what}.consumerVersion`);
  if (!Array.isArray(raw.interactions) || raw.interactions.length === 0) {
    throw new Error(`${what}.interactions must be a non-empty array`);
  }
  const interactions = raw.interactions.map((entry, i) =>
    parseInteraction(entry, `${what}.interactions[${i}]`),
  );
  const seen = new Set<string>();
  for (const interaction of interactions) {
    if (seen.has(interaction.description)) {
      throw new Error(
        `${what} declares interaction twice: ${interaction.description}`,
      );
    }
    seen.add(interaction.description);
  }
  return { consumer, consumerVersion, interactions };
}

function parseVerification(raw: unknown, index: number): ProviderVerification {
  const what = `verifications[${index}]`;
  if (!isRecord(raw)) throw new Error(`${what} must be an object`);
  checkKeys(raw, VERIFICATION_KEYS, what);
  const consumer = requireName(raw.consumer, `${what}.consumer`);
  const consumerVersion = requireName(raw.consumerVersion, `${what}.consumerVersion`);
  const providerVersion = requireName(raw.providerVersion, `${what}.providerVersion`);
  if (!Array.isArray(raw.results)) throw new Error(`${what}.results must be an array`);
  const results: InteractionResult[] = raw.results.map((entry, i) => {
    const at = `${what}.results[${i}]`;
    if (!isRecord(entry)) throw new Error(`${at} must be an object`);
    checkKeys(entry, RESULT_KEYS, at);
    if (typeof entry.success !== "boolean") throw new Error(`${at}.success must be a boolean`);
    const result: InteractionResult = {
      description: requireName(entry.description, `${at}.description`),
      success: entry.success,
    };
    if (entry.error !== undefined) result.error = requireName(entry.error, `${at}.error`);
    return result;
  });
  const seen = new Set<string>();
  for (const result of results) {
    if (seen.has(result.description)) {
      throw new Error(`${what} reports interaction twice: ${result.description}`);
    }
    seen.add(result.description);
  }
  return { consumer, consumerVersion, providerVersion, results };
}

/** Validate a caller-supplied contract bundle, fail-closed. */
export function parseContractBundle(raw: unknown): ContractBundle {
  if (!isRecord(raw)) throw new Error("contract bundle must be an object");
  checkKeys(raw, BUNDLE_KEYS, "contract bundle");
  const provider = requireName(raw.provider, "provider");
  const providerVersion = requireName(raw.providerVersion, "providerVersion");
  if (!Array.isArray(raw.contracts)) throw new Error("contracts must be an array");
  if (!Array.isArray(raw.verifications)) throw new Error("verifications must be an array");
  const contracts = raw.contracts.map((entry, i) => parseContract(entry, i));
  const contractKeys = new Set<string>();
  for (const contract of contracts) {
    const key = contractKey(contract.consumer, contract.consumerVersion);
    if (contractKeys.has(key)) throw new Error(`duplicate contract for ${key}`);
    contractKeys.add(key);
  }
  const verifications = raw.verifications.map((entry, i) => parseVerification(entry, i));
  const verificationKeys = new Set<string>();
  for (const verification of verifications) {
    const key = `${contractKey(verification.consumer, verification.consumerVersion)} vs provider ${verification.providerVersion}`;
    if (verificationKeys.has(key)) throw new Error(`duplicate verification for ${key}`);
    verificationKeys.add(key);
  }
  return { provider, providerVersion, contracts, verifications };
}

function parseWaivers(raw: unknown): ContractWaiver[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error("waivers must be an array");
  return raw.map((entry, i) => {
    const what = `waivers[${i}]`;
    if (!isRecord(entry)) throw new Error(`${what} must be an object`);
    checkKeys(entry, WAIVER_KEYS, what);
    const waiver: ContractWaiver = {
      consumer: requireName(entry.consumer, `${what}.consumer`),
      reason: requireName(entry.reason, `${what}.reason`),
      expiresAt: requireName(entry.expiresAt, `${what}.expiresAt`),
    };
    if (entry.consumerVersion !== undefined) {
      waiver.consumerVersion = requireName(entry.consumerVersion, `${what}.consumerVersion`);
    }
    if (Number.isNaN(new Date(waiver.expiresAt).getTime())) {
      throw new Error(`${what}.expiresAt is not a valid timestamp: ${waiver.expiresAt}`);
    }
    return waiver;
  });
}

function parseDeployed(raw: unknown): DeployedConsumer[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error("deployedConsumers must be an array");
  const deployed = raw.map((entry, i) => {
    const what = `deployedConsumers[${i}]`;
    if (!isRecord(entry)) throw new Error(`${what} must be an object`);
    checkKeys(entry, DEPLOYED_KEYS, what);
    return {
      consumer: requireName(entry.consumer, `${what}.consumer`),
      consumerVersion: requireName(entry.consumerVersion, `${what}.consumerVersion`),
    };
  });
  const seen = new Set<string>();
  for (const entry of deployed) {
    const key = contractKey(entry.consumer, entry.consumerVersion);
    if (seen.has(key)) throw new Error(`duplicate deployed consumer: ${key}`);
    seen.add(key);
  }
  return deployed;
}

function waiverLabel(waiver: ContractWaiver): string {
  return waiver.consumerVersion === undefined
    ? waiver.consumer
    : contractKey(waiver.consumer, waiver.consumerVersion);
}

export function evaluateContracts(
  bundle: ContractBundle,
  options: EvaluateContractOptions = {},
): ContractReport {
  const parsed = parseContractBundle(bundle);
  if (!options || typeof options !== "object" || Array.isArray(options)) throw new Error("contract options must be an object");
  checkKeys(options as Record<string, unknown>, OPTION_KEYS, "contract options");
  const waivers = parseWaivers(options.waivers);
  const deployed = parseDeployed(options.deployedConsumers);
  let nowMs: number | undefined;
  if (waivers.length > 0) {
    if (options.now === undefined) {
      throw new Error("contract waivers require options.now to judge expiry");
    }
    nowMs = new Date(options.now).getTime();
    if (Number.isNaN(nowMs)) throw new Error(`options.now is not a valid timestamp: ${options.now}`);
  }

  const deployedKeys =
    deployed === undefined
      ? undefined
      : new Set(deployed.map((entry) => contractKey(entry.consumer, entry.consumerVersion)));
  const contractByKey = new Map(
    parsed.contracts.map((contract) => [
      contractKey(contract.consumer, contract.consumerVersion),
      contract,
    ]),
  );

  const orphanedVerifications: string[] = [];
  const verificationsByContract = new Map<string, ProviderVerification[]>();
  for (const verification of parsed.verifications) {
    const key = contractKey(verification.consumer, verification.consumerVersion);
    if (!contractByKey.has(key)) {
      orphanedVerifications.push(`${key} vs provider ${verification.providerVersion}`);
      continue;
    }
    const list = verificationsByContract.get(key) ?? [];
    list.push(verification);
    verificationsByContract.set(key, list);
  }

  const findings: ContractFinding[] = [];
  const reasons: string[] = [];
  const usedWaivers = new Set<number>();
  const expiredWaivers: string[] = [];

  const judge = (
    consumer: string,
    consumerVersion: string,
    contract: ConsumerContract | undefined,
  ): void => {
    const key = contractKey(consumer, consumerVersion);
    const gating = deployedKeys === undefined || deployedKeys.has(key);
    const interactions = contract?.interactions ?? [];
    const declared = new Set(interactions.map((interaction) => interaction.description));
    const verifications = verificationsByContract.get(key) ?? [];
    const current = verifications.find(
      (verification) => verification.providerVersion === parsed.providerVersion,
    );
    const staleVerificationVersions = verifications
      .filter((verification) => verification.providerVersion !== parsed.providerVersion)
      .map((verification) => verification.providerVersion)
      .sort();

    const passedInteractions: string[] = [];
    const failedInteractions: { description: string; error?: string }[] = [];
    const extraResults: string[] = [];
    const resulted = new Set<string>();
    for (const result of current?.results ?? []) {
      if (!declared.has(result.description)) {
        extraResults.push(result.description);
        continue;
      }
      resulted.add(result.description);
      if (result.success) passedInteractions.push(result.description);
      else {
        const failed: { description: string; error?: string } = {
          description: result.description,
        };
        if (result.error !== undefined) failed.error = result.error;
        failedInteractions.push(failed);
      }
    }
    const unverifiedInteractions = interactions
      .map((interaction) => interaction.description)
      .filter((description) => !resulted.has(description));

    let status: ContractStatus;
    let message: string;
    if (!gating) {
      status = "not-deployed";
      message = `${key} is not in the deployed set; named, not gating`;
    } else if (contract === undefined) {
      status = "unverified";
      message = `CONTRACT_UNVERIFIED ${key} is deployed but no contract was supplied`;
    } else if (failedInteractions.length > 0) {
      status = "broken";
      message =
        `CONTRACT_BROKEN ${key} against provider ${parsed.providerVersion}: ` +
        failedInteractions.map((failed) => failed.description).join(", ");
    } else if (unverifiedInteractions.length > 0) {
      status = "unverified";
      message =
        `CONTRACT_UNVERIFIED ${key} against provider ${parsed.providerVersion}: ` +
        `no result for ${unverifiedInteractions.join(", ")}` +
        (staleVerificationVersions.length > 0
          ? ` (verification exists only for provider ${staleVerificationVersions.join(", ")})`
          : "");
    } else {
      status = "verified";
      message = `${key} verified against provider ${parsed.providerVersion} (${passedInteractions.length} interactions)`;
    }

    let waiverReason: string | undefined;
    if (status === "broken" || status === "unverified") {
      const matching = waivers
        .map((waiver, index) => ({ waiver, index }))
        .filter(
          ({ waiver }) =>
            waiver.consumer === consumer &&
            (waiver.consumerVersion === undefined || waiver.consumerVersion === consumerVersion),
        );
      const live = matching.find(
        ({ waiver }) => nowMs !== undefined && nowMs < new Date(waiver.expiresAt).getTime(),
      );
      const index = (live ?? matching[0])?.index ?? -1;
      if (index >= 0) {
        const waiver = waivers[index];
        if (nowMs !== undefined && nowMs < new Date(waiver.expiresAt).getTime()) {
          usedWaivers.add(index);
          waiverReason = waiver.reason;
          message = `${message}; waived: ${waiver.reason} (expires ${waiver.expiresAt})`;
          status = "waived";
        } else if (!expiredWaivers.includes(waiverLabel(waiver))) {
          expiredWaivers.push(waiverLabel(waiver));
          message = `${message}; waiver for ${waiverLabel(waiver)} expired at ${waiver.expiresAt}`;
        }
      }
    }

    const finding: ContractFinding = {
      consumer,
      consumerVersion,
      status,
      passedInteractions,
      failedInteractions,
      unverifiedInteractions,
      extraResults,
      staleVerificationVersions,
      message,
    };
    if (waiverReason !== undefined) finding.waiverReason = waiverReason;
    findings.push(finding);
    if (status === "broken" || status === "unverified") reasons.push(message);
  };

  for (const contract of parsed.contracts) {
    judge(contract.consumer, contract.consumerVersion, contract);
  }
  if (deployed !== undefined) {
    for (const entry of deployed) {
      const key = contractKey(entry.consumer, entry.consumerVersion);
      if (!contractByKey.has(key)) judge(entry.consumer, entry.consumerVersion, undefined);
    }
  }

  if (parsed.contracts.length === 0 && (deployed === undefined || deployed.length === 0)) {
    reasons.push("no consumer contracts supplied; an empty bundle does not prove can-deploy");
  }

  const staleWaivers = waivers
    .filter((_, index) => !usedWaivers.has(index))
    .map(waiverLabel)
    .filter((label) => !expiredWaivers.includes(label));

  const count = (status: ContractStatus): number =>
    findings.filter((finding) => finding.status === status).length;
  const verdict = reasons.length === 0 ? "pass" : "fail";
  return {
    provider: parsed.provider,
    providerVersion: parsed.providerVersion,
    verdict,
    canDeploy: verdict === "pass",
    contractsEvaluated: findings.length,
    verifiedCount: count("verified"),
    brokenCount: count("broken"),
    unverifiedCount: count("unverified"),
    waivedCount: count("waived"),
    notDeployedCount: count("not-deployed"),
    findings,
    orphanedVerifications: orphanedVerifications.sort(),
    staleWaivers,
    expiredWaivers,
    reasons,
  };
}

export function contractGateExitCode(report: ContractReport): number {
  return report.verdict === "pass" ? 0 : 1;
}

export interface AffectedConsumerQuery {
  /** Interaction descriptions the provider change touches. */
  descriptions?: string[];
  /** Request routes the change touches; method match is case-insensitive. */
  routes?: { method: string; path: string }[];
}

export interface AffectedConsumer {
  consumer: string;
  consumerVersion: string;
  /** Interaction descriptions that matched the query. */
  matchedInteractions: string[];
}

/**
 * Impact seam: which consumer contracts exercise the touched
 * interactions, so only those need re-verification after a provider
 * change. An empty query matches nothing — scoping is the caller's
 * explicit statement of what changed, never assumed to be everything.
 */
export function selectAffectedConsumers(
  contracts: ConsumerContract[],
  query: AffectedConsumerQuery,
): AffectedConsumer[] {
  if (!Array.isArray(contracts)) throw new Error("contracts must be an array");
  if (!query || typeof query !== "object" || Array.isArray(query)) throw new Error("affected-consumer query must be an object");
  checkKeys(query as Record<string, unknown>, new Set(["descriptions", "routes"]), "query");
  const descriptions = new Set(
    (query.descriptions ?? []).map((entry, i) => requireName(entry, `descriptions[${i}]`)),
  );
  const routes = (query.routes ?? []).map((route, i) => {
    if (!isRecord(route)) throw new Error(`routes[${i}] must be an object`);
    checkKeys(route, new Set(["method", "path"]), `routes[${i}]`);
    return {
      method: requireName(route.method, `routes[${i}].method`).toUpperCase(),
      path: requireName(route.path, `routes[${i}].path`),
    };
  });
  const affected: AffectedConsumer[] = [];
  contracts.forEach((raw, index) => {
    const contract = parseContract(raw, index);
    const matchedInteractions = contract.interactions
      .filter(
        (interaction) =>
          descriptions.has(interaction.description) ||
          (interaction.method !== undefined &&
            interaction.path !== undefined &&
            routes.some(
              (route) =>
                route.method === (interaction.method as string).toUpperCase() &&
                route.path === interaction.path,
            )),
      )
      .map((interaction) => interaction.description);
    if (matchedInteractions.length > 0) {
      affected.push({
        consumer: contract.consumer,
        consumerVersion: contract.consumerVersion,
        matchedInteractions,
      });
    }
  });
  return affected;
}

export function renderContractJson(report: ContractReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

export function renderContractMarkdown(report: ContractReport): string {
  const lines: string[] = [
    `# Contract gate: ${report.verdict}`,
    "",
    `Provider ${report.provider} ${report.providerVersion} can deploy: ${report.canDeploy ? "yes" : "no"} ` +
      `(${report.verifiedCount} verified, ${report.brokenCount} broken, ` +
      `${report.unverifiedCount} unverified, ${report.waivedCount} waived, ` +
      `${report.notDeployedCount} not deployed).`,
    "",
  ];
  for (const finding of report.findings) {
    lines.push(`- ${finding.status}: ${finding.message}`);
    for (const failed of finding.failedInteractions) {
      if (failed.error !== undefined) {
        lines.push(`  - failed: ${failed.description} — ${failed.error}`);
      }
    }
    if (finding.extraResults.length > 0) {
      lines.push(`  - extra results not in contract: ${finding.extraResults.join(", ")}`);
    }
  }
  for (const orphan of report.orphanedVerifications) {
    lines.push(`- orphaned verification: ${orphan}`);
  }
  for (const stale of report.staleWaivers) {
    lines.push(`- stale waiver (excused nothing): ${stale}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * JUnit export: one testcase per contract finding plus one global
 * can-deploy case, so counts reconcile with the JSON report
 * (tests = findings.length + 1, failures = broken + unverified
 * findings + the global case when the gate fails, skipped = waived
 * + not-deployed findings). Waived and not-deployed contracts are
 * <skipped> with the reason named, never silently passed.
 */
export function renderContractJunitXml(report: ContractReport, meta: ReportMeta): string {
  if (!meta || typeof meta.suite !== "string" || meta.suite.trim().length === 0) {
    throw new Error("junit export requires a non-empty suite name");
  }
  const timestamp = new Date(meta.generatedAt);
  if (typeof meta.generatedAt !== "string" || Number.isNaN(timestamp.getTime())) {
    throw new Error(`junit export requires a valid generatedAt timestamp: ${String(meta.generatedAt)}`);
  }
  if (!report || !Array.isArray(report.findings)) {
    throw new Error("renderContractJunitXml requires a contract report with a findings array");
  }
  const suite = `${meta.suite} contract`;
  const cases = report.findings.map((finding) => {
    const name = `${finding.consumer}@${finding.consumerVersion} vs ${report.provider} ${report.providerVersion}`;
    const properties =
      `      <properties>\n` +
      `        <property name="consumer" value="${escapeXmlAttr(finding.consumer)}"/>\n` +
      `        <property name="consumerVersion" value="${escapeXmlAttr(finding.consumerVersion)}"/>\n` +
      `        <property name="status" value="${escapeXmlAttr(finding.status)}"/>\n` +
      `      </properties>\n`;
    const open = `    <testcase classname="${escapeXmlAttr(suite)}" name="${escapeXmlAttr(name)}">\n${properties}`;
    if (finding.status === "broken" || finding.status === "unverified") {
      const type = finding.status === "broken" ? "CONTRACT_BROKEN" : "CONTRACT_UNVERIFIED";
      return (
        `${open}      <failure message="${escapeXmlAttr(finding.message)}" type="${type}">` +
        `${escapeXmlText(finding.message)}</failure>\n    </testcase>`
      );
    }
    if (finding.status === "waived" || finding.status === "not-deployed") {
      return `${open}      <skipped message="${escapeXmlAttr(finding.message)}"/>\n    </testcase>`;
    }
    return `${open}    </testcase>`;
  });
  const globalName = `can-i-deploy ${report.provider} ${report.providerVersion}`;
  const globalCase =
    report.verdict === "pass"
      ? `    <testcase classname="${escapeXmlAttr(suite)}" name="${escapeXmlAttr(globalName)}"/>`
      : `    <testcase classname="${escapeXmlAttr(suite)}" name="${escapeXmlAttr(globalName)}">\n` +
        `      <failure message="${escapeXmlAttr(report.reasons.join("; "))}" type="contract-gate">` +
        `${escapeXmlText(report.reasons.join("\n"))}</failure>\n    </testcase>`;
  const allCases = [...cases, globalCase];
  const failures =
    report.findings.filter(
      (finding) => finding.status === "broken" || finding.status === "unverified",
    ).length + (report.verdict === "pass" ? 0 : 1);
  const skipped = report.findings.filter(
    (finding) => finding.status === "waived" || finding.status === "not-deployed",
  ).length;
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<testsuites tests="${allCases.length}" failures="${failures}" skipped="${skipped}">\n` +
    `  <testsuite name="${escapeXmlAttr(suite)}" tests="${allCases.length}" ` +
    `failures="${failures}" skipped="${skipped}" timestamp="${timestamp.toISOString()}">\n` +
    `    <properties>\n` +
    `      <property name="provider" value="${escapeXmlAttr(report.provider)}"/>\n` +
    `      <property name="providerVersion" value="${escapeXmlAttr(report.providerVersion)}"/>\n` +
    `      <property name="canDeploy" value="${report.canDeploy}"/>\n` +
    `    </properties>\n` +
    `${allCases.join("\n")}\n` +
    `  </testsuite>\n</testsuites>\n`
  );
}
