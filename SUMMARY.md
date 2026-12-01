# Pactline Setup Summary

## ✅ What Was Done

### Docker Configuration
1. **`docker-compose.yml`** - Full stack with PostgreSQL, API, Frontend, and MCP
2. **`docker-compose.dev.yml`** - PostgreSQL only (for local Node development)
3. **Dockerfiles** - `Dockerfile.api`, `Dockerfile.frontend`, `Dockerfile.mcp`
4. **`.dockerignore`** - Optimized Docker builds

### Quick Start Scripts
1. **`start-dev.ps1`** (Windows PowerShell) - One-command setup
2. **`start-dev.sh`** (Mac/Linux Bash) - One-command setup

### Documentation
1. **`RUNNING.md`** - Complete guide for all setup methods
2. **`QUICKSTART.md`** - Quick reference for developers

---

## 🎯 How to Access the Incident Dashboard

### Quick Start

**Windows:**
```powershell
.\start-dev.ps1
```

**Mac/Linux:**
```bash
chmod +x start-dev.sh
./start-dev.sh
```

Then visit: **`http://localhost:3000/dashboard`**

---

## 📍 Application URLs

| Component | URL | Description |
|-----------|-----|-------------|
| **Incident Dashboard** | `http://localhost:3000/dashboard` | Main incident view |
| Frontend | `http://localhost:3000` | Next.js dashboard |
| API | `http://localhost:3001` | Backend REST API |
| Health Check | `http://localhost:3001/health` | API health status |
| MCP Server | `http://localhost:3100` | MCP tools |

---

## 🗺️ Dashboard Routes (from `apps/frontend/src/lib/nav.ts`)

| Path | Purpose | Backend Endpoint |
|------|---------|------------------|
| `/dashboard` | List all incidents | `GET /api/incidents` |
| `/incidents/[id]` | Incident detail | `GET /api/incidents/{id}` |
| `/schedule` | Schedule impact | `GET /api/schedule/impact/{incident_id}` |
| `/compliance` | Compliance matrix | `GET /api/compliance/{package_id}` |
| `/approvals` | Approval queue | `GET /api/approvals` |
| `/agent-log` | Agent activity | `GET /api/agents/activity` |

---

## 🔧 Running the Application

### Three Ways to Run:

#### 1. **Quick Start (Recommended)**
```bash
./start-dev.ps1    # Windows
./start-dev.sh     # Mac/Linux
```

#### 2. **Docker Compose (Full Stack)**
```bash
docker compose up
```

#### 3. **Local Development (PostgreSQL in Docker, Node local)**
```bash
# Start PostgreSQL
docker compose -f docker-compose.dev.yml up -d

# Run Node services
pnpm install
pnpm db:migrate
pnpm db:seed
pnpm dev
```

---

## 🔄 Database Options

### Local PostgreSQL (Docker)
```bash
# In .env
DATABASE_URL="postgresql://pactline:pactline_dev@localhost:5432/pactline"

# Start
docker compose -f docker-compose.dev.yml up -d
```

### Neon (Cloud)
```bash
# In .env
DATABASE_URL="postgresql://user:password@ep-xxx.neon.tech/pactline?sslmode=require"

# No Docker needed
pnpm db:migrate
pnpm db:seed
```

---

## 🎨 Current Dashboard Status

Based on `docs/checklist.md`:

### ✅ Phase 4A (Complete)
- Frontend shell with Next.js 15 + React 19
- Sidebar navigation
- Route structure (`/dashboard`, `/schedule`, `/compliance`, `/approvals`, `/agent-log`)
- API client with health check
- Light/dark theme

### 🟡 Phase 4B–4H (In Progress)
Most dashboard views currently show a **"Pending" placeholder state** with the endpoint they will read from.

**Phase 4B — Incident Dashboard** is marked as not started (⬜) in the checklist.

When implemented, it will show:
- All incidents with severity, status, package info
- Countdown to required-on-site date
- **P(on-time)** probability from Monte Carlo
- Confidence tiers
- Filters by status/severity/category
- Real-time updates via WebSocket

---

## 🤖 AI Components

### Agent Workers (`packages/agent-workers`)
- **OperatorDecider**: Main operator for incident decisions
- **9 Specialists** (S1–S9):
  - S1: Delivery Risk (CPM + Monte Carlo)
  - S2: Investigation (bi-temporal analysis)
  - S3: Compliance (spec/submittal checking) ⭐
  - S4: Product Discovery
  - S5: Lead-Time Forecast
  - S6: Recovery Planner
  - S7: Vendor Pre-Qualification
  - S8: Quote Leveling
  - S9: Receiving Verification

### Configuration (`.env`)
```bash
LLM_API_KEY="sk-..."                    # Required
LLM_MODEL_EXTRACTION="gpt-4o-mini"      # Cheap/fast
LLM_MODEL_INVESTIGATION="gpt-4o"        # Medium
LLM_MODEL_OPERATOR="gpt-4o"            # High capability
```

---

## 📦 Project Architecture

```
Pactline/
├── apps/
│   ├── api/              # Hono backend (:3001)
│   │   └── src/routes/   # REST endpoints (stubbed)
│   ├── frontend/         # Next.js (:3000)
│   │   ├── src/app/(app)/   # Dashboard routes
│   │   └── src/lib/nav.ts   # Route definitions
│   └── mcp/              # MCP server (:3100)
├── packages/
│   ├── domain/           # ✅ Contracts, validators (62 tests)
│   ├── db/               # ✅ Schema, migrations
│   ├── schedule-engine/  # ✅ CPM + Monte Carlo
│   ├── equipment-module/ # 🟡 Pump compliance evaluator
│   ├── incident-runtime/ # ✅ State machine
│   ├── execution-gateway/# ✅ Auth & outbox
│   └── agent-workers/    # 🟡 LLM specialists
└── data/fixtures/        # ✅ Demo events, schedules
```

---

## 🧪 Development Commands

```bash
# Start all services
pnpm dev

# Individual services
pnpm --filter @pactline/api dev
pnpm --filter @pactline/frontend dev
pnpm --filter @pactline/mcp dev

# Database
pnpm db:migrate           # Run migrations
pnpm db:seed              # Load fixtures

# Testing
pnpm test
pnpm typecheck

# Docker
docker compose up                        # Full stack
docker compose -f docker-compose.dev.yml up -d  # PostgreSQL only
docker compose down -v                   # Stop & clean
```

---

## 🔍 Verifying Everything Works

```bash
# 1. API health
curl http://localhost:3001/health
# → {"status":"ok","service":"pactline-api"}

# 2. Database
docker exec pactline-postgres psql -U pactline -d pactline -c "SELECT version();"

# 3. Frontend
# Open http://localhost:3000/dashboard in browser
# Should see the app shell with "Pending" message

# 4. Check all services
docker compose ps
# Should show postgres, api, frontend, mcp running
```

---

## 📋 Implementation Status (from `checklist.md`)

### Phase 0: Contracts ✅
- Zod schemas, validators, idempotency (62 tests passing)

### Phase 1: Data & Fixtures 🟡
- Schedule, equipment, specs mostly done
- Need: `reqset-pump-r3`, eval datasets, `SOURCES.md`

### Phase 2: Deterministic Kernel 🟡
- Schema ✅, Schedule Engine ✅, Incident SM ✅
- Need: Seed loader, pump evaluator checks, conflict detector

### Phase 3: Specialists & Operator 🟡
- Framework ✅, Operator core ✅
- Need: Document pipeline (Docling), 9 specialists (S1–S9)

### Phase 4: Frontend 🟡
- Shell & routing ✅ (Phase 4A)
- Need: Dashboard views (Phase 4B–4H)

### Phase 5: Integration & MCP ⬜
- Need: MCP tool registration, E2E pipeline, demo mode

### Phase 6: Evaluation ⬜
- Need: Eval harness, scorecard, 12 scenarios

### Phase 7: Submission ⬜
- Need: Video, deck, README, DevPost

---

## 🚨 Current Limitations

1. **Dashboard Views**: Most routes show "Pending" placeholder (Phase 4B–4H not done)
2. **API Endpoints**: Routes commented out in `apps/api/src/index.ts`
3. **Specialists**: S1–S9 implementation pending (Phase 3C)
4. **MCP Tools**: Not yet registered (Phase 5A)
5. **Evaluation**: 12-scenario test suite not built (Phase 6)

---

## 🎯 Next Steps

Based on the checklist, priority order:

1. **Phase 2F**: Finish pump compliance evaluator
2. **Phase 2A**: Complete seed loader & CRUD functions
3. **Phase 3B**: Document pipeline (Docling sidecar)
4. **Phase 3C**: Implement specialists S1–S6 (Must-have)
5. **Phase 4B**: Build incident dashboard view
6. **Phase 3G**: Pass all 12 mandatory scenarios
7. **Phase 4C–4H**: Other dashboard views
8. **Phase 5A**: MCP tool registration
9. **Phase 6**: Evaluation harness
10. **Phase 7**: Submission deliverables

---

## 📚 Documentation

- **[QUICKSTART.md](QUICKSTART.md)** - Quick reference for developers
- **[RUNNING.md](RUNNING.md)** - Complete setup & running guide
- **[docs/AGENTS.md](docs/AGENTS.md)** - Architecture & stack
- **[docs/checklist.md](docs/checklist.md)** - Build progress
- **[docs/04_System_Workflows.md](docs/04_System_Workflows.md)** - System design

---

## ✨ Summary

**Dockerization: Complete ✅**
- PostgreSQL can run locally in Docker
- Full stack Docker Compose available
- Flexible: Use Neon cloud OR local PostgreSQL

**Running the App: Ready ✅**
- Backend API: `http://localhost:3001`
- Frontend: `http://localhost:3000`
- Incident Dashboard: `http://localhost:3000/dashboard`

**Current State: Functional Shell 🟡**
- Architecture implemented
- Database ready
- Routes defined
- Views show "Pending" (need Phase 4B–4H)

**Next: Build Dashboard Views 🎯**
- Phase 4B: Incident Dashboard
- Phase 3C: Specialists (S1–S9)
- Phase 2F: Pump evaluator
