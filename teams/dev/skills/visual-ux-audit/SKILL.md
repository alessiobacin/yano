---
name: visual-ux-audit
description: Use when judging how an interface looks and feels from screenshots: layout, text, colour, spacing, states, responsive sizes and clarity of the flow. A checklist to walk every screen, not a test of features. Do not use for work outside this skill's job.
---

# Visual and UX audit from screenshots

Walk every screen reachable by a user. Nine measures, in this order, and the second group only when the whole first group passes. Look at the screenshot, not at the code. For each screen go through the list and write only what is wrong.

1. Desktop first: 1280×800, 1440×900, 1920×1080.
2. Then phone and tablet, opened with mobile emulation (`playwright-cli open --mobile`: touch, `hover: none`), never a narrow window: 360×740, 390×844, 430×932, 844×390 (landscape), tablet 820×1180 and 1180×820.
3. A measure you did not try is **not** passed. Put a table in the report: every measure, its outcome (passed / failed / not tried and why), and what you did not try at all. After a fix made for the phone, check the desktop again: regressions live there.

Mobile means functions too, not only looks: the menu opens and closes, the keyboard does not cover a field, modals fit, fixed bars do not cover content, there is no horizontal scrolling, and anything that only worked on hover has a touch equivalent or is hidden on purpose.

`--mobile` is Chromium emulation (touch, `hover: none`, device pixel ratio 3 for every phone and tablet measure), **not a real device** and not WebKit. Safari and iPhone are not proved: say so in the report instead of implying it.

## Layout and rendering
- Overlapping, cut-off or hidden elements; text running out of its box; horizontal scrollbar that should not be there.
- Misaligned columns, uneven spacing, elements that jump when the page finishes loading.
- Images broken, stretched, blurry or missing; icons that are the wrong ones or missing.
- Fixed bars (header, footer, cookie banner) covering content; modals that do not fit the phone.

## Text
- Typos, English mixed with Italian, placeholder text (lorem ipsum, "Test", "undefined", "null", "NaN"), raw keys or codes shown to users.
- Truncated labels, wrong plurals, dates, numbers and currency not in Italian format when the app is Italian.
- Error and success messages: present, understandable, saying what to do next.

## Colour and readability
- Low contrast text, light grey on white, text on photos; links not recognisable as links.
- Colour as the only signal (red/green only). Disabled and active states that look the same.
- Small tap targets on the phone (under 44 px), items too close to each other, text or bars covered by the virtual keyboard.
- Hover-only affordances (tooltips, menus, revealed actions) that do not exist on touch.

## Interaction states
- Hover, focus (visible ring when using the keyboard), pressed, disabled, loading (spinner or skeleton, not a frozen screen), empty state (says what to do), error state.
- Buttons that look clickable but do nothing, and things that are clickable but do not look it.

## Flow and clarity
- Can a new user tell where they are and what the main action is? Is the next step obvious? Are there dead ends without a way back?
- Same thing named in the same way everywhere. Forms: labels, required marks, sensible order, helpful validation next to the field.
- Anything that makes the user lose work (no confirmation before deleting, leaving a form without warning).

## Severity
- **Blocker**: a main flow cannot be completed.
- **Major**: wrong result, data not saved, a feature unusable on a size or state.
- **Minor**: visual defect or confusing text that does not stop the user.
- **Polish**: small improvement.
Write each finding with the screen, the size, what you saw and what a user would expect, and give it to the UI defect report skill.

## Usability review (turns findings into suggestions)
For every main task (sign up, find something, create, edit, pay, delete, contact), count the steps and the moments of doubt and ask:
- Is the goal clear within five seconds, and is the primary button the most visible?
- Could a step be removed, a field pre-filled, a default chosen, a long form split in steps?
- Does every action give feedback (saved, error, progress) and can mistakes be undone or corrected easily?
- Are labels in the user's words, is the same thing called the same everywhere, are empty states and errors helpful?
- Is it comfortable on the phone with one thumb, and with the keyboard only?
Each "no" becomes a UX suggestion in the report (see the UI defect report skill): problem seen, why it hurts, proposed change, impact, effort.
