---
name: fada
description: Workday Auto Filtered & Application Diagnostics Analyzer. Use when diagnosing failed_jobs, ready_for_review vs submitted counts in job_distributions, scanned_jobs coverage, or auditing cloud failure screenshot URLs without writing any files to local disk.
---

# FADA (Workday Filtered & Application Diagnostics Analyzer)

Read-only diagnostic skill adapted for **Workday Auto** (`*.myworkdayjobs.com`).

## Invocation Modes

| Mode | Command | Purpose |
| :--- | :--- | :--- |
| `all` | `node .agents/skills/fada/scripts/fada-engine.mjs --action=all --since=today` | Runs both distribution/filter and failure diagnostics. |
| `filter` | `node .agents/skills/fada/scripts/fada-engine.mjs --action=filter --since=yesterday` | Audits `batch_job_queue`, `scanned_jobs`, and `job_distributions` status counts. |
| `failed` | `node .agents/skills/fada/scripts/fada-engine.mjs --action=failed --since=2026-12-08` | Groups `failed_jobs` by `failed_at_step` / `failure_reason` and lists cloud `screenshot_path` URLs. |

## Time Range Parameter (`--since`)
Supports `today`, `yesterday`, or `YYYY-MM-DD` (interpreted in Asia/Kolkata IST, UTC+5:30).

## Zero Local Screenshots Compliance
- This skill **NEVER** downloads or writes screenshots to local disk (`screenshots/`, `data/`, `tmp/`).
- It reports only cloud storage references (`screenshot_path`, `application_submitted_screenshot_url`) from Supabase.
- It is strictly **read-only** against Supabase (`SELECT` only; no mutations).
