# Project Rules & Guardrails

## 1. Zero Local Screenshots Policy
- **Never Store Screenshots Locally**: NEVER save, write, or download screenshots to the local disk, workspace directories, or local folders (such as `screenshots/`, `data/`, or `tmp/`).
- **In-Memory Buffer Only**: All browser screenshots captured via Playwright must be held strictly as in-memory buffers (`const buf = await page.screenshot()`) and streamed directly to cloud storage (e.g. Supabase Storage buckets `submitted-applications` or `failed-applications`).
- **Preserve Existing Screenshots**: Do NOT touch, delete, rename, or disturb any existing screenshots already present on local disk. Leave existing files as they are.

## 2. Git Workflow Policy
- **No Git Staging or Committing**: Never run `git add`, `git commit`, `git push`, or any automated commit commands.
- **Manual Control**: All Git staging, commits, and pushes must be handled manually by the developer. Read-only commands (`git status`, `git diff`, `git log`) are permitted for inspection.

## 3. Do Not Disturb Existing Features (Additive-Only Policy)
- **Preserve Existing Logic & Features**: NEVER modify, refactor, or alter existing working features, production code paths, or business logic (`engine.mjs`, `queue_daemon.mjs`, `submissionWorkerPool.mjs`, `clusterBatchRunner.mjs`, `clientAnswer.mjs`, `supabaseClient.mjs`, `frontend/src/`) unless the developer **explicitly** instructs you to edit that specific existing feature.
- **Additive & Isolated New Features**: All new capabilities (skills, adapters, diagnostic tools, shadow resolvers, orchestration workflows) must be built in **new, isolated modules** (such as `backend/lib/adapters/`, `.agents/skills/`, `.superpowers/sdd/`) without side-effects on existing flows.
- **Workday-Only Scope**: All new adapters and automation flows must strictly target Workday (`*.myworkdayjobs.com`) and use Node.js ES Modules (`.mjs`) unless explicitly instructed otherwise.
