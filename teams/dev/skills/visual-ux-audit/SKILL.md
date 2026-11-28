---
name: visual-ux-audit
description: Use when judging how an interface looks and feels from screenshots: layout, text, colour, spacing, states, responsive sizes and clarity of the flow. A checklist to walk every screen, not a test of features. Do not use for work outside this skill's job.
---

# Visual and UX audit from screenshots

Walk every screen reachable by a user, at three sizes: desktop (1440×900), tablet (820×1180) and phone (390×844). Look at the screenshot, not at the code. For each screen go through the list and write only what is wrong.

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
- Small tap targets on the phone (under about 44 px), items too close to each other.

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
