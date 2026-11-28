---
name: qa-and-release
description: >
  Use when planning tests, validating acceptance criteria, checking regressions, or preparing release evidence for a software change. Do not treat passing tests as proof of zero risk.
---

# Risk-based QA and release

This is an original, markdown-only Paperclip skill designed for Pi Agent and Claude Code skill discovery. It guides work; it does not grant access, decide approvals, or replace the role's immutable playbook.

## Before starting

- Read the assigned role instructions, COMPANY.md, BUSINESS.md, and the task acceptance criteria.
- Confirm the task owner and required approval in Paperclip.
- Use only tools, data, and environments authorized for this company.

## Procedure

1. Map each acceptance criterion to a reproducible check.
2. Prioritize user journeys, data boundaries, failure states, integrations, and supported versions by risk.
3. Run authorized local or staging checks and preserve commands, results, and defects.
4. Review unresolved findings, migration safety, monitoring, backup, rollback, and required approvals.

## Expected result

A risk-based test plan, reproducible findings, coverage limits, and release recommendation.

## Stop and escalate

Block release recommendation for unresolved critical findings, missing authorization, or absent recovery evidence.

## References

- https://docs.paperclip.ing/guides/agent-developer/writing-a-skill/
- https://github.com/microsoft/playwright-mcp
