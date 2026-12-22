# Workday Auto — Plain-English Daily Progress & File Change Notes

> **How to use this file:** Every time a feature, bug fix, or infrastructure change is made, add a short plain-English entry under today's date explaining **what changed**, **why**, and **which files were touched**, so anyone joining or reviewing the project can understand the progress at a glance.

---

## Current Snapshot (As of 2026-12-22)

- **Database:** Migrated from Supabase PostgreSQL to **AWS RDS PostgreSQL 17.12** (`workday-automation.ct44uiscgyi8.ap-south-1.rds.amazonaws.com`, database `workday_automation`, `ap-south-1`), with all 17 `public` tables and live data verified (`86,801` `client_questions`, `9,825` `qa_bank`, `3,369` `job_distributions`, `565` `clients`, etc.).
- **File Storage (Resumes & Screenshots):** S3 bucket **`applywizz-workday-storage-ap-south-1`** created in `ap-south-1` with public-read bucket policy; awaiting IAM `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` to run `migrate_supabase_to_s3.mjs` and copy existing files from Supabase Storage.
- **App Code:** Backend and Frontend updated to talk directly to AWS RDS (`pg` + `/api/db` bridge) and AWS S3 (`s3Storage.mjs`).

---

## 2026-12-22 — Full AWS RDS Database Migration & App Cutover (Supabase → AWS RDS + S3)

### What We Did Today (In Plain English)
1. **Migrated the full database from Supabase to AWS RDS (`workday_automation`)**:
   - Exported the `public` schema and all rows from Supabase into `supabase_public.dump` (~18.1 MB).
   - Enabled `uuid-ossp`, `pgcrypto`, and `pg_trgm` on AWS RDS, restored all 17 tables, recreated `client_questions_question_trgm_idx`, and removed the leftover `trg_mirror_submission_task_to_job_distributions()` function.
   - Verified row counts across all core tables and connected **pgAdmin 4** to view tables visually.
2. **Created the AWS S3 storage bucket in `ap-south-1`**:
   - Created `applywizz-workday-storage-ap-south-1` in Mumbai (`ap-south-1`) with public-read `s3:GetObject` bucket policy so dashboard proof screenshots load directly.
3. **Updated the Backend to use AWS RDS (`pg`) & S3 instead of Supabase**:
   - Built a drop-in PostgreSQL query adapter (`pgClient.mjs`) so all existing `.from()`, `.rpc()`, `.storage`, and PostgREST `request()` calls run directly against AWS RDS over SSL.
   - Added an HTTP bridge (`dbApiRouter.mjs`) mounted on `queue_daemon.mjs` (`/api/db`, `/api/rpc`) so the React frontend can query AWS RDS without exposing DB credentials in the browser.
   - Fixed an AWS RDS SSL certificate chain error (`SELF_SIGNED_CERT_IN_CHAIN`) by stripping `sslmode=` from `DATABASE_URL` inside `pgClient.mjs` when `ssl: { rejectUnauthorized: false }` is active.
   - Verified live CRUD (`SELECT`, `INSERT`, `UPDATE`, `DELETE`), `.or()` filters, `pgRestRequest()`, `/api/db`, and `RPC` directly against AWS RDS.
4. **Updated the Frontend to use the Backend API & Polling**:
   - Updated the frontend client (`frontend/src/config/supabase.js`) to route queries and RPCs to `VITE_BACKEND_URL` (`/api/db`, `/api/rpc`) and storage URLs to `VITE_AWS_S3_PUBLIC_BASE_URL`.
   - Added a 5-second visibility-aware polling interval in `DeveloperDashboard.jsx` to replace Supabase Realtime subscriptions.

### Files Created / Changed Today
| File | Simple Explanation of Change |
|---|---|
| `backend/lib/pgClient.mjs` *(new)* | Connects directly to AWS RDS via `pg.Pool`, translates `.from()`, `.rpc()`, and `request()` calls to parameterized SQL, and delegates `.storage` to S3. |
| `backend/lib/dbApiRouter.mjs` *(new)* | Adds `POST /api/db` and `POST /api/rpc` HTTP endpoints so the React frontend can query AWS RDS through the backend. |
| `backend/tests/pgClient.test.mjs` *(new)* | Unit tests checking SQL identifier safety, `DATABASE_URL` detection, adapter methods, and `/api/db` HTTP routing (4/4 passing). |
| `backend/lib/supabaseClient.mjs` | Updated `assertRequiredEnv()`, `isSupabaseConfigured()`, `supabase`, and `request()` to use `pgClient.mjs` whenever `DATABASE_URL` is set. |
| `backend/lib/s3Storage.mjs` | Exported `getS3Env()` so `pgClient.mjs` can build public S3 URLs. |
| `backend/scripts/migrate_supabase_to_s3.mjs` | Replaced `while (true)` pagination loop with a bounded `for` loop (`maxPages = 10000`) to clear the precheck unbounded-loop warning. |
| `backend/scripts/queue_daemon.mjs` | Mounted `handleDbApiRequest` (`/api/db`, `/api/rpc`) on the daemon HTTP server and switched its DB client to `supabaseClient.mjs`. |
| `backend/lib/activeClientsSyncService.mjs`, `adminDashboard.mjs`, `adminStatsService.mjs`, `authService.mjs`, `dashboardApplications.mjs`, `dashboardStats.mjs`, `evidenceRetriever.mjs`, `mfaAuth.mjs`, `submissionScreenshotService.mjs`, `submissionTaskService.mjs`, `submissionWorkerPool.mjs`, `unifiedStatsService.mjs`, `workerPool.mjs` | Replaced separate `createClient(SUPABASE_URL, ...)` instances with the shared client from `supabaseClient.mjs` so everything uses AWS RDS. |
| `backend/lib/clusterBatchRunner.mjs`, `resolvingWorkerPool.mjs`, `tokenUsage.mjs` | Replaced direct `/rest/v1/` HTTP calls with `request()` from `supabaseClient.mjs` so they execute against AWS RDS via `pg`. |
| `frontend/src/config/supabase.js` | Routes `.from()`, `.rpc()`, and `.storage` to the Railway backend `/api/db`, `/api/rpc`, and `VITE_AWS_S3_PUBLIC_BASE_URL`. |
| `frontend/src/pages/DeveloperDashboard.jsx` | Added 5-second polling for dashboard data to replace Supabase Realtime. |

---

## Pre-Cutover Local Work (Between 2026-12-20 and 2026-12-22)

### What Was Prepared Before Today's RDS Cutover
- Built the AWS S3 storage adapter and one-time Supabase Storage → S3 migration script (streaming buffers in-memory with zero local disk writes) and updated resume/screenshot URL resolution in the frontend and backend.

### Files Involved
| File | Simple Explanation of Change |
|---|---|
| `backend/lib/s3Storage.mjs` *(new)* | Handles S3 object key building, public URL generation, and in-memory buffer uploads via `@aws-sdk/client-s3`. |
| `backend/scripts/migrate_supabase_to_s3.mjs` *(new)* | Copies objects from Supabase Storage buckets (`client-resumes`, `submitted-applications`, `failed-applications`) to S3 and rewrites DB URLs. |
| `backend/tests/s3Storage.test.mjs` *(new)* | Unit tests for S3 key/URL helpers. |
| `backend/lib/applyWizzResume.mjs`, `frontend/src/services/api.js`, `backend/.env.example` | Added S3 upload/URL support (`AWS_S3_*` and `VITE_AWS_S3_PUBLIC_BASE_URL`). |

---

## 2026-12-20 — CI/CD & Quality Fixes (`6611bcc`, `b1ee975`)

### What Changed
- Fixed a CI/CD test issue and minor quality check in the daemon startup and root entry point, and recorded recovery logs.

### Files Changed
- `backend/scripts/queue_daemon.mjs`, `index.js`, `logs/recovery.jsonl`

---

## 2026-12-17 — Browser Memory Reduction & Container Stability (`e1afefe`, `df73802`)

### What Changed
- Reduced browser memory usage by introducing a shared browser pool and page memory manager, and capped active browsers to prevent container crashes (`pthread_create` / OOM).

### Files Changed
- `backend/lib/pageMemoryManager.mjs`, `backend/lib/sharedBrowserPool.mjs`, `backend/lib/browserLifecycle.mjs`, `backend/config/pipelineConfig.mjs`, `backend/lib/submissionWorkerPool.mjs`, `backend/lib/workerPool.mjs`, `backend/tests/sharedBrowserPool.test.mjs`

---

## 2026-12-15 — Error Feedback & Re-Resolve Bypass (`425f630`)

### What Changed
- Integrated error feedback visualization and re-resolve bypass handling during Workday form error recovery.

### Files Changed
- `backend/lib/discovery.mjs`, `backend/lib/engine.mjs`, `backend/lib/miniDomAgent.mjs`, `backend/lib/workdayErrorRepair.mjs`
