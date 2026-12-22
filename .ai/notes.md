# Workday Auto — Plain-English Daily Progress & File Change Notes (`adptestingflow`)

## 2026-12-23 — Branch `adptestingflow`: AWS RDS & S3 Cutover + Live CRUD Verification

### What We Did
- Wired `adptestingflow` to **AWS RDS (`pg`)** and **AWS S3 (`s3Storage.mjs`)** around `adptestingflow`'s existing workflow without disturbing its demo/application logic.
- Updated `DevDashboard.jsx` (in addition to `DeveloperDashboard.jsx`, `api.js`, and `supabase.js`) so its schema test button queries `/api/db` instead of hardcoded Supabase REST URLs.
- Ran live AWS RDS CRUD (`SELECT`, `INSERT`, `UPDATE`, `DELETE`), `.or()`, `pgRestRequest()`, `/api/db`, `RPC`, `pgClient.test.mjs` (4/4), syntax checks, and `frontend` Vite build — all passing.

### Files Created / Changed on `adptestingflow`
- `backend/lib/s3Storage.mjs` *(new)* — S3 key builder, public URL generator, and in-memory buffer upload helper.
- `backend/lib/pgClient.mjs` *(new)* — Direct `pg.Pool` AWS RDS client, Supabase-compatible `.from()`/`.rpc()`/`request()` adapter, and S3 `.storage` bridge.
- `backend/lib/dbApiRouter.mjs` *(new)* — `POST /api/db` and `POST /api/rpc` HTTP endpoints for the React frontend.
- `backend/tests/pgClient.test.mjs` *(new)* — Unit tests for `pgClient` & `dbApiRouter` (4/4 passing).
- `backend/lib/supabaseClient.mjs`, `backend/scripts/queue_daemon.mjs` — Switched DB client to `pgClient.mjs` when `DATABASE_URL` is set and mounted `/api/db` & `/api/rpc`.
- `backend/lib/*.mjs` (16 callers) — Routed `activeClientsSyncService`, `adminDashboard`, `adminStatsService`, `authService`, `dashboardApplications`, `dashboardStats`, `evidenceRetriever`, `mfaAuth`, `submissionScreenshotService`, `submissionTaskService`, `submissionWorkerPool`, `unifiedStatsService`, `workerPool`, `clusterBatchRunner`, `resolvingWorkerPool`, and `tokenUsage` through `supabaseClient.mjs`.
- `frontend/src/config/supabase.js`, `api.js`, `DeveloperDashboard.jsx`, `DevDashboard.jsx` — Routed queries/RPCs to `VITE_BACKEND_URL`, storage URLs to `VITE_AWS_S3_PUBLIC_BASE_URL`, added 5s polling, and updated `DevDashboard.jsx` schema test to `/api/db`.
