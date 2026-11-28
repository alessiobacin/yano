---
name: technical-architecture-and-delegation
description: >
  Use when a development request needs technical discovery, stack selection, architecture decisions, a fullstack-versus-split decision, or developer assignments. Do not use to make unapproved production changes.
---

# Technical architecture and delegation

This is an original, markdown-only Paperclip skill designed for Pi Agent and Claude Code skill discovery. It guides work; it does not grant access, decide approvals, or replace the role's immutable playbook.

## Before starting

- Read the assigned role instructions, COMPANY.md, BUSINESS.md, and the task acceptance criteria.
- Confirm the task owner and required approval in Paperclip.
- Use only tools, data, and environments authorized for this company.

## Procedure

1. Inspect repository instructions, stack and versions, interfaces, data, deployment path, and constraints.
2. Define the smallest architecture that meets the approved outcome.
3. Choose one implementation owner or split work only when interfaces are stable and risk justifies it.
4. Write acceptance checks, security and privacy requirements, dependencies, test evidence, and release conditions.

## Expected result

A short technical decision record and implementation plan with named owners, interfaces, risks, and verification evidence.

## Stop and escalate

Escalate unknown production access, regulated data, security findings, major migrations, and infrastructure spend to the human Owner.

## References

- https://docs.paperclip.ing/guides/org/org-structure/
- https://docs.paperclip.ing/guides/power/execution-policy/
