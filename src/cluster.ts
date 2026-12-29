import { createHash } from "node:crypto";
import type { TestRunResult } from "./flake.js";

/**
 * Failure clustering by normalized error signature, across runs and
 * shards (pinned by test/cluster.test.ts).
 *
 * The same root cause rarely produces byte-identical error text twice:
 * CI paths, line numbers, ports, timestamps, UUIDs, and durations all
 * move between runs. Clustering therefore groups failures by a
 * *normalized signature* — the error type and message skeleton with
 * volatile parts replaced by named placeholders — instead of by raw
 * text. A cluster is a triage hint, not root-cause proof: two
 * different bugs can share a skeleton, and one bug can produce two
 * skeletons. The report says so, and so does the README.
 *
 * Normalization rules (deterministic, applied in this order):
 * 1. ANSI escape sequences are stripped.
 * 2. Stack-frame lines (`at fn (path:line:col)`) and Playwright
 *    code-frame lines (`> 12 | ...`, `| ^^^`) are dropped; the
 *    message lines are the skeleton. An error that is *only* stack
 *    frames becomes the named "(no error message: stack-only)"
 *    cluster, qualified by its top frame's function name.
 * 3. URLs keep scheme, host, and route path; the port and query
 *    string are replaced (`http://localhost:<port>/orders?<query>`),
 *    so the same page on a different dev-server port still matches
 *    while different routes stay distinct.
 * 4. UUIDs -> <uuid>; ISO dates/times and clock times -> <timestamp>;
 *    epoch-millisecond integers (13 digits) -> <timestamp>.
 * 5. Windows paths (`C:\...`) and Unix paths with at least two
 *    segments or a file extension -> <path>, including any trailing
 *    `:line:col`. Single-segment routes (`/orders`) are not paths
 *    and are preserved.
 * 6. `0x...` addresses -> <addr>; long hex ids and short hex tokens
 *    mixing digits and a-f letters (git SHAs, request ids) -> <hex>.
 * 7. Host ports (`localhost:3000`, `127.0.0.1:8080`, `port 3000`)
 *    -> <port>; bare IPs -> <ip>.
 * 8. Durations (`30000ms`, `5s`, `2 minutes`) -> <duration>;
 *    `line 42` / `column 7` -> <line>/<col>; `pid 1234` -> <pid>.
 * 9. Whitespace is collapsed per line, empty lines dropped, lines
 *    joined with "\n". Other numbers are preserved on purpose:
 *    `expected 200, got 404` and `expected 201, got 500` are
 *    different failures and must not merge.
 *
 * Empty variants never merge with real errors and stay distinct by
 * name: missing (no error field), empty (""), whitespace-only, and
 * stack-only each get their own "(no error message: ...)" skeleton.
 *
 * The cluster id is `cluster-<first 12 hex of sha256(skeleton)>`, so
 * the same skeleton yields the same id in every run, shard, and
 * checkout — ids are safe to paste into an issue or a JUnit property.
 */

export type EmptyErrorKind = "missing" | "empty" | "whitespace-only" | "stack-only";

export interface ErrorSignature {
  /** `cluster-<sha256(skeleton)[:12]>` — stable across runs. */
  id: string;
  /** Normalized message skeleton (or the named empty-variant text). */
  skeleton: string;
  /** True when the failure carried no usable error message. */
  empty: boolean;
  /** Which empty variant, when `empty` is true. */
  emptyKind?: EmptyErrorKind;
}

export function clusterIdForSkeleton(skeleton: string): string {
  return `cluster-${createHash("sha256").update(skeleton, "utf8").digest("hex").slice(0, 12)}`;
}

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const STACK_FRAME_RE = /^\s*at\s+(?:async\s+)?.*\(.*\)\s*$/;
const STACK_FRAME_BARE_RE = /^\s*at\s+\S+:\d+:\d+\s*$/;
const CODE_FRAME_RE = /^\s*>?\s*\d+\s*\|/;
const CODE_FRAME_CARET_RE = /^\s*\|\s*\^+\s*$/;

function topFrameFunction(lines: string[]): string | undefined {
  for (const line of lines) {
    const match = line.match(/^\s*at\s+(?:async\s+)?([^\s(]+)\s*\(/);
    if (match?.[1] && match[1] !== "<anonymous>") return match[1];
  }
  return undefined;
}

/** Placeholder that shields a normalized URL from the path rules. */
const URL_SLOT = "\u0001";

function normalizeLine(line: string): string {
  const urls: string[] = [];
  let out = line.replace(/https?:\/\/[^\s'")\]]+/gi, (url) => {
    const normalized = url
      .replace(/^(https?:\/\/[^/:?#]+)(?::\d+)?/i, "$1:<port>")
      .replace(/\?[^#\s]*/, "?<query>");
    urls.push(normalized);
    return `${URL_SLOT}${urls.length - 1}${URL_SLOT}`;
  });
  out = out
    // UUIDs before hex, so their segments are not eaten piecemeal.
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    // ISO timestamps, plain dates, clock times, epoch milliseconds.
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, "<timestamp>")
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, "<timestamp>")
    .replace(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g, "<timestamp>")
    .replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<timestamp>")
    .replace(/\b1[0-9]{12}\b/g, "<timestamp>")
    // File paths: Windows first, then Unix (multi-segment or with an
    // extension), each swallowing a trailing :line:col.
    .replace(/[A-Za-z]:\\[^\s'")\]]+/g, "<path>")
    .replace(/(?:~|\.{1,2})?(?:\/[\w.@-]+)+\.[A-Za-z]{1,10}(?::\d+(?::\d+)?)?/g, "<path>")
    .replace(/(?:~|\.{1,2})?(?:\/[\w.@-]+){2,}\/?(?::\d+(?::\d+)?)?/g, "<path>")
    .replace(/(?:[\w.@-]+\/)+[\w.@-]+\.[A-Za-z]{1,10}(?::\d+(?::\d+)?)?/g, "<path>")
    // Memory addresses and hex ids (long, then short SHA-like tokens
    // that mix digits with a-f letters so plain words survive).
    .replace(/\b0x[0-9a-f]+\b/gi, "<addr>")
    .replace(/\b[0-9a-f]{16,}\b/gi, "<hex>")
    .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,15}\b/gi, "<hex>")
    // Host ports and IPs.
    .replace(/\b(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d{2,5}\b/g, "$1:<port>")
    .replace(/\bport\s+\d{2,5}\b/gi, "port <port>")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "<ip>")
    // Durations, line/column references, process ids.
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|milliseconds?|seconds?|secs?|minutes?|mins?|hours?)\b/gi, "<duration>")
    .replace(/\b\d+(?:\.\d+)?s\b/g, "<duration>")
    .replace(/\bline\s+\d+\b/gi, "line <line>")
    .replace(/\bcolumn\s+\d+\b/gi, "column <col>")
    .replace(/\b(?:pid|tid)\s*[:=]?\s*\d+\b/gi, (m) => `${m.split(/[\s:=]/)[0]} <pid>`)
    // A leftover :line:col suffix (path already gone or never there).
    .replace(/:\d+:\d+\b/g, ":<line>:<col>")
    .replace(/\s+/g, " ")
    .trim();
  return out.replace(new RegExp(`${URL_SLOT}(\\d+)${URL_SLOT}`, "g"), (_m, i: string) => urls[Number(i)] ?? "");
}

export function normalizeErrorSignature(error?: string | null): ErrorSignature {
  if (error === undefined || error === null) {
    const skeleton = "(no error message: missing)";
    return { id: clusterIdForSkeleton(skeleton), skeleton, empty: true, emptyKind: "missing" };
  }
  if (typeof error !== "string") {
    throw new Error(`error must be a string when present, got ${typeof error}`);
  }
  const stripped = error.replace(ANSI_RE, "");
  if (stripped.length === 0) {
    const skeleton = "(no error message: empty)";
    return { id: clusterIdForSkeleton(skeleton), skeleton, empty: true, emptyKind: "empty" };
  }
  if (stripped.trim().length === 0) {
    const skeleton = "(no error message: whitespace-only)";
    return { id: clusterIdForSkeleton(skeleton), skeleton, empty: true, emptyKind: "whitespace-only" };
  }
  const lines = stripped.split(/\r?\n/);
  const messageLines = lines.filter(
    (line) =>
      !STACK_FRAME_RE.test(line) &&
      !STACK_FRAME_BARE_RE.test(line) &&
      !CODE_FRAME_RE.test(line) &&
      !CODE_FRAME_CARET_RE.test(line),
  );
  const skeletonLines = messageLines
    .map(normalizeLine)
    .filter((line) => line.length > 0)
    // A stack header repeated after the message normalizes to the
    // same line twice; consecutive duplicates carry no signal.
    .filter((line, i, all) => i === 0 || line !== all[i - 1]);
  if (skeletonLines.length === 0) {
    const fn = topFrameFunction(lines);
    const skeleton = fn ? `(no error message: stack-only) at ${fn}` : "(no error message: stack-only)";
    return { id: clusterIdForSkeleton(skeleton), skeleton, empty: true, emptyKind: "stack-only" };
  }
  const skeleton = skeletonLines.join("\n");
  return { id: clusterIdForSkeleton(skeleton), skeleton, empty: false };
}

export type ClusterSourceKind = "run" | "shard" | "source";

export interface ClusterSource {
  /** Run or shard identifier, e.g. a report file name. Must be unique. */
  id: string;
  kind?: ClusterSourceKind;
  /** ISO timestamp of the run/shard, when known. Drives first-seen. */
  timestamp?: string;
  results: TestRunResult[];
}

export interface ClusterOptions {
  /**
   * Test ids currently quarantined (e.g. from analyzeRuns). Affected
   * tests in this set are named per cluster as `quarantineOverlap`.
   */
  quarantinedTestIds?: Iterable<string>;
}

export interface ClusterOccurrence {
  testId: string;
  title: string;
  sourceId: string;
  sourceKind: ClusterSourceKind;
  sourceIndex: number;
  timestamp?: string;
  clusterId: string;
}

export interface ClusterSeenAt {
  sourceId: string;
  sourceKind: ClusterSourceKind;
  sourceIndex: number;
  timestamp?: string;
}

export interface FailureCluster {
  id: string;
  /** Normalized error skeleton shared by every occurrence. */
  signature: string;
  empty: boolean;
  emptyKind?: EmptyErrorKind;
  /** Failure count in this cluster, across all sources. */
  size: number;
  affectedTestIds: string[];
  affectedTests: { testId: string; title: string; failures: number }[];
  /** Earliest occurrence: by timestamp when timestamps are present,
   *  else first in input order. Recomputed from the input each call. */
  firstSeen: ClusterSeenAt;
  lastSeen: ClusterSeenAt;
  /** Source ids containing this cluster, in input order. */
  sourceIds: string[];
  /** Affected tests that are also in the quarantine set, named. */
  quarantineOverlap: string[];
  occurrences: ClusterOccurrence[];
}

export interface ClusterSourceSummary {
  id: string;
  kind: ClusterSourceKind;
  timestamp?: string;
  total: number;
  failures: number;
}

export interface FailureClusterReport {
  totalSources: number;
  totalFailures: number;
  totalClusters: number;
  /** Quarantine set the overlap was judged against, sorted. */
  quarantinedTestIds: string[];
  sources: ClusterSourceSummary[];
  /** Sorted by size descending; ties by signature, then id. */
  clusters: FailureCluster[];
}

const VALID_STATUSES: ReadonlySet<string> = new Set(["passed", "failed", "skipped"]);
const VALID_KINDS: ReadonlySet<string> = new Set(["run", "shard", "source"]);

function seenAt(occurrences: ClusterOccurrence[], pick: "first" | "last"): ClusterSeenAt {
  const timed = occurrences.filter((o) => o.timestamp !== undefined);
  let chosen: ClusterOccurrence;
  if (timed.length > 0) {
    chosen = timed.reduce((best, o) => {
      const delta = Date.parse(o.timestamp as string) - Date.parse(best.timestamp as string);
      if (pick === "first" ? delta < 0 : delta > 0) return o;
      return best;
    });
  } else {
    chosen = pick === "first" ? (occurrences[0] as ClusterOccurrence) : (occurrences[occurrences.length - 1] as ClusterOccurrence);
  }
  return {
    sourceId: chosen.sourceId,
    sourceKind: chosen.sourceKind,
    sourceIndex: chosen.sourceIndex,
    ...(chosen.timestamp === undefined ? {} : { timestamp: chosen.timestamp }),
  };
}

export function clusterFailures(sources: ClusterSource[], options: ClusterOptions = {}): FailureClusterReport {
  if (!Array.isArray(sources) || sources.length === 0) {
    throw new Error("clusterFailures requires at least one source (run or shard)");
  }
  const quarantined = new Set<string>();
  for (const testId of options.quarantinedTestIds ?? []) {
    if (typeof testId !== "string" || testId.length === 0) {
      throw new Error("quarantinedTestIds must contain non-empty test id strings");
    }
    quarantined.add(testId);
  }

  const byId = new Map<string, { signature: ErrorSignature; occurrences: ClusterOccurrence[] }>();
  const summaries: ClusterSourceSummary[] = [];
  const sourceIdsSeen = new Set<string>();
  let totalFailures = 0;

  sources.forEach((source, sourceIndex) => {
    if (!source || typeof source.id !== "string" || source.id.length === 0) {
      throw new Error(`source ${sourceIndex} has no id`);
    }
    if (sourceIdsSeen.has(source.id)) {
      throw new Error(`duplicate cluster source id: ${source.id}`);
    }
    sourceIdsSeen.add(source.id);
    const kind = source.kind ?? "source";
    if (!VALID_KINDS.has(kind)) {
      throw new Error(`source ${source.id} has invalid kind: ${String(source.kind)}`);
    }
    if (source.timestamp !== undefined && Number.isNaN(Date.parse(source.timestamp))) {
      throw new Error(`source ${source.id} has invalid timestamp: ${String(source.timestamp)}`);
    }
    if (!Array.isArray(source.results)) {
      throw new Error(`source ${source.id} results is not an array`);
    }
    const seenTests = new Set<string>();
    let failures = 0;
    for (const result of source.results) {
      if (!result || typeof result.testId !== "string" || result.testId.length === 0) {
        throw new Error(`source ${source.id} contains a result without a testId`);
      }
      if (!VALID_STATUSES.has(result.status)) {
        throw new Error(`source ${source.id} test ${result.testId} has invalid status: ${String(result.status)}`);
      }
      if (seenTests.has(result.testId)) {
        throw new Error(`duplicate testId in source ${source.id}: ${result.testId}`);
      }
      seenTests.add(result.testId);
      if (result.error !== undefined && typeof result.error !== "string") {
        throw new Error(`source ${source.id} test ${result.testId} error must be a string when present`);
      }
      if (result.status !== "failed") continue;
      failures += 1;
      const signature = normalizeErrorSignature(result.error);
      let entry = byId.get(signature.id);
      if (!entry) {
        entry = { signature, occurrences: [] };
        byId.set(signature.id, entry);
      }
      entry.occurrences.push({
        testId: result.testId,
        title: result.title ?? result.testId,
        sourceId: source.id,
        sourceKind: kind,
        sourceIndex,
        ...(source.timestamp === undefined ? {} : { timestamp: source.timestamp }),
        clusterId: signature.id,
      });
    }
    totalFailures += failures;
    summaries.push({
      id: source.id,
      kind,
      ...(source.timestamp === undefined ? {} : { timestamp: source.timestamp }),
      total: source.results.length,
      failures,
    });
  });

  const clusters: FailureCluster[] = [...byId.values()]
    .map(({ signature, occurrences }) => {
      const byTest = new Map<string, { title: string; failures: number }>();
      for (const occurrence of occurrences) {
        const entry = byTest.get(occurrence.testId) ?? { title: occurrence.title, failures: 0 };
        entry.failures += 1;
        byTest.set(occurrence.testId, entry);
      }
      const affectedTests = [...byTest.entries()]
        .map(([testId, entry]) => ({ testId, title: entry.title, failures: entry.failures }))
        .sort((a, b) => b.failures - a.failures || a.testId.localeCompare(b.testId));
      const affectedTestIds = affectedTests.map((t) => t.testId).sort();
      return {
        id: signature.id,
        signature: signature.skeleton,
        empty: signature.empty,
        ...(signature.emptyKind === undefined ? {} : { emptyKind: signature.emptyKind }),
        size: occurrences.length,
        affectedTestIds,
        affectedTests,
        firstSeen: seenAt(occurrences, "first"),
        lastSeen: seenAt(occurrences, "last"),
        sourceIds: [...new Set(occurrences.map((o) => o.sourceId))],
        quarantineOverlap: affectedTestIds.filter((testId) => quarantined.has(testId)),
        occurrences,
      };
    })
    .sort((a, b) => b.size - a.size || a.signature.localeCompare(b.signature) || a.id.localeCompare(b.id));

  return {
    totalSources: sources.length,
    totalFailures,
    totalClusters: clusters.length,
    quarantinedTestIds: [...quarantined].sort(),
    sources: summaries,
    clusters,
  };
}

/**
 * Cluster ids per test, in report order (largest cluster first).
 * A test can sit in several clusters when it failed different ways;
 * JUnit/report consumers join the ids rather than picking one.
 */
export function clusterIdsByTestId(report: FailureClusterReport): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const cluster of report.clusters) {
    for (const testId of cluster.affectedTestIds) {
      (out[testId] ??= []).push(cluster.id);
    }
  }
  return out;
}

export interface ClusterReportMeta {
  suite: string;
  generatedAt: string;
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ⏎ ");
}

export function renderClusterReportMarkdown(report: FailureClusterReport, meta: ClusterReportMeta): string {
  const lines: string[] = [
    `# Failure clusters — ${meta.suite}`,
    "",
    `Generated: ${meta.generatedAt}`,
    `Sources analyzed: ${report.totalSources} · failures: ${report.totalFailures} · clusters: ${report.totalClusters}`,
    "",
    "Failures are grouped by normalized error signature (paths, line numbers, timestamps, UUIDs, ports, and durations replaced by placeholders). A cluster is a triage hint, not root-cause proof.",
    "",
  ];
  if (report.clusters.length === 0) {
    lines.push("No failures to cluster.", "");
    return lines.join("\n");
  }
  lines.push(
    "| cluster | size | affected tests | first seen | quarantine overlap | signature |",
    "| --- | ---: | --- | --- | --- | --- |",
  );
  for (const cluster of report.clusters) {
    const firstSeen = cluster.firstSeen.timestamp
      ? `${cluster.firstSeen.sourceId} (${cluster.firstSeen.timestamp})`
      : cluster.firstSeen.sourceId;
    lines.push(
      `| ${cluster.id} | ${cluster.size} | ${escapeCell(cluster.affectedTestIds.join(", "))} | ${escapeCell(firstSeen)} | ${cluster.quarantineOverlap.length > 0 ? escapeCell(cluster.quarantineOverlap.join(", ")) : "none"} | ${escapeCell(cluster.signature)} |`,
    );
  }
  lines.push("");
  for (const cluster of report.clusters) {
    lines.push(
      `## ${cluster.id} — ${cluster.size} failure${cluster.size === 1 ? "" : "s"}`,
      "",
      `- Signature: ${escapeCell(cluster.signature)}`,
      `- Affected tests: ${cluster.affectedTests.map((t) => `${t.testId} (${t.failures})`).join(", ")}`,
      `- Sources: ${cluster.sourceIds.join(", ")}`,
      `- First seen: ${cluster.firstSeen.sourceId}${cluster.firstSeen.timestamp ? ` at ${cluster.firstSeen.timestamp}` : ""}`,
      `- Quarantine overlap: ${cluster.quarantineOverlap.length > 0 ? cluster.quarantineOverlap.join(", ") : "none"}`,
      "",
    );
  }
  return lines.join("\n");
}

export function renderClusterReportJson(report: FailureClusterReport, meta: ClusterReportMeta): string {
  return `${JSON.stringify(
    {
      suite: meta.suite,
      generatedAt: meta.generatedAt,
      totalSources: report.totalSources,
      totalFailures: report.totalFailures,
      totalClusters: report.totalClusters,
      quarantinedTestIds: report.quarantinedTestIds,
      sources: report.sources,
      clusters: report.clusters,
    },
    null,
    2,
  )}\n`;
}
