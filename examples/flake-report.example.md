# Flake report — example input (examples/flake-input)

Generated: 2026-12-20T02:37:32.838Z
Runs analyzed: 3 · quarantine threshold: flake rate > 10.0% · min runs for a verdict: 2

## Summary

- Tests: 4 (stable-pass 1, stable-fail 1, flaky 1, insufficient-data 1)
- Quarantined: 1

## Quarantine list

| testId | title | runs | passes | fails | flake rate | transitions | verdict | quarantined |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| checkout-flow | checkout, capture, refund | 3 | 2 | 1 | 33.3% | 2 | flaky | yes |

## Stable failures

| testId | title | runs | passes | fails | flake rate | transitions | verdict | quarantined |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| broken-refund | refund button | 3 | 0 | 3 | 0.0% | 0 | stable-fail | no |

## Per-test results

| testId | title | runs | passes | fails | flake rate | transitions | verdict | quarantined |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| checkout-flow | checkout, capture, refund | 3 | 2 | 1 | 33.3% | 2 | flaky | yes |
| broken-refund | refund button | 3 | 0 | 3 | 0.0% | 0 | stable-fail | no |
| new-case | newly added case | 1 | 1 | 0 | 0.0% | 0 | insufficient-data | no |
| steady-redirect | unauthenticated redirect | 3 | 3 | 0 | 0.0% | 0 | stable-pass | no |

Flake rate = fails / (passes + fails) for tests that both passed and failed, else 0.
Quarantine applies when flake rate is strictly greater than the threshold.
