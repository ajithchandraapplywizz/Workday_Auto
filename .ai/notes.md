# Workday Auto — Plain-English Daily Progress & File Change Notes (`ajithchandra/dev`)

## 2026-12-23 — Branch `ajithchandra/dev`: AWS RDS & S3 Cutover + Live CRUD Verification

### What We Did
- Wired `ajithchandra/dev` to **AWS RDS (`pg`)** and **AWS S3 (`s3Storage.mjs`)** around `ajithchandra/dev`'s own workflow (preserving its existing config such as `ZOHO_MAIL_READER_HOST`).
- Updated `DevDashboard.jsx`, `DeveloperDashboard.jsx`, `api.js`, and `supabase.js` to route queries/RPCs through `/api/db` & `/api/rpc`, use `VITE_AWS_S3_PUBLIC_BASE_URL`, and poll every 5s.
- Ran live AWS RDS CRUD (`SELECT`, `INSERT`, `UPDATE`, `DELETE`), `.or()`, `pgRestRequest()`, `/api/db`, `RPC`, `pgClient.test.mjs` (4/4), syntax checks, and `frontend` Vite build — all passing.

### Files Created / Changed on `ajithchandra/dev`
- `backend/lib/s3Storage.mjs` *(new)* — S3 key builder, public URL generator, and in-memory buffer upload helper.
- `backend/lib/pgClient.mjs` *(new)* — Direct `pg.Pool` AWS RDS client (with AWS RDS SSL fix), Supabase-compatible `.from()`/`.rpc()`/`request()` adapter, and S3 `.storage` bridge.
- `backend/lib/dbApiRouter.mjs` *(new)* — `POST /api/db` and `POST /api/rpc` HTTP endpoints for the React frontend.
- `backend/tests/pgClient.test.mjs` *(new)* — Unit tests for `pgClient` & `dbApiRouter` (4/4 passing).
- `backend/lib/supabaseClient.mjs`, `backend/scripts/queue_daemon.mjs` — Switched DB client to `pgClient.mjs` when `DATABASE_URL` is set and mounted `/api/db` & `/api/rpc`.
- `backend/lib/*.mjs` (16 callers) — Routed `activeClientsSyncService`, `adminDashboard`, `adminStatsService`, `authService`, `dashboardApplications`, `dashboardStats`, `evidenceRetriever`, `mfaAuth`, `submissionScreenshotService`, `submissionTaskService`, `submissionWorkerPool`, `unifiedStatsService`, `workerPool`, `clusterBatchRunner`, `resolvingWorkerPool`, and `tokenUsage` through `supabaseClient.mjs`.
- `frontend/src/config/supabase.js`, `api.js`, `DeveloperDashboard.jsx`, `DevDashboard.jsx` — Routed queries/RPCs to `VITE_BACKEND_URL`, storage URLs to `VITE_AWS_S3_PUBLIC_BASE_URL`, added 5s polling, and updated `DevDashboard.jsx` schema test to `/api/db`.
