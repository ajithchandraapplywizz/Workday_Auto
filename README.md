# Workday Auto

[![Node](https://img.shields.io/badge/node-%3E%3D18-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![JavaScript](https://img.shields.io/badge/JavaScript-ESM%20(.mjs%20%2F%20.jsx)-F7DF1E?logo=javascript&logoColor=black)](https://developer.mozilla.org/en-US/docs/Web/JavaScript)
[![Playwright](https://img.shields.io/badge/Playwright-Chromium-2EAD33?logo=playwright&logoColor=white)](https://playwright.dev/)
[![React](https://img.shields.io/badge/Frontend-React%2019%20%2B%20Vite%208-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![Supabase](https://img.shields.io/badge/Database-Supabase%20PostgreSQL-3ECF8E?logo=supabase&logoColor=white)](https://supabase.com/)
[![Claude](https://img.shields.io/badge/AI-Anthropic%20Claude-191919?logo=anthropic&logoColor=white)](https://www.anthropic.com/)
[![Docker](https://img.shields.io/badge/Deploy-Docker%20%2B%20Railway-2496ED?logo=docker&logoColor=white)](https://www.docker.com/)
![License: Proprietary](https://img.shields.io/badge/License-All%20Rights%20Reserved-red.svg)

**Workday Auto** is a full-stack browser automation engine and real-time operations dashboard for **Workday ATS portals** (`*.myworkdayjobs.com`).

### Overview

Workday Auto drives real Chromium sessions via Playwright to automate Workday job applications end-to-end—handling form discovery, candidate-specific answer resolution, DOM-verified input filling, automated error recovery, and cloud-based audit tracking from a unified web dashboard.

---

## Key Capabilities

- **DOM-Native Automation**: Dynamically inspects and interacts with Workday's React/ARIA components (text fields, searchable dropdowns, nested selections, multi-segment date pickers, checkboxes, and resume uploads) with read-back verification.
- **Self-Healing Error Recovery**: Detects inline and banner validation errors on live pages and executes multi-strategy remediation before advancing.
- **Strict Data & Compliance Safety**: Enforces per-candidate data isolation and halts for human review on CAPTCHAs, verification gates, or missing compliance/authorization facts.
- **Cloud-Native Auditing**: Streams verification screenshots in-memory to cloud storage with zero local screenshot persistence.
- **Operations Dashboard**: React + Vite interface for queue management, live KPI tracking, and distributed worker monitoring.

---

## Tech Stack & Languages

| Layer | Languages & Technologies | Details |
|---|---|---|
| **Languages** | JavaScript (ES Modules `.mjs` / `.js` / `.jsx`), SQL, YAML, HTML/CSS | Modular ESM backend, React JSX frontend, PostgreSQL migrations |
| **Backend Engine** | Node.js `>= 18`, Playwright `1.64.1`, `playwright-extra`, `puppeteer-extra-plugin-stealth` | Browser orchestration, stealth evasion, live DOM inspection & recovery |
| **AI & Document Parsing** | Anthropic Claude (`@anthropic-ai/sdk`), `fuzzball`, `pdf-parse`, `zod` | Context-aware answer matching, PDF resume parsing, schema validation |
| **Database & Storage** | Supabase (`@supabase/supabase-js`), PostgreSQL (`pg`), AWS S3 (`@aws-sdk/client-s3`) | State persistence, atomic task locking, cloud proof storage |
| **Frontend Dashboard** | React `19`, Vite `8`, `lucide-react`, `@supabase/supabase-js`, `oxlint` | Real-time queue monitoring, metrics, and worker controls |
| **Infra & Quality** | Docker, Railway, GitHub Actions, ESLint, Node `--test` | Containerized multi-service deployment and automated pre-push checks |

---

## High-Level Architecture

```mermaid
flowchart LR
    UI["Operations Dashboard (React + Vite)"] --> DB[("Database & Cloud Storage")]
    CLI["CLI & Worker Daemon (Node.js)"] --> DB
    CLI --> ENG["Playwright Automation Engine"]
    ENG --> WD["Workday Portal (*.myworkdayjobs.com)"]
    WD -->|DOM Verification & Proof| DB
```

---

## Quick Start

### Prerequisites
- **Node.js** `>= 18` and **npm** `>= 10`
- Configured `.env` credentials (database, AI provider, and runtime settings)

### Setup & Verification

```powershell
git clone https://github.com/ajithchandraapplywizz/Workday_Auto.git
cd Workday_Auto
npm install
npx playwright install chromium
```

```powershell
npm test           # Run backend unit tests
npm run typecheck  # Validate syntax
npm run build      # Build frontend bundle
```

---

## Copyright & Proprietary Rights

**Copyright © 2026 Nimmala Ajith Chandra. All Rights Reserved.**

This repository and its source code, architecture, automation workflows, and documentation are the proprietary intellectual property of **Nimmala Ajith Chandra**. Unauthorized copying, modification, distribution, or commercial use without prior written permission is strictly prohibited.
