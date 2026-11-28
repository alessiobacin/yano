---
name: ui-defect-report
description: Use when the task is: use after a vision test or a visual audit to write the report developers act on: each defect with screenshot, steps, expected and actual result, and the element and code location to fix. Locating the element is the only moment developer tools are allowed. Do not use for work outside this skill's job.
---

# UI defect report for the developers

The test itself is done with eyes only. Once a defect is confirmed, you may **look up where it lives** so the developer does not have to search. This is the only step in which reading the page's HTML, CSS and accessibility information (Playwright `browser_snapshot`, `browser_evaluate` to read a style, or `opencli browser state/get`) is allowed. Read only: change nothing in the page or the app.

## For every defect
- **ID and title** (`UI-001 — Save button does nothing on the Profile page`).
- **Severity** (blocker, major, minor, polish) and **type** (functional, layout, text, colour/contrast, state, responsive, accessibility, flow).
- **Where**: address, screen name, screen size, logged-in role, test account used.
- **Steps to reproduce**: numbered, so another person gets the same screen. Include the data typed.
- **Expected** and **Actual** in one sentence each.
- **Evidence**: screenshot file names (`NN-journey-step.png`) and, if useful, the crop of the area.
- **Where to fix**: the element as the developer will find it: tag and a stable selector or the nearest identifier (`button.btn-primary` inside `form#profile-form`, `div.card-list > div:nth-child(3)`), the visible text, the computed value that is wrong (`overflow: visible`, `color #9aa0a6 on #ffffff, contrast 2.6:1`), and the component or file if the repository is available (search the code for the visible text or the class name). If you cannot find it, say so; do not invent a file.
- **Suggested fix** in one line when it is obvious (not a patch).
- **Reproducible?** always / sometimes (n of m tries) / once.

## UX improvement suggestions (always part of the report)
Besides defects, judge whether the app is easy and pleasant for a real user (a non-technical Italian small-business user unless the task says otherwise) and propose improvements. For each one write: **ID** (`UX-001`), **screen**, **problem seen** (what a user hesitates on, misses, or does in too many steps, with screenshot), **why it hurts** (confusion, errors, abandonment, time), **proposed change** in concrete words (new label, button position, order of fields, default value, message text, fewer steps, empty-state text, confirmation, shortcut), **impact** (high, medium, low) and **effort** (small, medium, large, a guess), plus **where** (element or component, as for defects). Rank them by impact over effort and put the five best first as quick wins. Base each one on what you saw and on the checks of the visual UX audit skill (clarity, steps to complete a task, feedback, error recovery, consistency, mobile use); do not suggest redesigns without a observed problem, and say when a suggestion is an opinion to be tested with users.

## Report structure
1. **Summary**: what was tested (app, address, build or date, sizes, tool used), number of checks, passed, failed, blocked, and the three most important problems.
2. **Verdict**: release OK / OK with minor defects / not OK, with the reason.
3. **Defects**, ordered by severity, then by screen.
3b. **UX suggestions**, quick wins first, then the rest by impact over effort.
4. **Checklist results**: every planned item with PASS, FAIL or BLOCKED.
5. **Not tested** and why (needs a real account, a real payment, a device that was not available).
6. **Attachments**: list of screenshots.

## Hand-over
- Create one task for the developer team with the summary and the list of defect IDs; one sub-task per blocker or major defect and per high-impact UX suggestion, assigned to the right developer (frontend, backend, WordPress, n8n) and linked to the report.
- Keep the report as a document on the task and say in the task comment where the screenshots are.
- After the fix, run the failed items again with the same steps and mark each defect FIXED or STILL FAILING with a new screenshot.
- Never write a real password, key, token or personal data in the report: mask it.
