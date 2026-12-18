# Workday Auto

[![Node](https://img.shields.io/badge/node-%3E%3D18-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![JavaScript](https://img.shields.io/badge/JavaScript-ESM%20(.mjs%20%2F%20.jsx)-F7DF1E?logo=javascript&logoColor=black)](https://developer.mozilla.org/en-US/docs/Web/JavaScript)
[![Playwright](https://img.shields.io/badge/Playwright-Chromium-2EAD33?logo=playwright&logoColor=white)](https://playwright.dev/)
[![React](https://img.shields.io/badge/Frontend-React%2019%20%2B%20Vite%208-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![Supabase](https://img.shields.io/badge/Database-Supabase%20PostgreSQL-3ECF8E?logo=supabase&logoColor=white)](https://supabase.com/)
[![Claude](https://img.shields.io/badge/AI-Anthropic%20Claude-191919?logo=anthropic&logoColor=white)](https://www.anthropic.com/)
[![Docker](https://img.shields.io/badge/Deploy-Docker%20%2B%20Railway-2496ED?logo=docker&logoColor=white)](https://www.docker.com/)
![License: Proprietary](https://img.shields.io/badge/License-All%20Rights%20Reserved-red.svg)

**Workday Auto** is a full-stack, multi-worker automation engine and operations dashboard built exclusively for **Workday ATS portals** (`*.myworkdayjobs.com`).

### In One Shot

Given a batch of Workday job URLs and candidate profiles, **Workday Auto** automatically:
1. **Scans** each posting's dynamic form into a reusable blueprint.
2. **Resolves** every question strictly from that individual candidate's verified data (Supabase, ApplyWizz CRM, and parsed PDF resume—never leaking answers across candidates or inventing compliance facts).
3. **Executes** end-to-end submissions in stealth Chromium with read-back DOM verification, Zoho Mail OTP/password recovery, a 3-strategy self-healing recovery loop, and in-memory proof screenshots streamed directly to Supabase Storage.

---

## Executive Brief & Project Goal

| Dimension | Summary |
|---|---|
| **Problem** | Workday applications span multi-step React/ARIA wizards, nested referral trees, spin-calendar dates, and strict validation gates that are repetitive at scale and break brittle scrapers. |
| **Solution** | Live DOM discovery (`scanner.mjs`), strict client-isolated resolution (`clientAnswer.mjs`, `questionEngine/`), verified DOM interactions (`engine.mjs`, `fields.mjs`), and a 3-strategy recovery loop (`miniDomAgent.mjs`). |
| **Safety & Compliance** | Zero local screenshot storage (in-memory cloud buffers only), zero fabricated EEO/visa/legal answers, atomic CAS queue claiming, and immutable `submitted` records. |
| **Operations** | React + Vite real-time dashboard (`frontend/`) controlling distributed Railway scanner/resolver and submitter worker pools (`queue_daemon.mjs`). |

---

## Tech Stack & Languages

| Layer | Languages & Technologies | Details |
|---|---|---|
| **Languages** | JavaScript (ES Modules `.mjs` / `.js` / `.jsx`), SQL, YAML, HTML/CSS | Strict ESM backend (`"type": "module"`), React JSX frontend, PostgreSQL DDL migrations |
| **Backend Engine** | Node.js `>= 18`, Playwright `1.64.1`, `playwright-extra`, `puppeteer-extra-plugin-stealth` | Headless/headed Chromium orchestration, stealth evasion, live DOM inspection & recovery |
| **AI & Matching** | Anthropic Claude (`@anthropic-ai/sdk`), `fuzzball`, `pdf-parse`, `zod` | Client-isolated answer resolution, PDF resume parsing, fuzzy option alignment, schema validation |
| **Database & Storage** | Supabase (`@supabase/supabase-js`), PostgreSQL (`pg`), AWS S3 (`@aws-sdk/client-s3`) | Queue/state persistence, CAS worker locking, in-memory proof screenshot cloud streaming |
| **Auth & Utilities** | `otplib`, `qrcode`, `js-yaml`, `yaml`, `p-limit`, `dotenv` | Zoho Mail verification/reset, TOTP 2FA, concurrency limits, YAML templates |
| **Frontend Dashboard** | React `19`, Vite `8`, `lucide-react`, `@supabase/supabase-js`, `oxlint` | Real-time batch queue, KPI metrics, application review, and worker controls |
| **Infra & Quality** | Docker, Railway, GitHub Actions, ESLint, Node `--test` | Multi-container deployment (`Front-end`, `Scanner_Resolver_1..3`, `Submitting_1..3`), 12-gate precheck |

---

## Project Goal

Manual Workday applications require repetitive navigation across dynamic React/ARIA wizards, nested referral trees, multi-segment spin calendars, compliance disclosures, and strict validation gates. **Workday Auto** eliminates manual submission bottlenecks while enforcing strict candidate data isolation, zero fabricated compliance/legal answers, and full auditability.

---

## What the System Actually Does

### 1. Three-Stage Pipeline (Scan → Resolve → Submit)
- **Stage 1 — Blueprint Scanning (`scanner.mjs`, `clusterBatchRunner.mjs`)**: Navigates to Workday postings using stealth Chromium (`stealthBrowser.mjs`), detects expired or already-applied jobs, and harvests required form schemas into Supabase (`scanned_jobs`).
- **Stage 2 — Client-Specific Answer Resolution (`clientAnswer.mjs`, `questionEngine/`)**: Hydrates each candidate's profile and resolves form questions strictly from that candidate's own data (`clients`, `client_questions`, ApplyWizz CRM, and parsed PDF resume), with strict isolation blocking shared local YAML or cross-client `qa_bank` leakage in Stage 2/3.
- **Stage 3 — Controlled Submission (`engine.mjs`, `submissionWorkerPool.mjs`)**: Claims tasks atomically via Supabase CAS locking, executes full wizard navigation, verifies every DOM input via read-back before advancing, and stops cleanly at `Review & Submit` in `--dry-run` mode or submits when authorized.

### 2. Automated Workday Auth & Zoho Mail Recovery
- Handles sign-in, account creation, email verification links, and automated **Forgot Password** recovery via Zoho Mail (`workday.mjs`, `workdayVerification.mjs`, `zohoMailClient.mjs`).

### 3. Self-Healing Error Detection & 3-Strategy Recovery Loop
- **`detectWorkdayPageErrors`** (`backend/lib/miniDomAgent.mjs`): Re-scans the live DOM fresh after actions and `Save and Continue` clicks, extracting real banner/inline error messages and rejecting placeholder labels (like `"Select One"`).
- **`runRecoveryLoop`**: Remediates one error at a time with up to **3 distinct strategies per field**, verifying on a fresh DOM re-scan that the error cleared, and logging every obstacle and resolution to `logs/recovery.jsonl`.
- **Hard-Stop Guardrails**: Stops and escalates immediately on CAPTCHAs, OTPs, login failures, unresolved 3-strategy errors, or missing Stage 3 client answers—never guessing compliance, legal, or work-authorization facts.

### 4. Zero-Local-Screenshots Cloud Auditing
- Browser screenshots are captured strictly as in-memory `Buffer`s (`await page.screenshot()`) and streamed directly to Supabase Storage buckets (`submitted-applications` / `failed-applications`) without writing screenshots to local disk.

### 5. Real-Time Operations Dashboard & Multi-Service Deployment
- **Frontend (`frontend/`)**: React + Vite dashboard for batch CSV ingestion, real-time KPI monitoring, application review, and worker start/stop controls.
- **Queue Daemon (`backend/scripts/queue_daemon.mjs`)**: Powers distributed Railway scanner/resolver and submitter worker replicas (`Scanner_Resolver_1..3`, `Submitting_1..3`, `Front-end`).

---

## Architecture

```mermaid
flowchart TD
    DASH["Frontend Dashboard (React + Vite)"] --> DB[("Supabase PostgreSQL + Storage")]
    CLI["CLI (backend/cli.mjs)"] --> ENG["Orchestration Engine (backend/lib/engine.mjs)"]
    DAEMON["Queue Daemon (backend/scripts/queue_daemon.mjs)"] --> ENG

    ENG --> AUTH["Workday Auth + Zoho Mail (workday.mjs)"]
    AUTH --> STEP["Wizard Step Loop (My Info → Experience → Questions → EEO → Review)"]
    STEP --> RES["Client-Specific Answer Resolution (clientAnswer.mjs / questionEngine)"]
    RES --> FILL["DOM Fill + Read-Back Verify (fillHandlers.mjs / fields.mjs)"]
    FILL --> ADV["Save & Continue (workdayRapidAdvance.mjs)"]

    ADV -->|Validation Error / Stall| REC["3-Strategy Recovery Loop (miniDomAgent.mjs)"]
    REC -->|Fixed & Verified| ADV
    REC -->|CAPTCHA / Missing Stage 3 Answer / 3x Fail| ESC["Stop & Escalate + Cloud Proof"]

    ADV -->|Final Step| REV["Review & Submit"]
    REV --> CLOUD["In-Memory Screenshot → Supabase Storage"]
```

### Wizard Step Flow

```mermaid
flowchart LR
    AUTH["Auth / Zoho Mail"] --> WI["My Information"]
    WI --> ME["My Experience"]
    ME --> AQ["Application Questions"]
    AQ --> VD["Voluntary Disclosures"]
    VD --> SI["Self Identify"]
    SI --> RS["Review & Submit"]

    WI -.- M1["workdaySource.mjs · workdayCity.mjs · workdayErrorRepair.mjs"]
    ME -.- M2["workdayExperience.mjs · workdayDateFill.mjs · workdaySkills.mjs"]
    AQ -.- M3["workdayQuestionFill.mjs · pageLoop.mjs · miniDomAgent.mjs"]
```

### Client-Isolated Resolution & Recovery Loop

```mermaid
flowchart TD
    Q["Live DOM Question Scanned"] --> T1["Tier 1: Supabase clients / client_questions"]
    T1 -->|miss| T2["Tier 2: Parsed PDF Resume (pdf-parse)"]
    T2 -->|miss| T3["Tier 3: ApplyWizz CRM Profile"]
    T3 -->|miss| T4["Tier 4: Client-Scoped QA / Claude LLM (non-compliance)"]
    T4 -->|fill| VER["DOM Read-Back Verify"]
    VER -->|error or stall| REC["detectWorkdayPageErrors → 3-Strategy runRecoveryLoop"]
    REC -->|fixed & error gone| ADV2["Advance Wizard Step"]
    REC -->|CAPTCHA / OTP / Missing Stage 3 / 3x Fail| STOP["Stop & Escalate + logs/recovery.jsonl"]
```

### Wizard Coverage

| Wizard Step | Primary Modules | Key Capabilities |
|---|---|---|
| **Authentication** | `workday.mjs`, `workdayVerification.mjs`, `zohoMailClient.mjs` | Sign-in, account creation, Zoho Mail verification & password reset |
| **My Information** | `engine.mjs`, `workdaySource.mjs`, `workdayCity.mjs`, `workdayErrorRepair.mjs` | Name, address, postal recovery, `Country / Territory Phone Code` pre-check & read-back, hierarchical referral source |
| **My Experience** | `workdayExperience.mjs`, `workdayDateFill.mjs`, `workdaySkills.mjs` | Resume PDF upload, work history, education, spinbutton dates, isolated skills |
| **Application Questions** | `workdayQuestionFill.mjs`, `pageLoop.mjs`, `pageAnswerEngine.mjs` | Dynamic multi-page questions, live option scraping, strict client-only resolution |
| **Voluntary Disclosures / Self Identify** | `workdayQuestionFill.mjs` | EEO gender, veteran, disability, race multi-checkbox enforcement, CC-305 dates |
| **Review & Submit** | `engine.mjs`, `reporter.mjs` | DOM cross-check, in-memory proof screenshot upload, immutable submission recording |

---

## Repository Structure

```text
Workday_Auto/
├── backend/
│   ├── cli.mjs                      # CLI entry point (setup, scan, fill, apply, batch, queue, status)
│   ├── lib/
│   │   ├── engine.mjs               # Core wizard orchestrator & step runner
│   │   ├── miniDomAgent.mjs         # Fresh-DOM error detection & 3-strategy recovery loop
│   │   ├── workdayErrorRepair.mjs   # Banner parsing, phone code read-back, inline error repair
│   │   ├── scanner.mjs              # Live DOM field scanner
│   │   ├── planner.mjs              # Profile loader & label-to-profile mapping
│   │   ├── fields.mjs               # Universal locators, dropdowns, typeahead, fuzzy matching
│   │   ├── fillHandlers.mjs         # Per-control-type fill handlers
│   │   ├── clientAnswer.mjs         # Client-specific answer resolution
│   │   ├── supabaseClient.mjs       # Supabase REST, storage streaming & queue state
│   │   ├── orchestrator/            # Page loop, pre-fill validation & workflow adapters
│   │   └── questionEngine/          # Intent classification & per-page answer engine
│   ├── scripts/
│   │   └── queue_daemon.mjs         # Distributed scanner & submitter worker daemon
│   └── tests/                       # Node native unit & isolation test suites
├── frontend/                        # React + Vite operations dashboard
├── migrations/                      # Supabase PostgreSQL schema migrations
├── docs/
│   └── workflow-map.md              # Detailed internal workflow & selector map
├── scripts/precheck/                # 12-gate branch pre-push evaluation suite
└── package.json                     # Workspace scripts & dependencies
```

---

## Quick Start

### Prerequisites
- **Node.js** `>= 18`
- **npm** `>= 10`
- Valid `.env` configuration (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `CLAUDE_API_KEY` / `ANTHROPIC_API_KEY`, `WORKDAY_PASSWORD`)

### Installation

```powershell
git clone https://github.com/ajithchandraapplywizz/Workday_Auto.git
cd Workday_Auto
npm install
npx playwright install chromium
```

### Common Commands

| Command | Description |
|---|---|
| `npm run apply -- "<workday-url>" --applywizz-id <AWL-ID> --dry-run --run-local-workers` | Run a single application up to Review without submitting |
| `npm run scan -- "<workday-url>"` | Scan a Workday posting and extract required field schema |
| `npm run submit` | Start the background queue submission daemon |
| `npm run frontend:dev` | Start the React dashboard dev server |
| `npm run build` | Build the production frontend bundle |
| `npm test` | Run the backend unit test suite |
| `npm run typecheck` | Run CLI syntax validation (`node --check backend/cli.mjs`) |
| `npm run lint` | Run ESLint across JS/MJS modules |
| `node scripts/precheck/precheck.mjs` | Run the full 12-gate pre-push verification suite |

---

## Verification & Quality Gates

Before pushing changes, verify the codebase with:

```powershell
npm test
npm run typecheck
npm run build
node scripts/precheck/precheck.mjs
```

---

## Copyright & Proprietary Rights

**Copyright © 2026 Nimmala Ajith Chandra. All Rights Reserved.**

This repository and its source code, architecture, automation workflows, and documentation are the proprietary intellectual property of **Nimmala Ajith Chandra**. Unauthorized copying, modification, distribution, or commercial use without prior written permission is strictly prohibited.
