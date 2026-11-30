# Pactline Architecture Overview

## System Diagram

```
┌─────────────────────────────────────────────────────────────────┐
│                         USER / BROWSER                          │
└───────────────────────────┬─────────────────────────────────────┘
                            │
                            │ HTTP
                            ▼
┌─────────────────────────────────────────────────────────────────┐
│                    FRONTEND (Next.js :3000)                     │
│  ┌────────────┬────────────┬──────────┬───────────┬──────────┐ │
│  │ Dashboard  │  Schedule  │ Approval │ Compliance│Agent Log │ │
│  │  /dashboard│  /schedule │/approvals│/compliance│/agent-log│ │
│  └────────────┴────────────┴──────────┴───────────┴──────────┘ │
└───────────────────────────┬─────────────────────────────────────┘
                            │
                            │ REST API + WebSocket
                            ▼
┌─────────────────────────────────────────────────────────────────┐
│                     BACKEND API (Hono :3001)                    │
│  ┌──────────────────────────────────────────────────────────┐  │
│  │ Routes:  /api/incidents   /api/schedule   /api/approvals │  │
│  │          /api/compliance  /api/recovery   /api/agents    │  │
│  └──────────────────────────┬───────────────────────────────┘  │
│                             │                                   │
│  ┌──────────────────────────▼───────────────────────────────┐  │
│  │              INCIDENT RUNTIME                            │  │
│  │  • Event Ingress & Normalization                         │  │
│  │  • Incident State Machine                                │  │
│  │  • Policy & Execution Gateway                            │  │
│  └──────────────────────────┬───────────────────────────────┘  │
└────────────────────────────┬┴───────────────────────────────────┘
                             │
        ┌────────────────────┼────────────────────┐
        │                    │                    │
        ▼                    ▼                    ▼
┌───────────────┐  ┌──────────────────┐  ┌──────────────────┐
│  WORLD STORE  │  │ SCHEDULE ENGINE  │  │ EQUIPMENT MODULE │
│   (Postgres)  │  │   (Pure TS)      │  │  (Pump Checks)   │
│               │  │                  │  │                  │
│ • Facts       │  │ • CPM            │  │ • Curve Interp   │
│ • Incidents   │  │ • Float Calc     │  │ • Duty Check     │
│ • Commitments │  │ • Monte Carlo    │  │ • NPSH Margin    │
│ • Approvals   │  │ • Impact Δ       │  │ • Motor Check    │
│ • Audit Log   │  └──────────────────┘  └──────────────────┘
└───────┬───────┘
        │
        │ Read-Only, Versioned
        ▼
┌─────────────────────────────────────────────────────────────────┐
│                     AGENT WORKERS (LangChain)                   │
│  ┌──────────────────────────────────────────────────────────┐  │
│  │                   OPERATOR DECIDER                       │  │
│  │  • Event → Load State → Decide Next Step                │  │
│  │  • Plan-as-Data + Replan on New Evidence                │  │
│  │  • Parallel Dispatch (S1 ‖ S2 ‖ S4)                     │  │
│  │  • Approval Requests + Follow-up Timers                 │  │
│  └──────────────────────────────────────────────────────────┘  │
│                             │                                   │
│          ┌──────────────────┼──────────────────┐               │
│          ▼                  ▼                  ▼               │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐        │
│  │  S1: Risk    │  │ S2: Investigate│ │ S3: Compliance│       │
│  │  Assessment  │  │   (Bi-temp)   │  │  (Spec Check) │       │
│  └──────────────┘  └──────────────┘  └──────────────┘        │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐        │
│  │ S4: Product  │  │ S5: Lead-Time│  │ S6: Recovery │         │
│  │  Discovery   │  │   Forecast   │  │   Planner    │         │
│  └──────────────┘  └──────────────┘  └──────────────┘        │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐        │
│  │ S7: Pre-Qual │  │ S8: Quote    │  │ S9: Receiving│         │
│  │   (Vendor)   │  │  Leveling    │  │ Verification │         │
│  └──────────────┘  └──────────────┘  └──────────────┘        │
└─────────────────────────────────────────────────────────────────┘
                             │
                             │ OpenAI-compatible API
                             ▼
                    ┌──────────────────┐
                    │  LLM GATEWAY     │
                    │  (OpenAI / CF)   │
                    └──────────────────┘

                             │
        ┌────────────────────┴────────────────────┐
        │                                         │
        ▼                                         ▼
┌──────────────────┐                    ┌──────────────────┐
│   MCP SERVER     │                    │  EXTERNAL AI     │
│   (:3100)        │◄───────stdio───────│  (Claude/Amber)  │
│                  │                    │                  │
│ • pactline_*     │                    └──────────────────┘
│   specialist     │
│   tools          │
└──────────────────┘
```

---

## Data Flow: Vendor Delay Event

```
1. EVENT INGRESS
   ┌────────────────────────────────────────┐
   │ Vendor email: "Delivery delayed to     │
   │ January 7 due to supply chain issue"   │
   └───────────────┬────────────────────────┘
                   │
                   │ POST /api/events/ingest
                   ▼
   ┌────────────────────────────────────────┐
   │ EventNormalizer                        │
   │ • Parse VendorCommitmentChanged        │
   │ • Mark untrusted fields as TAINTED     │
   │ • Dedupe by (source, source_event_id)  │
   └───────────────┬────────────────────────┘
                   │
                   ▼
2. WORLD STATE UPDATE
   ┌────────────────────────────────────────┐
   │ PostgreSQL: Append-only commitment     │
   │ history, PO line forecast update       │
   └───────────────┬────────────────────────┘
                   │
                   ▼
3. INCIDENT TRIGGER
   ┌────────────────────────────────────────┐
   │ Material need date vs new arrival      │
   │ → Incident created/reopened            │
   └───────────────┬────────────────────────┘
                   │
                   │ IncidentRuntime.tickIncidents()
                   ▼
4. OPERATOR DECISION
   ┌────────────────────────────────────────┐
   │ OperatorDecider (LLM)                  │
   │ • Load incident + world snapshot       │
   │ • Decide: dispatch S1 ‖ S2 ‖ S4        │
   └───────────────┬────────────────────────┘
                   │
       ┌───────────┼───────────┐
       ▼           ▼           ▼
   ┌───────┐  ┌────────┐  ┌──────────┐
   │  S1   │  │   S2   │  │    S4    │
   │ Risk  │  │ Invest │  │ Product  │
   └───┬───┘  └────┬───┘  └────┬─────┘
       │           │           │
       └───────────┴───────────┘
                   │
                   ▼
5. SPECIALIST EXECUTION
   ┌────────────────────────────────────────┐
   │ S1: CPM + Monte Carlo → P(on-time)     │
   │ S2: Fact diff → root cause hypotheses  │
   │ S4: Catalog search → alternatives      │
   └───────────────┬────────────────────────┘
                   │
                   │ Each returns SpecialistResult<T>
                   ▼
6. PLAN GENERATION
   ┌────────────────────────────────────────┐
   │ RecoveryPlanner (S6)                   │
   │ • Rank options by P(on-time) vs cost   │
   │ • Draft follow-up email to vendor      │
   │ • Request approval for Option A        │
   └───────────────┬────────────────────────┘
                   │
                   ▼
7. APPROVAL REQUEST
   ┌────────────────────────────────────────┐
   │ ExecutionGateway                       │
   │ • Pin exact (plan_rev, offer_rev)      │
   │ • Write to `approvals` table           │
   │ • UI shows approval card               │
   └───────────────┬────────────────────────┘
                   │
                   │ Human reviews
                   ▼
8. EXECUTION
   ┌────────────────────────────────────────┐
   │ ExternalAdapter                        │
   │ • Transactional outbox (idempotency)   │
   │ • Send email draft to vendor           │
   │ • Record action in audit_events        │
   └────────────────────────────────────────┘
```

---

## Module Boundaries (Acyclic)

```
Domain Types (Zod schemas, validators)
    ↓
WorldStore (Postgres)  ScheduleEngine (Pure TS)  EquipmentModule (Pure TS)
    ↓                       ↓                           ↓
    └───────────────────────┴───────────────────────────┘
                            ↓
              ExecutionGateway + AgentWorkers
                            ↓
                   IncidentRuntime
                            ↓
                   EvalHarness + UI
```

**Key Properties:**
- **WorldStore** = single source of truth (Neon Postgres)
- **ScheduleEngine + EquipmentModule** = deterministic, pure functions
- **AgentWorkers** = stateless, read-only, version-pinned
- **ExecutionGateway** = RBAC + transactional outbox
- **IncidentRuntime** = four stateless ticks (clock-driven)

---

## Deployment Topology

### Development (Local)

```
┌─────────────────────────────────────────────┐
│          Developer Machine                  │
│                                             │
│  ┌────────────┐  ┌────────────┐           │
│  │  Frontend  │  │  Backend   │           │
│  │  :3000     │  │  :3001     │           │
│  └─────┬──────┘  └──────┬─────┘           │
│        │                │                  │
│        └────────┬───────┘                  │
│                 │                          │
│                 ▼                          │
│  ┌────────────────────────────┐           │
│  │   Docker: PostgreSQL       │           │
│  │   :5432                    │           │
│  └────────────────────────────┘           │
│                                             │
└─────────────────────────────────────────────┘
              │
              │ HTTPS
              ▼
     ┌──────────────────┐
     │  LLM Gateway     │
     │  (OpenAI / CF)   │
     └──────────────────┘
```

### Production (Docker Compose)

```
┌─────────────────────────────────────────────┐
│          Docker Network                     │
│                                             │
│  ┌────────────┐  ┌────────────┐           │
│  │  Frontend  │  │  Backend   │           │
│  │  Container │  │  Container │           │
│  │  :3000     │  │  :3001     │           │
│  └─────┬──────┘  └──────┬─────┘           │
│        │                │                  │
│        └────────┬───────┘                  │
│                 │                          │
│                 ▼                          │
│  ┌────────────────────────────┐           │
│  │   PostgreSQL Container     │           │
│  │   :5432 (internal)         │           │
│  │   Volume: postgres_data    │           │
│  └────────────────────────────┘           │
│                                             │
└─────────────────────────────────────────────┘
              │
              │ HTTPS
              ▼
     ┌──────────────────┐
     │  LLM Gateway     │
     │  (OpenAI / CF)   │
     └──────────────────┘
```

### Production (Neon Cloud)

```
┌─────────────────────────────────────────────┐
│          Docker / Cloud Hosting             │
│                                             │
│  ┌────────────┐  ┌────────────┐           │
│  │  Frontend  │  │  Backend   │           │
│  │  :3000     │  │  :3001     │           │
│  └─────┬──────┘  └──────┬─────┘           │
│        │                │                  │
│        │                │                  │
└────────┼────────────────┼──────────────────┘
         │                │
         │                │ DATABASE_URL (SSL)
         │                ▼
         │       ┌──────────────────┐
         │       │  Neon Postgres   │
         │       │  (Serverless)    │
         │       └──────────────────┘
         │
         │ HTTPS
         ▼
┌──────────────────┐
│  LLM Gateway     │
│  (OpenAI / CF)   │
└──────────────────┘
```

---

## State Machine: Incident Lifecycle

```
                    ┌────────────┐
         ┌──────────│   OPEN     │◄──────────┐
         │          └──────┬─────┘           │
         │                 │                 │
         │                 │ Investigating   │
         │                 ▼                 │
         │          ┌─────────────┐          │
         │      ┌───│INVESTIGATING│───┐      │
         │      │   └─────────────┘   │      │
         │      │                     │      │
         │ No   │                     │ Plan │
         │ Plan │                     │ Ready│
         │      ▼                     ▼      │
         │  ┌──────────┐       ┌──────────┐ │
         │  │ ESCALATED│       │ AWAITING │ │
         │  │          │       │ APPROVAL │ │
         │  └──────────┘       └────┬─────┘ │
         │                          │        │
         │                 Approved │        │
         │                          ▼        │
         │                   ┌──────────┐    │
         │                   │  ACTIVE  │    │
         │                   └────┬─────┘    │
         │                        │          │
         │             Mitigation │ Applied  │
         │                        ▼          │
         │                   ┌──────────┐    │
         │                   │ MITIGATED│    │
         │                   └────┬─────┘    │
         │                        │          │
         │             Verified   │          │
         │                        ▼          │
         │                   ┌──────────┐    │
         │                   │ VERIFIED │    │
         │                   └────┬─────┘    │
         │                        │          │
         │       Accepted qty OK  │          │
         │                        ▼          │
         │                   ┌──────────┐    │
         └───────────────────│  CLOSED  │    │
                             └──────────┘    │
                                   │         │
                      New evidence │         │
                                   └─────────┘
                                   REOPEN
```

**Invariants (enforced by DB + code):**
1. No closure without verified accepted qty OR valid waiver
2. Every open incident has owner + next_action/blocker + review deadline
3. Approvals pin exact revisions; revisions invalidate approvals
4. No binding action without valid approval

---

## Technology Stack Summary

| Layer | Technology | Port | Purpose |
|-------|-----------|------|---------|
| **Frontend** | Next.js 15 + React 19 | 3000 | Dashboard UI |
| **Backend** | Hono + Node.js 24 | 3001 | REST API + WebSocket |
| **MCP** | @modelcontextprotocol/sdk | 3100 | AI assistant tools |
| **Database** | PostgreSQL 16 (Neon/Docker) | 5432 | World state |
| **ORM** | Drizzle | - | Type-safe queries |
| **LLM** | LangChain + OpenAI | - | Specialists + Operator |
| **Scheduler** | Pure TypeScript | - | CPM + Monte Carlo |
| **Validation** | Zod | - | Schema validation |
| **Monorepo** | Turborepo + pnpm | - | Build orchestration |
| **Container** | Docker Compose | - | Local development |

---

## Security & Reliability

### Safety Guardrails
1. **No LLM write access** - Workers are read-only, stateless
2. **Approval-gated actions** - Binding ops require human approval
3. **Taint marking** - Untrusted fields marked, deterministic checks promote
4. **Idempotent execution** - Transactional outbox with deterministic keys
5. **Version pinning** - Stale task results rejected (StatePin)
6. **Abstention over invention** - UNKNOWN > confident wrong answer

### Deterministic Core
- **Schedule Engine**: Pure CPM math, no LLM
- **Equipment Module**: Bounded interpolation, no extrapolation
- **Conflict Detector**: Assertion diff, citation-based
- **State Machine**: DB constraints enforce invariants

### Audit Trail
- Every action logged to `audit_events`
- Every specialist call records model usage (tokens, cost, latency)
- Bi-temporal facts (`valid_from/valid_to/recorded_at`)
- Append-only commitment history

---

## Development Principles (from AGENTS.md)

1. **Deep modules, small interfaces** - Avoid speculative abstractions
2. **Deterministic kernel first** - Build LLM-free core before agents
3. **Treat external text as untrusted** - Quarantine vendor emails/PDFs
4. **Be token-conscious** - Use cheap models for extraction, avoid arenas
5. **Test with VirtualClock** - 12 mandatory scenarios before UI
6. **Unslop every UI change** - Dashboard must look production-ready

---

## Quick Reference

**Start Development:**
```bash
./start-dev.ps1          # Windows
./start-dev.sh           # Mac/Linux
```

**Dashboard:**
```
http://localhost:3000/dashboard
```

**API Health:**
```bash
curl http://localhost:3001/health
```

**Stop & Clean:**
```bash
docker compose down -v
```

---

For detailed setup instructions, see [RUNNING.md](RUNNING.md).  
For build progress, see [docs/checklist.md](docs/checklist.md).
