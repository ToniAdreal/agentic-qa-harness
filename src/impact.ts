/**
 * Test impact analysis: changed files -> affected tests.
 *
 * Builds a static import graph over the files you give it and walks it
 * backwards from each changed file to the tests that (transitively)
 * depend on it. The selector is fail-safe by construction: anything it
 * cannot account for — a changed file outside the index, a config or
 * lockfile change, a test whose dependency closure contains a dynamic
 * import — widens the selection instead of silently narrowing it.
 *
 * Honest boundary: this is a static import graph, not runtime coverage.
 * Dynamic `import()` targets, string-built module paths, and data files
 * read at runtime are invisible to it; the dynamic-import rule above and
 * the unknown-file full-suite fallback exist precisely because of that.
 */

export interface SourceFile {
  /** Repo-relative POSIX path, e.g. "src/cart.ts" or "test/cart.test.ts". */
  path: string;
  content: string;
}

export interface ImpactIndexOptions {
  /** Import-alias prefixes mapped to repo-relative dirs, e.g. { "@/": "src/" }. Longest prefix wins. */
  aliases?: Record<string, string>;
  /** Paths matching this are tests. Default: `*.test.*` / `*.spec.*`. */
  testPattern?: RegExp;
  /** Marker in a test file's content that makes it an always-run smoke test. Default "@smoke". */
  smokeMarker?: string;
}

export interface ImpactIndex {
  files: string[];
  tests: string[];
  smokeTests: string[];
  /** file -> repo files it statically imports (resolved, sorted). */
  dependencies: Record<string, string[]>;
  /** file -> files that statically import it (sorted). */
  dependents: Record<string, string[]>;
  /** Files with a dynamic import() or unresolvable relative import. */
  dynamicImportFiles: string[];
  /** Bare/external specifiers seen, e.g. "node:fs" (never resolved into the graph). */
  externalImports: string[];
}

export type SelectionReason =
  | { kind: "changed-dependency"; changedFile: string; chain: string[] }
  | { kind: "smoke" }
  | { kind: "dynamic-import"; viaFile: string }
  | { kind: "full-suite-fallback" };

export interface SelectedTest {
  test: string;
  reasons: SelectionReason[];
}

export interface FallbackReason {
  changedFile: string;
  reason: "unknown-file" | "config-change";
}

export interface ImpactSelection {
  mode: "selective" | "full";
  selected: SelectedTest[];
  skipped: string[];
  fallbackReasons: FallbackReason[];
  counts: { total: number; selected: number; skipped: number };
  /** skipped / total, 0 in full mode or when there are no tests. */
  estimatedSavingsRatio: number;
}

export interface SelectOptions {
  /** Extra always-run tests, on top of @smoke-marked ones. */
  smokeTests?: string[];
  /** Extra repo-relative paths that count as config (full-suite fallback). */
  configFiles?: string[];
}

const DEFAULT_TEST_PATTERN = /\.(test|spec)\.[tj]sx?$/;
const EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];
const CONFIG_BASENAMES = new Set([
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
]);

export function normalizePath(path: string): string {
  const parts: string[] = [];
  for (const part of path.replace(/\\/g, "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

function dirname(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx < 0 ? "" : path.slice(0, idx);
}

function basename(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx < 0 ? path : path.slice(idx + 1);
}

export function isConfigFile(path: string, extra: string[] = []): boolean {
  const normalized = normalizePath(path);
  if (extra.map(normalizePath).includes(normalized)) return true;
  const base = basename(normalized);
  if (CONFIG_BASENAMES.has(base)) return true;
  if (/^tsconfig(\..+)?\.json$/.test(base)) return true;
  if (/^(vitest|playwright|jest|vite|webpack|rollup|babel)\.config\.[tj]s$/.test(base)) return true;
  if (normalized.startsWith(".github/workflows/")) return true;
  return false;
}

const STATIC_IMPORT_RE =
  /(?:^|\n)\s*(?:import|export)\s+(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]|\brequire\(\s*['"]([^'"]+)['"]\s*\)/g;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(/;

function staticSpecifiers(content: string): string[] {
  const specifiers: string[] = [];
  for (const match of content.matchAll(STATIC_IMPORT_RE)) {
    const specifier = match[1] ?? match[2];
    if (specifier) specifiers.push(specifier);
  }
  return specifiers;
}

function resolveSpecifier(
  specifier: string,
  fromFile: string,
  known: Set<string>,
  aliases: Record<string, string>,
): string | undefined {
  let base: string;
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const dir = dirname(fromFile);
    base = normalizePath(dir ? `${dir}/${specifier}` : specifier);
  } else {
    const prefix = Object.keys(aliases)
      .filter((p) => specifier.startsWith(p))
      .sort((a, b) => b.length - a.length)[0];
    if (prefix === undefined) return undefined; // external / bare import
    base = normalizePath(`${aliases[prefix]}${specifier.slice(prefix.length)}`);
  }
  const candidates = [base];
  // ESM-style "./flake.js" pointing at a TypeScript source.
  if (/\.(js|jsx|mjs|cjs)$/.test(base)) {
    candidates.push(base.replace(/\.(js|jsx|mjs|cjs)$/, ".ts"));
    candidates.push(base.replace(/\.(js|jsx|mjs|cjs)$/, ".tsx"));
  }
  for (const ext of EXTENSIONS) candidates.push(`${base}${ext}`);
  for (const ext of EXTENSIONS) candidates.push(`${base}/index${ext}`);
  return candidates.find((c) => known.has(c));
}

/**
 * Build the static dependency index. Throws (fail-closed, named) on
 * duplicate paths or an empty file set — callers that must not miss
 * tests should catch and fall back to a full-suite selection.
 */
export function buildImpactIndex(files: SourceFile[], options: ImpactIndexOptions = {}): ImpactIndex {
  if (files.length === 0) throw new Error("impact index requires at least one source file");
  const testPattern = options.testPattern ?? DEFAULT_TEST_PATTERN;
  const smokeMarker = options.smokeMarker ?? "@smoke";
  const aliases = options.aliases ?? {};

  const byPath = new Map<string, SourceFile>();
  for (const file of files) {
    const path = normalizePath(file.path);
    if (!path) throw new Error(`impact index: empty path for file ${JSON.stringify(file.path)}`);
    if (byPath.has(path)) throw new Error(`impact index: duplicate file path ${path}`);
    byPath.set(path, { path, content: file.content });
  }
  const known = new Set(byPath.keys());
  const dependencies: Record<string, string[]> = {};
  const dependents: Record<string, string[]> = {};
  const dynamicImportFiles: string[] = [];
  const external = new Set<string>();

  for (const path of [...known].sort()) {
    const file = byPath.get(path)!;
    const resolved = new Set<string>();
    for (const specifier of staticSpecifiers(file.content)) {
      const target = resolveSpecifier(specifier, path, known, aliases);
      if (target === undefined) {
        if (specifier.startsWith(".")) {
          // Unresolvable relative import: a hole in the graph. Treat the
          // file like a dynamic importer so its tests always run.
          dynamicImportFiles.push(path);
        } else {
          external.add(specifier);
        }
      } else if (target !== path) {
        resolved.add(target);
      }
    }
    if (DYNAMIC_IMPORT_RE.test(file.content)) dynamicImportFiles.push(path);
    dependencies[path] = [...resolved].sort();
    dependents[path] ??= [];
    for (const dep of dependencies[path]) (dependents[dep] ??= []).push(path);
  }
  for (const path of Object.keys(dependents)) dependents[path].sort();

  const sortedFiles = [...known].sort();
  const tests = sortedFiles.filter((p) => testPattern.test(p));
  return {
    files: sortedFiles,
    tests,
    smokeTests: tests.filter((p) => byPath.get(p)!.content.includes(smokeMarker)),
    dependencies,
    dependents,
    dynamicImportFiles: [...new Set(dynamicImportFiles)].sort(),
    externalImports: [...external].sort(),
  };
}

/** Shortest chain changedFile -> ... -> test following dependents edges. */
function chainTo(index: ImpactIndex, changedFile: string, test: string): string[] | undefined {
  if (changedFile === test) return [test];
  const parent = new Map<string, string>([[changedFile, ""]]);
  const queue = [changedFile];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const next of index.dependents[current] ?? []) {
      if (parent.has(next)) continue;
      parent.set(next, current);
      if (next === test) {
        const chain = [test];
        let cursor = test;
        while (parent.get(cursor)) {
          cursor = parent.get(cursor)!;
          chain.unshift(cursor);
        }
        return chain;
      }
      queue.push(next);
    }
  }
  return undefined;
}

/** Tests whose dependency closure contains a dynamic-import file. */
function dynamicAffectedTests(index: ImpactIndex): Map<string, string> {
  const affected = new Map<string, string>();
  const dynamic = new Set(index.dynamicImportFiles);
  for (const test of index.tests) {
    const seen = new Set<string>([test]);
    const queue = [test];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (dynamic.has(current)) {
        affected.set(test, current);
        break;
      }
      for (const dep of index.dependencies[current] ?? []) {
        if (!seen.has(dep)) {
          seen.add(dep);
          queue.push(dep);
        }
      }
    }
  }
  return affected;
}

export function selectAffectedTests(
  index: ImpactIndex,
  changedFiles: string[],
  options: SelectOptions = {},
): ImpactSelection {
  const changed = [...new Set(changedFiles.map(normalizePath).filter(Boolean))].sort();
  const fallbackReasons: FallbackReason[] = [];
  for (const file of changed) {
    if (isConfigFile(file, options.configFiles)) {
      fallbackReasons.push({ changedFile: file, reason: "config-change" });
    } else if (!index.files.includes(file)) {
      fallbackReasons.push({ changedFile: file, reason: "unknown-file" });
    }
  }
  const full = fallbackReasons.length > 0;
  const smoke = new Set([...index.smokeTests, ...(options.smokeTests ?? []).map(normalizePath)]);
  const dynamic = dynamicAffectedTests(index);

  const selected: SelectedTest[] = [];
  const skipped: string[] = [];
  for (const test of index.tests) {
    const reasons: SelectionReason[] = [];
    for (const file of changed) {
      const chain = chainTo(index, file, test);
      if (chain) reasons.push({ kind: "changed-dependency", changedFile: file, chain });
    }
    if (smoke.has(test)) reasons.push({ kind: "smoke" });
    const via = dynamic.get(test);
    if (via) reasons.push({ kind: "dynamic-import", viaFile: via });
    if (full && reasons.length === 0) reasons.push({ kind: "full-suite-fallback" });
    if (reasons.length > 0) selected.push({ test, reasons });
    else skipped.push(test);
  }

  return {
    mode: full ? "full" : "selective",
    selected,
    skipped,
    fallbackReasons,
    counts: { total: index.tests.length, selected: selected.length, skipped: skipped.length },
    estimatedSavingsRatio: full || index.tests.length === 0 ? 0 : skipped.length / index.tests.length,
  };
}
