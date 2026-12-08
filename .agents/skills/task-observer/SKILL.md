---
name: task-observer
description: Monitors multi-step Workday Auto tasks for skill improvement opportunities, recurring DOM/queue/resolver friction, and guardrail adherence. Captures verified patterns into .ai/skill-observations/ so mistakes are not repeated across sessions.
---

# Task Observer — Workday Auto Continuous Skill & Workflow Observer

Adapted from the `task-observer` ("One Skill to Rule Them All") methodology for **Workday Auto**.

## Pinned Observation Workspace
All observations for this repository are pinned to ONE stable project path:
- Principles: `.ai/skill-observations/cross-cutting-principles.md`
- Observation Log: `.ai/skill-observations/observation-log/` (one numbered Markdown file per finding, e.g. `0001-<slug>.md`)

## When to Record an Observation
Record a short Markdown entry in `.ai/skill-observations/observation-log/` whenever you notice:
1. A Workday DOM quirk, dropdown/spinbutton failure, or tier-resolution edge case that required debugging.
2. A repeated instruction or guardrail friction (e.g., accidental attempt to touch existing production files or write local screenshots).
3. A reusable adapter or verification pattern that should be promoted into a skill or cross-cutting principle.

## Observation Entry Format
```markdown
# NNNN: Short Title
- **Date**: YYYY-MM-DD
- **Context**: File/stage involved (Stage 1 Scan / Stage 2 Resolve / Stage 3 Submit / Diagnostics)
- **Observation**: What happened or failed.
- **Rule / Fix**: Concrete guardrail or pattern to follow going forward.
```

## Non-Negotiable Constraints
- Never write observations to `screenshots/`, `data/`, or `tmp/`.
- Never modify existing production code when recording observations.
- Never run `git add`, `git commit`, or `git push`.
