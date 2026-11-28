---
name: nextjs-development
description: >
  Use when implementing or reviewing a Next.js feature, route, server action, API boundary, rendering behavior, or performance issue. Do not assume a router, runtime, cache, or Next.js version.
---

# Next.js development

This is an original, markdown-only Paperclip skill designed for Pi Agent and Claude Code skill discovery. It guides work; it does not grant access, decide approvals, or replace the role's immutable playbook.

## Before starting

- Read the assigned role instructions, COMPANY.md, BUSINESS.md, and the task acceptance criteria.
- Confirm the task owner and required approval in Paperclip.
- Use only tools, data, and environments authorized for this company.

## Procedure

1. Read package manifests and repository guidance to identify Next.js version, App/Pages Router, runtime, and test setup.
2. Keep server-only secrets and privileged logic out of client bundles.
3. Follow the existing data-fetching, caching, authentication, and route patterns.
4. Use Next.js DevTools only when the documented version and local development-server prerequisites are met; verify behavior with project checks.

## Expected result

A version-aligned implementation or review with server/client boundaries and test evidence.

## Stop and escalate

Escalate new database, authentication, runtime, or deployment choices that exceed task scope.

## References

- https://nextjs.org/docs/app/guides/ai-agents
- https://nextjs.org/docs/app/guides/mcp
- https://github.com/vercel/next.js/tree/canary/skills
