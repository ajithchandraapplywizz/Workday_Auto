# Cross-Cutting Principles (Workday Auto)

1. **Additive-Only Isolation**: Never modify existing working production logic (`engine.mjs`, `queue_daemon.mjs`, `submissionWorkerPool.mjs`, `clusterBatchRunner.mjs`, `clientAnswer.mjs`, `supabaseClient.mjs`) unless explicitly instructed by the developer.
2. **Workday-Only Scope**: All automation, adapters, and diagnostics target `*.myworkdayjobs.com` only.
3. **Zero Local Screenshots**: Never write screenshots to disk; inspect cloud URLs (`application_submitted_screenshot_url`, `screenshot_path`) or in-memory `Buffer`s only.
4. **Verify Before Advancing**: Run `node --check` and `node --test` on every new `.mjs` module before marking a task complete.
5. **No Hallucinated Compliance Answers**: Never guess EEO, race, gender, disability, veteran, or work authorization values.
