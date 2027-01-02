# agentic-qa-harness

A Playwright-based agentic QA harness in TypeScript: a real end-to-end suite over a full-stack checkout demo, deterministic AI-assisted candidate case generation from page snapshots, and flake-rate detection with quarantine gating over repeated runs.

The system under test is [nextjs-checkout-demo](https://github.com/ToniAdreal/nextjs-checkout-demo) (Cartline): credential auth, a storefront cart, and a mock-PSP checkout flow with signed callbacks. No real money moves anywhere in either repo.

## What it demonstrates

- **Playwright e2e suite** (`e2e/checkout.spec.ts`) — six specs covering the demo's critical flows: unauthenticated `/orders` redirect to `/login`, registration + add-to-cart with cart total, checkout → simulated PSP capture → refund from the orders page, wrong-password rejection, unauthenticated checkout guidance, and template case generation against the live page. Each test registers a fresh user; the suite runs serially with retries disabled so outcomes stay raw for flake detection.
- **AI-assisted case generation** (`src/generate.ts`) — from a page snapshot (accessible elements: role + name, DOM summary and accessibility-tree inputs), the harness generates candidate supplementary cases. The default mode is a **deterministic template generator**: same snapshot in, byte-identical candidates out, so CI never depends on an online model. An optional LLM mode takes an injected generator adapter; whatever it proposes must still pass snapshot validation (target element must exist on the page, assertions required, duplicate ids rejected) before it can enter a suite. Generated output is never auto-accepted.
- **Flake detection** (`src/flake.ts`, `src/report.ts`) — repeated runs are aggregated per test: a test that both passed and failed is flaky with `flakeRate = fails / (passes + fails)`; a test that failed every run is a stable failure (real breakage), never a flake. Flaky tests above the threshold (strictly greater, default 10%) are quarantined in the report; tests with too few observations are `insufficient-data` and are never quarantined. The CI gate fails on stable failures only.
- **Flake budget CI gate** (`src/flakeBudget.ts`) — suite-level budgets over the flake analysis: max suite flake rate, max quarantined count/share, and a per-test flake-rate hard cap. Exactly at a budget passes, any amount over fails CI naming the breaching tests; insufficient-data tests are excluded from every denominator and named, so unobserved tests cannot dilute the rate.
- **Quarantine lifecycle governance** (`src/quarantine.ts`) — quarantines are ledger entries with a reason, an owner, an expiry date, and the flake-rate snapshot that justified them. Expired quarantines fail the CI gate by name (a configurable grace period downgrades expiry to a warning first), a budget caps how many tests may be isolated at once, and a quarantined test that passes N runs in a row is proposed for release — a human confirms, and the release is written back to the ledger as history.
- **Parallel shard planning + aggregation** (`src/shard.ts`) — `planShards` assigns tests to N CI shards greedily by historical mean duration (unknown tests estimated at the known mean, or spread evenly by count with no history), deterministically; `aggregateShardReports` merges per-shard Playwright JSON reports into one verdict, naming cross-shard duplicate conflicts and flagging pass-in-one-shard/fail-in-another tests as flakes that do not fail the merged verdict alone, while stable failures do.
- **Test impact analysis** (`src/impact.ts`) — `buildImpactIndex` builds a static import graph (relative, alias, `index.*`, and ESM `.js`→`.ts` resolution) and `selectAffectedTests` maps changed files to the tests that transitively depend on them, each with its reason chain. Unknown changed files and config/lockfile changes fall back to the full suite by name, `@smoke` tests always run, and tests whose closure contains a dynamic import always run — selection only ever widens on uncertainty.
- **Failure clustering** (`src/cluster.ts`) — failures across runs and shards grouped by normalized error signature: paths, line numbers, timestamps, UUIDs, ports, hex ids, and durations become named placeholders while error type, route, and status codes survive, so the same root cause in different CI clothing lands in one cluster with size, affected tests, first-seen source, and quarantine overlap named. Empty/missing errors get their own named clusters and never merge with real errors.
- **JUnit XML export** (`src/junit.ts`) — flake verdicts and shard-merged results rendered as Surefire-shaped JUnit XML for GitHub Actions/Jenkins/GitLab native test reporting, with flake and quarantine state preserved as named testcase properties instead of being squeezed into pass/fail.
- **Accessibility (WCAG) audit gate** (`src/accessibility.ts`) — caller-recorded per-route audit results (axe-core via `parseAxeAudit`, or the audit JSON shape) judged against a WCAG target level with per-impact instance budgets, an allowlist that must carry a reason and expiry, baseline new-violation regression by node fingerprint, and named incomplete (needs manual review) results. Zero audited routes fails by name instead of passing vacuously.
- **Visual regression gate** (`src/visualRegression.ts`) — caller-recorded screenshot comparisons judged against per-snapshot diff thresholds, with missing-baseline approval, missing-actual and dimension-mismatch failures, a masked-region cap, an expiring allowlist, and previous-run drift regression; `compareRgbaPixels` diffs raw RGBA buffers (count, ratio, bounds) for runners that hand over pixels instead of a count. Zero snapshots fails by name instead of passing vacuously.
- **Diff-coverage gate** (`src/diffCoverage.ts`) — changed lines checked against caller-supplied line coverage with a global floor and a per-file floor, so new code without tests is named line by line per file instead of diluted in a global percentage. A changed file with no coverage data is UNKNOWN (counted uncovered, never covered), pure deletions and non-executable changes are exempt by name, exclusions carry a reason and expiry, and affected tests that did not execute flag the coverage as possibly stale against impact analysis.
- **Mutation score gate** (`src/mutationScore.ts`) — a Stryker JSON report judged as a CI quality gate: mutation score recomputed from mutant records (Killed + Timeout detected, Survived + NoCoverage undetected), a global floor plus a per-file floor so one strong file cannot carry a file whose mutants all survive, an optional covered-score floor gating assertion strength separately from reachability, invalid (compile/runtime-error) mutants failing by default instead of shrinking the denominator, equivalent mutants allowlisted only with a reason and expiry, and baseline regression with a tolerance. Zero valid mutants fails by name with a null score, never 100%.
- **Playwright JSON ingestion** (`src/playwrightJson.ts`) — parses the Playwright JSON reporter format (nested suites, retry results, timeout mapping) into the flat results the flake analyzer consumes.

## Architecture

```mermaid
flowchart LR
  SUT[nextjs-checkout-demo] -->|pages + API| PW[Playwright suite<br/>e2e/checkout.spec.ts]
  PW -->|JSON reporter| Runs[runs/run-N.json]
  Runs --> Parse[parsePlaywrightJsonReport]
  Parse --> Flake[analyzeRuns<br/>flake rate + quarantine]
  Flake --> Report[flake-report.md / .json]
  PW -->|live DOM summary| Snap[PageSnapshot]
  Snap --> Gen[generateCases<br/>template or injected LLM]
  Gen --> Val[validateCandidateCases]
  Val -->|accepted only| Suite[supplementary cases]
```

## Run it

```bash
npm install
npx playwright install --only-shell chromium   # headless browser for e2e
npm test            # unit tests: flake math, generation, parsing, reports, CLI
npm run typecheck
npm run demo        # template generation + flake report over the example input
npm run test:e2e    # Playwright suite against the checkout demo
npm run flake -- --runs 3   # suite x3, then a flake report with quarantine list
```

The e2e webServer hook (`scripts/start-sut.mjs`) starts the demo itself: it uses `$CHECKOUT_DEMO_DIR`, a sibling `../nextjs-checkout-demo` checkout, or clones the demo into `./sut/` on first use, installs/builds it if needed, and points its JSON store at a fresh file under `.sut-data/` so every session starts empty.

## Flake semantics

| verdict | meaning | quarantined? | gate |
| --- | --- | --- | --- |
| `stable-pass` | passed every observed run | no | pass |
| `stable-fail` | failed every observed run — real breakage | no | **fail** |
| `flaky` | both passed and failed; `flakeRate = fails / (passes + fails)` | yes when `flakeRate > threshold` (default 0.1) | pass (isolated by the report) |
| `insufficient-data` | fewer than `minRuns` (default 2) non-skipped observations | no | pass |

An example report generated from the labeled example input in `examples/flake-input/` lives at [`examples/flake-report.example.md`](examples/flake-report.example.md) (regenerate with `npm run demo`). It shows one quarantined flake (33.3%), one stable failure, one stable pass, and one insufficient-data case.

## Quarantine governance

Detection alone lets quarantines rot: a test isolated in March is still isolated in December and nobody owns the fix. `src/quarantine.ts` governs the list `analyzeRuns` produces:

- **Ledger** — `addQuarantine` records test id, reason, owner, start, expiry (explicit or `ttlDays`), and the flake-rate snapshot. One active entry per test; the ledger serializes to JSON (`serializeQuarantineLedger` / `parseQuarantineLedger`, which fails closed on malformed documents) so it can live in the repo or a CI artifact.
- **Expiry gate** — `evaluateQuarantineGovernance` returns `pass` / `warn` / `fail`. At `expiresAt` an entry is expired: with `graceDays: 0` (default) that fails the gate immediately and names the entry and owner; with a grace period it warns until `expiresAt + graceDays`, then fails. Entries expiring within `expiringSoonDays` (default 7) warn early. `quarantineGateExitCode` maps fail → 1 for CI.
- **Budget** — `budgetLimit` caps simultaneously active quarantines; exceeding it fails or warns per `budgetMode`.
- **Fix verification** — given recent runs, an active-quarantined test with `verificationStreak` (default 3) trailing consecutive passes (skips ignored, a failure breaks the streak) is proposed for release. The proposal changes nothing by itself: `confirmRelease` records who confirmed and when, the entry stays in the ledger as released history, and the gate recovers.
- **Reports** — pass the governance report to `renderFlakeReportMarkdown` / `renderFlakeReportJson` to add a Quarantine governance section (verdict, active / expiring-soon / in-grace / expired counts, release proposals, named reasons).

Worked example — one flaky test from quarantine to release:

```ts
import {
  addQuarantine, confirmRelease, createQuarantineLedger,
  evaluateQuarantineGovernance,
} from "./src/quarantine.js";

// analyzeRuns flagged checkout-flaky at flakeRate 1/3 (> 0.1 threshold).
let ledger = addQuarantine(createQuarantineLedger(), {
  testId: "checkout-flaky",
  reason: "intermittent PSP callback timeout",
  owner: "qa-oncall",
  quarantinedAt: "2026-12-01T00:00:00.000Z",
  ttlDays: 14,                       // expires 2026-12-15
  flakeRateSnapshot: 1 / 3,
});

// Dec 5, after the callback race fix: three green runs in a row.
// -> verdict "pass", releaseProposals: [{ testId: "checkout-flaky", streak: 3, ... }]
evaluateQuarantineGovernance(ledger, { now: "2026-12-05T00:00:00.000Z", runs: recentRuns });

// The owner confirms; the entry becomes released history, not a deletion.
ledger = confirmRelease(ledger, "checkout-flaky", {
  releasedBy: "qa-oncall",
  releasedAt: "2026-12-05T09:00:00.000Z",
  note: "callback race fixed, verified green x3",
});

// Had nobody acted, evaluating on 2026-12-15 (expiry, no grace) would
// return verdict "fail" naming checkout-flaky and qa-oncall.
```


## Flake budget gate

Quarantine isolates individual flakes, but nothing stops the isolated set from growing until half the suite is quarantined. `evaluateFlakeBudget` gates the suite as a whole over a `FlakeAnalysis`:

- **Budgets** — `maxSuiteFlakeRate` (flaky / eligible), `maxQuarantinedCount`, `maxQuarantinedShare` (quarantined / eligible), and `maxPerTestFlakeRate` (hard cap on any single flaky test; stable failures are real breakage and already fail the ordinary gate). Set any subset; an empty or malformed policy is rejected fail-closed, unknown keys included.
- **Denominators** — eligible tests are those with a verdict other than `insufficient-data`. Insufficient-data tests are excluded from every rate and named in `insufficientDataTestIds`. With zero eligible tests a rate check is `insufficient-data` and the verdict is `warn` (exit 0): the budget can be proven neither way, and the report says so instead of passing silently.
- **Boundary** — exactly at a budget passes; any amount over breaches, with no epsilon. Every breached check names its breaching tests worst-first, and the verdict is `pass` / `warn` / `fail` (`flakeBudgetGateExitCode` maps fail to 1).

Both CLIs accept `--flake-budget <policy.json>` or inline JSON (`--flake-budget '{"maxSuiteFlakeRate":0.1}'`); a valueless flag, unreadable file, or malformed policy is a named error, never a silent skip. On `flake` the budget verdict joins the markdown/JSON reports and the exit code (unless `--no-gate`); on `merge` it is judged on the shard-merged picture (each shard report is one observation round, so cross-shard duplicates are the flakes) and written into the merged JSON as `flakeBudget`.

Worked example, real output over `examples/flake-input/` (one quarantined flake, one stable failure, one stable pass, one insufficient-data — so 3 eligible tests):

```bash
node dist/cli.js flake --runs-dir examples/flake-input --out reports/ \
  --flake-budget '{"maxSuiteFlakeRate":0.1,"maxQuarantinedCount":0}'
# flake budget: fail
#   suite flake rate 33.3% exceeds budget 10.0% (1 of 3 eligible tests: checkout-flow)
#   quarantined count 1 exceeds budget 0 (checkout-flow)
# exit code 1; with maxSuiteFlakeRate 0.34 and maxQuarantinedCount 1 it passes
```

Budget numbers are team policy, not an industry standard — the harness enforces the line you draw, it does not tell you where to draw it.

## Shard planning and aggregation

CI time is set by the slowest shard, so splitting by test count leaves one shard running long after the others finish. `planShards` splits by historical duration instead: longest test first, each test to the currently lightest shard. Tests with no history are estimated at the mean of the known durations and named in `estimatedTestIds`; with no history at all, tests spread evenly by count. The plan is deterministic — input order does not change it.

Worked example (pinned by `test/shard.test.ts`): durations a=900, b=800, c=700, d=e=f=100ms over 3 shards plan to exactly 900ms per shard (`imbalanceMs: 0`), where a contiguous count-even split would leave one shard at 1700ms.

```bash
node dist/cli.js shard --shards 4 --history-dir runs/ --out reports/shard-plan.json
# or: shard --shards 4 --tests tests.json   # [{testId, durationMs?}, ...]
node dist/cli.js merge --shards-dir shard-reports/ --out reports/merged-shards.json
```

`merge` reads one Playwright JSON report per shard and writes the merged verdict: totals, per-shard summaries, named `conflicts` (same testId in more than one shard — the plan should have placed it once), `flakyTestIds` (passed in one shard, failed in another; reported, not verdict-failing, same semantics as the flake gate), and `stableFailureTestIds` (failed, never passed; these fail the verdict and the CLI exit code unless `--no-gate`). A duplicate testId inside a single shard is a hard error.

## Test impact analysis

Running the whole suite on every change is safe and slow. `src/impact.ts` selects the tests a change can actually affect:

```bash
npm run build
node dist/cli.js impact --changed-files src/cart.ts --out reports/impact.json
# impact selection: reports/impact.json mode=selective selected=2
```

The report lists `selected` tests with per-test `reasons` (a `changed-dependency` reason carries the full chain, e.g. `src/money.ts -> src/cart.ts -> src/checkout.ts -> test/checkout.test.ts`), `skipped` tests, `counts`, and `estimatedSavingsRatio` (skipped / total). Fail-safe rules, in order:

- A changed file that is **not in the index** (new, deleted, or unscanned) or a **config/lockfile change** (`package.json`, `tsconfig*.json`, `vitest.config.*`, `playwright.config.*`, CI workflows, lockfiles) selects the **full suite** (`mode: "full"`, named in `fallbackReasons`).
- Tests marked `@smoke` in their content (or passed via `--smoke`) are **always** selected, even for an empty change set.
- A test whose dependency closure contains a **dynamic `import()`** (or an unresolvable relative import) is always selected: the static graph cannot see where that import lands.

Worked example (pinned by `test/impact.test.ts`): with `money <- cart <- checkout` and tests for cart, checkout, mail, and smoke, changing `src/money.ts` selects the cart and checkout tests plus smoke, skips the mail test, and reports the chain above; changing `src/ghost.ts` selects all four with `reason: "unknown-file"`.


## JUnit XML export

Markdown and JSON reports are for humans and scripts; CI systems want JUnit. Both result shapes export:

```bash
node dist/cli.js flake --runs-dir runs/ --out reports/ --junit reports/junit.xml
node dist/cli.js merge --shards-dir shard-reports/ --out reports/merged.json --junit reports/junit.xml
```

The flake export is a *verdict* report, one testcase per test, mapped to match the gate exactly: a stable failure is a `<failure type="stable-failure">`, a quarantined flake and an insufficient-data test are `<skipped>` with the reason in the message (never silently passed), and a flaky test at or below the threshold passes with `flakeRate`, `passes`/`fails`, `transitions`, and `quarantined` as testcase properties. Counts reconcile with the JSON report (`tests = totalTests`, `failures = stableFail`, `skipped = quarantined + insufficientData`); durations summed across runs become `time` attributes. From the example input above, the root element is:

```xml
<testsuites name="agentic-qa-harness" tests="4" failures="1" errors="0" skipped="2" time="12.000">
```

The merge export is faithful instead: one testsuite per shard, one testcase per reported occurrence, counts equal to the merged JSON totals. A cross-shard flake's failing occurrence therefore shows as a `<failure>` named with `crossShardFlake`/`crossShardConflict` properties even though the merged gate does not fail on it alone — use the flake export for the gate-aligned view. All titles are sanitized to XML 1.0 legal characters and escaped, so a test named `pay <now> & "go"` cannot break the document. A valueless `--junit` is a named CLI error, never a silent skip.


## Failure clustering

A red suite with 40 failures is usually 3 bugs wearing 40 costumes: the same timeout on different shards, paths, ports, and request ids. `clusterFailures` groups failures from repeated runs and/or per-shard reports by a normalized error signature — deterministic rules replace volatile parts with placeholders (`<path>`, `<timestamp>`, `<uuid>`, `<port>`, `<duration>`, `<hex>`, `<addr>`) and drop stack/code frames, while preserving error type, message skeleton, route (`/orders` vs `/login`), and numbers that carry meaning (`Expected: 200 Received: 404` never merges with `201`/`500`). The cluster id is `cluster-<sha256(skeleton)[:12]>`, stable across runs and checkouts, so it can go in an issue title or a JUnit `clusterId` property. Each cluster reports size, affected tests with per-test failure counts, first-seen/last-seen source (by report timestamp when present, else input order, recomputed from the input every call), and which affected tests overlap the flake quarantine set. Failures with no usable message stay distinct by name — `(no error message: missing)`, `(no error message: empty)`, `(no error message: whitespace-only)`, `(no error message: stack-only) at <top frame>` — and never merge with real errors. Clusters sort by size descending, ties by signature.

```bash
npm run build
node dist/cli.js cluster --runs-dir examples/cluster-input --out reports/cluster-example --junit reports/cluster-example/junit.xml
# cluster report: reports/cluster-example/cluster-report.md
# failures: 8 in 3 clusters
#   cluster-eb6c25c3ee32 size=4 tests=checkout-flow,refund-flow first-seen=run:run-1.json
#   cluster-8746b4c18527 size=3 tests=broken-refund first-seen=run:run-1.json
#   cluster-a6082ee5c899 size=1 tests=silent-failure first-seen=run:run-1.json
# junit report: reports/cluster-example/junit.xml
```

The example input (`examples/cluster-input/`, three runs) is one timeout root cause failing `refund-flow` in all three runs and the quarantined `checkout-flow` once — different paths (Linux, macOS, Windows), ports, UUIDs, and timeout values — plus a stable assertion failure and one failure with no error message. The markdown report's table, verbatim from that run:

| cluster | size | affected tests | first seen | quarantine overlap | signature |
| --- | ---: | --- | --- | --- | --- |
| cluster-eb6c25c3ee32 | 4 | checkout-flow, refund-flow | run:run-1.json (2026-12-27T09:00:00.000Z) | checkout-flow | TimeoutError: locator.click: Timeout <duration> exceeded at http://localhost:<port>/orders (<timestamp>) request <uuid> in <path> |
| cluster-8746b4c18527 | 3 | broken-refund | run:run-1.json (2026-12-27T09:00:00.000Z) | none | Error: expect(received).toBe(expected) Expected: 200 Received: 404 |
| cluster-a6082ee5c899 | 1 | silent-failure | run:run-1.json (2026-12-27T09:00:00.000Z) | silent-failure | (no error message: missing) |

`cluster` also accepts `--shards-dir` (alone or with `--runs-dir`) and an explicit `--quarantine t1,t2` list; with `--runs-dir` the quarantine set is computed from those runs and unioned with the explicit list. It writes `cluster-report.md` + `cluster-report.json` (every occurrence carries its `clusterId`) and, with `--junit`, the flake verdict export for runs-only input or the per-shard export for shards-only input, both with `clusterId` properties on failing testcases; combining both dirs with `--junit` is rejected as ambiguous. Clustering is a report, not a gate: it exits 0 even when clusters exist — the flake/merge gates own pass/fail.

A signature is a heuristic, not root-cause proof: two different bugs can share a skeleton (every bare `Error: boom` is one cluster), and one bug can split across two skeletons when its message wording changes. Treat a cluster as the first triage question — "are these the same failure?" — not the answer.


## Performance budget gate (web vitals)

Flake gates catch correctness noise; they say nothing about a page getting slower. `evaluatePerfBudget` judges caller-recorded per-route web-vitals metrics (LCP, CLS, INP, TTFB) against a budget table — global `defaults` plus per-route overrides — and, when a baseline run is supplied, against regression deltas from that baseline. The harness does not collect metrics itself: record them however you already do (Playwright trace, Lighthouse, RUM export) and hand the JSON in.

Rules that matter: exactly at budget passes, any amount over breaches by name (`/checkout lcpMs 3100ms exceeds budget 2500ms`); a budgeted metric missing from a route record fails by name and is never treated as 0, so an unrecorded LCP cannot pass by looking instant; absolute budgets and baseline regression are separate gates (`enableAbsolute` / `enableRegression`) and both off is rejected instead of reporting a vacuous pass. Regression breaches when the relative worsening exceeds `regressionTolerancePct` (default 10%) and, if `regressionToleranceAbs` sets a floor for that metric, the absolute delta exceeds the floor too — so CLS 0.010 → 0.012 does not fail CI. Improvements are named, new/removed routes are named, and a metric absent from the baseline is named as regression-skipped rather than invented. Malformed records (unknown metric, duplicate route, negative or non-finite value) are rejected fail-closed.

```bash
npm run build
node dist/cli.js perf --perf-metrics examples/perf-metrics.json --perf-budget examples/perf-budget.json --perf-baseline examples/perf-baseline.json --out reports/perf-example --junit reports/perf-example/junit.xml
# perf report: reports/perf-example/perf-report.md
# perf budget: fail
#   /checkout cls regressed 0.070 -> 0.080 (+14.3%, tolerance 10.0%)
# improvements: / lcpMs, / cls, / inpMs, / ttfbMs
# junit report: reports/perf-example/junit.xml
```

In that example every route is inside its absolute budget (checkout LCP 2500ms against its 3000ms route override) and the home page improved on all four metrics — the gate still fails, on the one named regression. The same `--perf-metrics` / `--perf-budget` / `--perf-baseline` flags on the `flake` command compose with the flake gates in a pinned order (flake gate, then flake budget, then perf budget; all are evaluated and reported, exit code 1 if any fails) and embed `perfBudget` in the flake JSON/markdown report. The JUnit export is one testcase per check, so `tests`/`failures` reconcile with the JSON report.


## Accessibility audit gate (WCAG)

Correctness and performance gates say nothing about whether a page is usable with a screen reader or keyboard. `evaluateAccessibilityGate` judges caller-recorded per-route audit results against a team policy. The harness does not run an audit itself: record results however you already do (axe-core in Playwright, Lighthouse) and hand them in — `parseAxeAudit(route, axeResult)` converts one axe-core result object, deriving WCAG level and success criteria from its tags (`wcag2aa`, `wcag143` → 1.4.3) and node identity from target paths.

Rules that matter: scope is by level (`targetLevel`, default AA; AAA and best-practice rules are named out of scope, not silently dropped); budgets count node instances, not rules, and default to zero critical and zero serious; an allowlist suppression must carry a reason and an `expiresAt`, and at expiry the violation counts again with the expired entry named, so suppressions cannot rot; against a baseline, counted instances are fingerprinted `route|ruleId|node` and new ones fail by name while fixed ones are listed; `incomplete` results (axe could not decide) are named as needing manual review and fail only when policy says so; zero audited routes fails instead of passing vacuously. Malformed records are rejected fail-closed.

```bash
npm run build
node dist/cli.js a11y --a11y-audits examples/a11y-audits.json --a11y-policy examples/a11y-policy.json --a11y-baseline examples/a11y-baseline.json --out reports/a11y-example
# a11y report: reports/a11y-example/a11y-report.md
# accessibility gate: fail
#   serious accessibility instances 2 exceed budget 0 (/checkout color-contrast x2)
#   critical accessibility instances 1 exceed budget 0 (/checkout label x1)
#   new accessibility violations vs baseline: /checkout|color-contrast|.total, /checkout|label|#card-number
# incomplete, needs manual review: / color-contrast x1
```

In that example the home page's best-practice landmark rule is out of scope at AA and its hero contrast check is incomplete (manual review), while checkout fails on both budgets and on two instances the baseline did not have. This gate does not certify WCAG conformance: automated rules cover only part of WCAG, and keyboard operability, focus order, and meaningful sequence still need manual testing.


## Visual regression gate

Correctness, performance, and accessibility gates say nothing about whether the page still looks like the approved design. `evaluateVisualRegression` judges caller-recorded screenshot comparisons against a team policy. The harness does not capture screenshots itself: record diffs however you already do (Playwright `toHaveScreenshot`, pixelmatch) and hand the counts in, or decode two PNGs yourself and use `compareRgbaPixels` over the raw RGBA buffers to get the diff count, ratio, max channel delta, and bounding box.

Rules that matter: the diff ratio is always recomputed from pixel counts, never trusted from the caller, and exactly at a threshold passes; thresholds are a policy default (`maxDiffRatio` 0.1%, optional `maxDiffPixels`) with per-snapshot overrides; a snapshot with no approved baseline fails until a human approves it, a missing actual always fails, and a baseline/actual dimension mismatch fails by name instead of being rescaled; masked dynamic regions can be capped (`maxMaskedRatio`) so masking most of the page cannot hide a regression; an allowlist suppression must carry a reason and an `expiresAt`, and at expiry the breach counts again with the entry named (allowlist never suppresses a missing actual or a dimension mismatch); against a previous run, diff-ratio growth beyond `regressionToleranceRatio` fails even inside the absolute threshold, so slow visual drift is caught early. Zero snapshots fails instead of passing vacuously, and malformed records are rejected fail-closed.

```bash
npm run build
node dist/cli.js visual --visual-comparisons examples/visual-comparisons.json --visual-policy examples/visual-policy.json --visual-previous examples/visual-previous.json --out reports/visual-example
# visual report: reports/visual-example/visual-report.md
# visual regression gate: fail
#   checkout/desktop diff ratio 2.0000% exceeds max 0.1000%; diff ratio regressed 0.1000% -> 2.0000% (tolerance 0.0500%) (25920 of 1296000 pixels differ)
#   checkout/mobile diff ratio regressed 0.0304% -> 0.1000% (tolerance 0.0500%)
#   promo/desktop has no approved baseline; approve the new snapshot before it can pass
```

In that example the home page is unchanged, checkout desktop blew through its threshold, checkout mobile is still inside its absolute ceiling but drifted past the regression tolerance, and the new promo snapshot has no approved baseline yet. A passing diff ratio does not prove the page looks right: thresholds are team policy, and anti-aliasing noise, font rendering, and animation frames are the caller's capture discipline (freeze animations, pin fonts and viewport).

## Diff-coverage gate

A global coverage percentage hides the only question a pull request needs answered: are the lines this change added tested? `evaluateDiffCoverage` judges caller-recorded per-file line sets — changed lines, executable lines, covered lines, the shape istanbul/c8/vitest exports already carry — against a team policy. The harness does not instrument code or run a coverage tool.

Rules that matter: diff coverage is recomputed from the line sets, never trusted from the caller, and exactly at a floor passes; two layers apply, `minDiffCoverage` (default 80%) globally and `minFileCoverage` (default 50%) per file with per-file overrides, so one well-tested file cannot carry an untested one; a changed file with no coverage data is UNKNOWN — its lines count in the denominator, contribute nothing, and are named, failing the gate unless `failOnUnknown: false` downgrades it to a warning (an explicit empty `coveredLines: []` is known-zero, a different fact); changed lines outside the supplied executable set (comments, blanks) are exempt and listed, and a pure deletion is exempt, with coverage reported as null rather than invented as 100% when nothing executable changed; exclusions for generated code must carry a reason and an `expiresAt`, after which the file counts again by name; against impact analysis, affected tests that did not execute for the coverage run flag the data as possibly stale (`failOnStaleCoverage`, default true). Zero changed files fails instead of passing vacuously, and malformed records are rejected fail-closed. `parseChangedLines("3,7-9")` expands compact line specs for hand-transcribed diffs.

```bash
npm run build
node dist/cli.js coverage --coverage-files examples/coverage-files.json --coverage-policy examples/coverage-policy.json --coverage-impact examples/coverage-impact.json --out reports/coverage-example --junit reports/coverage-example/junit.xml
# coverage report: reports/coverage-example/coverage-report.md
# diff coverage gate: fail
#   diff coverage 63.64% below min 80.00% (7 of 11 executable changed lines covered, 2 unknown)
#   src/legacy.ts coverage UNKNOWN for changed lines 5, 6: no coverage data recorded, counted as uncovered, never as covered
#   coverage may be stale: affected tests did not execute for this change: refund-flow (2 of 3 affected tests ran)
# junit report: reports/coverage-example/junit.xml
```

In that example checkout is 3/5 covered with lines 13-14 named uncovered, money is fully covered, legacy has no coverage data at all, a comment-only banner change and a pure deletion are exempt, and refund-flow never ran, so even the recorded numbers may not describe this change. The JUnit export is one testcase per file plus a global case (`tests="6" failures="2" skipped="2"` here), with uncovered and unknown line lists as properties. Line coverage does not prove the tests assert anything; branch and function coverage are out of scope for this layer, and thresholds are team policy.

## Mutation score gate

Line coverage proves code ran, not that tests would notice it breaking. `evaluateMutationScore` judges a mutation-testing run — `parseMutationReport` reads the Stryker / mutation-testing-elements JSON shape — against a team policy. The harness runs no mutation tool; it recomputes the score from the recorded mutants and never trusts a caller-supplied percentage.

Rules that matter: detected is Killed + Timeout, undetected is Survived + NoCoverage, and the covered score excludes NoCoverage so `minCoveredScore` can gate assertion strength separately from reachability; two floors apply, `minMutationScore` (default 80%) globally and `minFileScore` (default 50%) per file with per-file overrides, exactly at a floor passing; CompileError/RuntimeError mutants leave the denominator but fail the gate by default (`failOnInvalid`), so a run whose mutants never executed cannot inflate its score, while Ignored mutants are only named; equivalent mutants may be allowlisted by file + mutator + optional line, only with a reason and an `expiresAt` after which they count again by name, and an entry matching no survived mutant is named stale; against a baseline score (global and per file), a drop beyond `maxScoreRegression` fails and baseline files missing from the run are named. Zero mutants, or zero valid mutants after exclusions, fails with a null score instead of a vacuous pass, and malformed records (unknown status, duplicate mutant id, missing location) are rejected fail-closed. Survived mutants are listed by file and line for triage, and the report renders as Markdown or JSON with a gate exit code.

## Consumer-driven contract gate

Unit tests prove the provider works in isolation, not that it still satisfies what deployed consumers actually call. `evaluateContracts` judges caller-recorded consumer contracts and provider verification results — the shape a Pact-style broker already holds — and answers can-i-deploy for one provider version. The harness runs no broker and sends no requests.

Rules that matter: compatibility is exact-version, so a verification recorded against an older provider version is named stale and never carries forward to today's build; a contract with no verification against the gated version is `CONTRACT_UNVERIFIED` and fails, never counted as a pass, and a partially verified contract leaves the uncovered interactions unverified by name; a failed interaction is `CONTRACT_BROKEN`, named per interaction with the verifier's error detail, so a breaking API change fails CI before it breaks a deployed consumer; `deployedConsumers` scopes gating to the consumer versions in use (the rest are named not-deployed), and a deployed version with no contract supplied is unverified — the gate cannot prove compatibility it was never shown; waivers excuse one named consumer (optionally one version) with a reason and an `expiresAt`, at or past which the contract gates again, and a waiver that excused nothing is named stale; extra results and orphaned verifications are named, never silently dropped; an empty bundle fails instead of reporting a vacuous can-deploy, and malformed records are rejected fail-closed. `selectAffectedConsumers` is the impact-analysis seam: given the interactions a provider change touches (by description or request method/path), it names only the consumers that exercise them, so re-verification is scoped instead of re-running every consumer. The report renders as Markdown, JSON, or JUnit (one testcase per contract plus a global can-deploy case; waived and not-deployed are skipped with the reason named).

Worked example (real output): provider `orders-api` 2.0.0 breaks web-checkout's create-order interaction, and mobile-app was only ever verified against 1.9.0:

```
# Contract gate: fail

Provider orders-api 2.0.0 can deploy: no (0 verified, 1 broken, 1 unverified, 0 waived, 0 not deployed).

- broken: CONTRACT_BROKEN web-checkout@1.4.0 against provider 2.0.0: a request to create an order
  - failed: a request to create an order — expected status 201, got 400
- unverified: CONTRACT_UNVERIFIED mobile-app@3.1.0 against provider 2.0.0: no result for a request for an order (verification exists only for provider 1.9.0)
```

Scoping the fix to `POST /orders` selects only web-checkout for re-verification. The gate judges recorded results; it cannot tell whether a contract describes what the consumer really sends, only whether the provider was verified against it.

## Case generation

Template mode turns each accessible element into one candidate:

- **button** → visible + enabled assertions, click step
- **link** → visible assertion, plus an href pin when the snapshot carries one
- **textbox** → fill step with a typed sample value (`qa@example.com` for email fields), value round-trip assertion
- **heading** → visibility assertion

Candidates are deduplicated by role + name, sorted deterministically, and carry content-hash ids (`gen-<kind>-<sha256[:8]>`). `examples/page-snapshot.json` is the demo storefront snapshot (logged out, empty cart); `npm run demo` writes its validated candidates to `reports/candidates.json`.

LLM mode is an adapter seam, not a bundled model client: pass `generateCases(snapshot, { mode: "llm", llm })` with your own generator. Proposals are validated against the snapshot exactly like template output, and rejections come back with named reasons (off-page target, missing assertions, duplicate id, unknown kind).

## Honest boundaries

- **Template mode is not an LLM.** It is deterministic rules over accessible elements. The LLM mode exists as an injected-adapter interface with validation; no model client, API key handling, or network call ships in this repo.
- **Generated cases are candidates, not tests.** Accepted candidates still need a human (or a further harness step) to turn steps/assertions into Playwright code; the harness deliberately stops at validated, reviewable candidates.
- **The SUT is a demo.** Single-process Next.js app with a JSON file store and a mock PSP. Flake numbers here measure this suite against this demo on one machine; they are not a claim about any production system.
- **Flake math is intentionally simple.** Rate + transition count over the runs you give it; no statistical confidence modeling. `minRuns` guards against judging from a single observation, nothing more.
- **Flake budgets are policy, not statistics.** The gate compares observed rates against caller-supplied lines with no confidence modeling; with few runs a single flake can breach a tight suite budget, which is the point of the line but says nothing about the true flake rate.
- **The quarantine ledger is a document, not a CI feature.** It governs the quarantine list and the gate verdict; it does not skip tests by itself and is not a CI platform's native quarantine. Storing and committing the JSON ledger is the caller's job.
- **Impact analysis is a static graph, not coverage.** Dynamic imports, string-built paths, and runtime-read data files are invisible to it; the full-suite and dynamic-import fallbacks exist for exactly those holes, and a selective run is only as complete as the file set handed to `buildImpactIndex`.
- **Failure signatures are heuristics.** Normalization is deterministic and documented in `src/cluster.ts`, but it cannot prove two failures share a root cause, and a wording change in an error message splits one bug into two clusters. Empty-error clusters say the reporter captured nothing; they do not say the failures are related.
- **Accessibility results are caller-recorded.** The WCAG gate judges audit results you hand it; it launches no browser, runs no axe rules, and does not certify conformance. Automated coverage is partial by nature — incomplete results and manual checks remain the team's job.
- **Visual comparisons are caller-recorded.** The visual gate judges diff counts you hand it (or RGBA buffers you decoded); it captures no screenshots and a passing ratio does not prove the page looks right. Thresholds are team policy, and capture discipline (frozen animations, pinned fonts/viewport) is the caller's job.
- **Performance metrics are caller-recorded.** The perf gate judges numbers you hand it; it launches no browser and collects no web vitals, so a stale or mis-recorded metrics file gates on stale numbers. Budget values are team policy, not an industry standard.
- **Coverage records are caller-supplied.** The diff-coverage gate judges line sets you hand it; it instruments nothing, runs no coverage tool, and line coverage alone does not prove assertions exist.
- **Contract records are caller-supplied.** The contract gate judges contracts and verification results you hand it; it runs no Pact broker, sends no requests, and cannot tell whether a contract matches what the consumer really sends.
- **Mutation records are caller-supplied.** The mutation gate judges a Stryker-shaped report you hand it; it runs no mutation tool, and it cannot tell whether a survived mutant is equivalent — only whether the team allowlisted it with an unexpired reason.
- **JUnit is a Surefire-shaped subset.** `testsuites`/`testsuite`/`testcase` with `failure`, `skipped`, and `properties`; no `system-out`/`system-err`, attachments, or vendor extensions. Properties are how flake/quarantine state survives — consumers that ignore properties see only the gate-aligned pass/fail/skip mapping.
- **Serial e2e execution.** The demo's store is single-process, so the suite itself runs with one worker. Shard support is the planning and aggregation layer only: it balances a plan from historical durations and merges per-shard reports, but it does not execute shards in parallel — scheduling workers is the CI system's job.

## Tests

`npm test` runs the unit suite — 214 tests across consumer-driven contract gate (exact provider-version matching with stale verification naming, missing/partial verification never passing, broken interaction blocking, deployed-version scoping, waiver expiry boundary and staleness, affected-consumer selection by description and route, JUnit count reconciliation), mutation score gate (Timeout-as-detected and NoCoverage math, covered-score floor, exactly-at-floor boundary, invalid-mutant failure, equivalent-mutant allowlist expiry/staleness, baseline regression tolerance, Stryker JSON parsing), diff-coverage gate (global and per-file floors with exactly-at-floor boundary, UNKNOWN never counted as covered, pure-deletion and non-executable exemptions with null coverage, expiring exclusions, stale-coverage detection against impact analysis, JUnit count reconciliation, CLI coverage), visual regression gate (RGBA diff count/ratio/bounds, exactly-at-threshold boundary, missing baseline/actual, dimension mismatch, masked-ratio cap, allowlist expiry boundary, previous-run drift regression, CLI visual), accessibility audit gate (instance counting vs rule counting, level scope and AAA opt-in, allowlist expiry boundary, baseline fingerprint regression, incomplete policy, axe-core conversion, CLI a11y), performance budget gate (exactly-at-budget boundary, missing metric never treated as 0, regression delta recomputation with absolute floor, independent absolute/regression switches, JUnit count reconciliation, CLI perf and flake composition), failure clustering (volatile-part normalization to one signature, distinct empty-error variants, cross-run/shard counts, first-seen recomputation, quarantine overlap naming, sort tie-break, JUnit `clusterId` properties, CLI cluster over runs and shards), flake budget gate (exactly-at-budget boundary, insufficient-data denominator exclusion, quarantined-share recomputation, per-test hard cap naming, CLI `--flake-budget` on flake and shard-merged merge), JUnit XML export (gate-aligned verdict mapping, JSON count reconciliation, escaping/sanitizing golden, per-shard merge suites, CLI `--junit`), test impact analysis (transitive selection, reason chains, unknown/config full-suite fallback, smoke and dynamic-import rules, CLI report), shard planning/aggregation (duration balance, unknown-duration estimation, cross-shard conflicts and flake flagging), flake math (including the strict-threshold boundary), quarantine lifecycle governance (expiry/grace boundaries, budget modes, fix-verification streaks, ledger round-trip), generation determinism and validation rejections, Playwright JSON parsing, report rendering, and CLI file outputs. `npm run test:e2e` runs the six Playwright specs against the demo. Mutation checks for this repo: reversing the quarantine comparison (`>` → `<`) turns 4 quarantine tests red; removing the expiry check in `evaluateQuarantineGovernance` turns 4 governance tests red.

Local verification on 2026-12-20 (Node v24.22.1, Chromium headless shell): e2e suite 6/6 and a 3-run flake session (`npm run flake -- --runs 3`) reporting 6 stable-pass, 0 quarantined, gate exit 0. Unit suite 44/44 and `tsc --noEmit` clean as of 2026-12-22; 59/59 with shard planning/aggregation as of 2026-12-25 (mutation check: count-even assignment in place of duration balancing turns 4 shard tests red); 69/69 with test impact analysis as of 2026-12-26 (mutation check: removing the unknown-file fallback turns 2 impact tests red); 81/81 with JUnit XML export as of 2026-12-27 (mutation check: rendering a quarantined flake as a pass turns 3 junit tests red); 92/92 with the flake budget gate as of 2026-12-28 (mutation check: treating exactly-at-budget as a breach turns 4 flake-budget tests red); 105/105 with failure clustering as of 2026-12-29 (mutation check: removing path stripping from signature normalization turns 6 cluster tests red); 117/117 with the performance budget gate as of 2026-12-29 (mutation check: treating a missing metric as 0 turns 3 perf tests red); 134/134 with the accessibility audit gate as of 2026-12-30 (mutation check: counting rules instead of node instances turns 5 accessibility tests red); 158/158 with the visual regression gate as of 2026-12-30 (mutation check: treating exactly-at-threshold as a breach turns 1 visual test red); 176/176 with the diff-coverage gate as of 2026-12-31 (mutation check: counting unknown coverage as covered turns 3 diff-coverage tests red); 198/198 with the mutation score gate as of 2027-01-01 (mutation check: no longer counting Timeout as detected turns 1 mutation-score test red); 214/214 with the consumer-driven contract gate as of 2027-01-02 (mutation check: counting a missing verification as verified turns 4 contract tests red).
