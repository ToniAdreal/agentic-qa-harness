export {
  analyzeRuns,
  gateExitCode,
  type FlakeAnalysis,
  type FlakeOptions,
  type FlakeVerdict,
  type TestFlakeStats,
  type TestRunResult,
  type TestStatus,
} from "./flake.js";
export {
  generateCandidateCases,
  generateCases,
  validateCandidateCases,
  type CandidateCase,
  type CandidateKind,
  type GenerateCasesOptions,
  type GenerateOptions,
  type LlmCaseGenerator,
  type PageSnapshot,
  type RejectedCase,
  type SnapshotElement,
  type ValidationResult,
} from "./generate.js";
export { parsePlaywrightJsonReport } from "./playwrightJson.js";
export { renderFlakeReportJson, renderFlakeReportMarkdown, type ReportMeta } from "./report.js";
export { snapshotFromAriaTree, type AriaNode } from "./snapshot.js";
export {
  addQuarantine,
  confirmRelease,
  createQuarantineLedger,
  evaluateQuarantineGovernance,
  parseQuarantineLedger,
  quarantineGateExitCode,
  serializeQuarantineLedger,
  type AddQuarantineInput,
  type GovernanceOptions,
  type GovernanceReport,
  type QuarantineEntry,
  type QuarantineLedger,
  type QuarantineStatus,
  type ReleaseProposal,
} from "./quarantine.js";
export {
  aggregateShardReports,
  historicalDurations,
  planShards,
  type MergedShardReport,
  type PlannedShard,
  type ShardConflict,
  type ShardPlan,
  type ShardSummary,
  type ShardTestInput,
} from "./shard.js";
export {
  buildImpactIndex,
  isConfigFile,
  normalizePath,
  selectAffectedTests,
  type FallbackReason,
  type ImpactIndex,
  type ImpactIndexOptions,
  type ImpactSelection,
  type SelectedTest,
  type SelectionReason,
  type SelectOptions,
  type SourceFile,
} from "./impact.js";
export {
  escapeXmlAttr,
  escapeXmlText,
  renderFlakeJunitXml,
  renderMergedShardJunitXml,
  sanitizeXmlChars,
  type FlakeJunitOptions,
} from "./junit.js";
export {
  evaluateFlakeBudget,
  flakeBudgetGateExitCode,
  parseFlakeBudgetPolicy,
  type FlakeBudgetCheck,
  type FlakeBudgetCheckName,
  type FlakeBudgetPolicy,
  type FlakeBudgetReport,
} from "./flakeBudget.js";
