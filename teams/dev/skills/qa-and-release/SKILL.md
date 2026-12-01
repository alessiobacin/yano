---
name: qa-and-release
description: >
  Use when planning tests, validating acceptance criteria, checking regressions, or preparing release evidence for a software change. Do not treat passing tests as proof of zero risk.
---

# Risk-based QA and release

## Before starting

- Read the assignment, the plan, the repository instructions and the acceptance criteria.
- Use only the tools, data and environments the task grants.

## Procedure

1. Map each acceptance criterion to a reproducible check.
2. Prioritize user journeys, data boundaries, failure states, integrations, and supported versions by risk.
3. Run authorized local or staging checks and preserve commands, results, and defects.
4. Review unresolved findings, migration safety, monitoring, backup, rollback, and required approvals.
5. Build fake credentials in tests piece by piece (`["sk", "finta", tag].join("-")`), never as the whole string: git history keeps it and secret scanners read it as a real secret.

## Expected result

A risk-based test plan, reproducible findings, coverage limits, and release recommendation.

## Stop and escalate

Block release recommendation for unresolved critical findings, missing authorization, or absent recovery evidence.

## References

- https://github.com/microsoft/playwright-mcp
