# agentic-qa-harness

A Playwright-based agentic QA harness in TypeScript: a real end-to-end suite over a full-stack checkout demo, deterministic AI-assisted candidate case generation from page snapshots, and flake-rate detection with quarantine gating over repeated runs.

The system under test is [nextjs-checkout-demo](https://github.com/ToniAdreal/nextjs-checkout-demo) (Cartline): credential auth, a storefront cart, and a mock-PSP checkout flow with signed callbacks. No real money moves anywhere in either repo.

## What it demonstrates

- **Playwright e2e suite** (`e2e/checkout.spec.ts`) — six specs covering the demo's critical flows: unauthenticated `/orders` redirect to `/login`, registration + add-to-cart with cart total, checkout → simulated PSP capture → refund from the orders page, wrong-password rejection, unauthenticated checkout guidance, and template case generation against the live page. Each test registers a fresh user; the suite runs serially with retries disabled so outcomes stay raw for flake detection.
- **AI-assisted case generation** (`src/generate.ts`) — from a page snapshot (accessible elements: role + name, DOM summary and accessibility-tree inputs), the harness generates candidate supplementary cases. The default mode is a **deterministic template generator**: same snapshot in, byte-identical candidates out, so CI never depends on an online model. An optional LLM mode takes an injected generator adapter; whatever it proposes must still pass snapshot validation (target element must exist on the page, assertions required, duplicate ids rejected) before it can enter a suite. Generated output is never auto-accepted.
- **Flake detection** (`src/flake.ts`, `src/report.ts`) — repeated runs are aggregated per test: a test that both passed and failed is flaky with `flakeRate = fails / (passes + fails)`; a test that failed every run is a stable failure (real breakage), never a flake. Flaky tests above the threshold (strictly greater, default 10%) are quarantined in the report; tests with too few observations are `insufficient-data` and are never quarantined. The CI gate fails on stable failures only.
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
- **Serial e2e execution.** The demo's store is single-process, so the suite runs with one worker; parallel-shard aggregation is out of scope.

## Tests

`npm test` runs the unit suite — 29 tests across flake math (including the strict-threshold boundary), generation determinism and validation rejections, Playwright JSON parsing, report rendering, and CLI file outputs. `npm run test:e2e` runs the six Playwright specs against the demo. The mutation check for this repo: reversing the quarantine comparison (`>` → `<`) turns 4 quarantine tests red.

Local verification on 2026-12-20 (Node v24.22.1, Chromium headless shell): unit suite 29/29, `tsc --noEmit` clean, e2e suite 6/6, and a 3-run flake session (`npm run flake -- --runs 3`) reporting 6 stable-pass, 0 quarantined, gate exit 0.
