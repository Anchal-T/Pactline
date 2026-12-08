# Pactline

**An autonomous procurement continuity operator for construction equipment.** Pactline keeps a required piece of
equipment technically compliant and on site by the date the schedule needs it. It watches vendor updates, works out
which delays really threaten the schedule, checks substitutes against the spec with citations, plans a recovery, gets
human approval for anything binding, and only closes an incident once the right quantity has actually been accepted.

| | |
| --- | --- |
| **Challenge** | Kaya AI Grand Challenge, Round 1 |
| **Track** | **Track 03: Vertical Agents** (primary): a suite of procurement specialists Amber can call. **Track 01: AGI** (supporting): a durable operator that carries an incident from first signal to verified closure. |
| **Division** | Students |
| **Prototype niche** | Commercial HVAC chilled-water centrifugal pumps (horizontal end-suction, 60 Hz, non-life-safety) |

## What it does

The operator runs one loop per incident: `Observe → Interpret → Plan → Act/Coordinate → Verify → Maintain → Recover`.
It calls nine bounded specialists. Each one has a deterministic core that can be checked by hand, and a model only where
reading unstructured input needs one:

| | Specialist | Question it answers |
| --- | --- | --- |
| S1 | Delivery risk | Will this late item actually hold up the project? (CPM float, Monte Carlo P(on-time)) |
| S2 | Investigation | Why is it late, what do we know, and what's missing? |
| S3 | Spec & submittal compliance | Does this exact pump configuration meet the spec, line by line, citing both documents? |
| S4 | Product discovery | Which real alternatives exist, and why does each match or fall short? |
| S5 | Lead-time forecast | When will it realistically arrive, as a calibrated range? |
| S6 | Recovery planner | Which recovery options are feasible, ranked by schedule risk and cost? |
| S7 | Vendor pre-qualification | Is this vendor safe to trust with the job? |
| S8 | Quote leveling | Do these quotes cover the same scope, and which is cheapest once normalized? |
| S9 | Receiving verification | Is the pump that arrived the one we ordered and approved? |

Every specialist is also exposed as an MCP tool (`pactline_*`), so Amber or any MCP client can call it directly.

### What it will never do

These rules are enforced in Postgres and deterministic TypeScript, never by a prompt:

1. Allocate the same PO line twice.
2. Take a binding action (PO change, substitution, technical acceptance, spend) without a valid human approval. Models hold no credentials and no write access.
3. Report PASS without cited evidence, or invent stock, prices or ETAs. Missing evidence is `UNKNOWN`.
4. Reuse an approval after the requirement, configuration, offer or plan it was given for has changed.
5. Close an incident on an email or ETA alone. Closing needs verified `accepted_qty ≥ required_qty`, or an explicit waiver.
6. Blindly retry an uncertain external write. It reconciles by idempotency key first.
7. Change the baseline schedule.
8. Leave an open incident without an owner, a next review time, and a next action or blocker.

## Architecture

```
Vendor email / PO update / submittal ──► POST /api/events/ingest ──► domain_events (Neon Postgres)
                                                                          │
         ┌────────────────────────── worker: tickIncidents · tickTasks · tickOutbox ──────────────────────────┐
         │  IncidentRuntime ──► OperatorDecider ──► specialist tasks (S1–S9, read-only, version-pinned)       │
         │        │                                                                                           │
         │        └──► ExecutionGateway (RBAC, approval pins, expiry) ──► action_receipts outbox ──► adapter  │
         └────────────────────────────────────────────────────────────────────────────────────────────────────┘
                                                                          │
                                 Next.js dashboard (Vercel) ◄── API read projections + live notifications
```

- **One database, no workflow cluster.** Neon Postgres owns world state, incidents, tasks, approvals and the action outbox. Workers are stateless ticks using `FOR UPDATE SKIP LOCKED`.
- **Stack:** TypeScript (strict, branded IDs, Zod), Next.js, Hono API, Drizzle, LangChain with `withStructuredOutput` behind an OpenAI-compatible gateway, MCP server.
- **Packages** (strict acyclic order): `domain` → `schedule-engine`, `equipment-module`, `db` → `execution-gateway`, `agent-workers` → `incident-runtime` → `eval-harness`. Apps: `api`, `worker`, `mcp`, `frontend`.

The design is written up in [docs/](docs/README.md): agent suite ([03](docs/03_Agent_Suite_Specification.md)), workflows
([04](docs/04_System_Workflows.md)), dataset ([07](docs/07_Canonical_Demo_Dataset.md)) and evaluation plan
([08](docs/08_Evaluation_Plan.md)).

## Setup

Requirements: Node 22+ (24 LTS recommended), pnpm 9+, Docker.

```bash
git clone https://github.com/Anchal-T/Pactline.git
cd Pactline
pnpm install
cp .env.example .env
# Set LLM_API_KEY to use models (OPENAI_API_KEY also works as a fallback).
```

For a local database, set this in `.env`:

```bash
DATABASE_URL="postgresql://pactline:pactline_dev@localhost:5432/pactline?sslmode=disable"
```

Leave `LLM_API_KEY` empty to run fully deterministic; `OPENAI_API_KEY` remains a fallback. Every variable is described in [.env.example](.env.example).

### One command

```bash
./start-dev.sh        # macOS / Linux
.\start-dev.ps1       # Windows
```

This starts Postgres in Docker, runs the migrations, seeds the data and starts every service.

### Step by step

```bash
docker compose -f docker-compose.dev.yml up -d   # Postgres
pnpm db:migrate
pnpm db:seed                                     # project, schedule, POs, pump catalog, compliance findings
pnpm dev                                         # API :3001, worker, MCP :3100, UI :3000
```

### Docker Compose only

```bash
docker compose --profile ui up --build
```

This runs the API, worker and UI. Configure the session secret and a demo account in `.env` first (see
[docs/deploy.md](docs/deploy.md)).

## How to run the agent

The agent is the **worker** (`apps/worker`). It ticks incidents, specialist tasks and the outbox every 5 seconds.
`pnpm dev` starts it. Once it's running, send it an event through the API:

```bash
PACTLINE_API_URL=http://localhost:3001 PACTLINE_INTERNAL_TOKEN=<PACTLINE_INTERNAL_TOKEN from .env> \
  pnpm exec tsx scripts/load-demo-events.ts
```

This posts the 15 sandbox fixture events in `data/fixtures/demo-events/` in the order they were received. A vendor
delay opens an incident for the pump PO line. The worker investigates, classifies the schedule impact, plans a recovery
and stops at `AWAITING_APPROVAL` until a human approves on the **Approvals** screen. Running the script again is a no-op:
duplicates are rejected.

To call a single specialist, start the MCP server (`pnpm --filter @pactline/mcp dev`, stdio by default, or
`MCP_TRANSPORT=http` for `:3100/mcp`). Then call any `pactline_*` tool from an MCP client.

## How to run the demo

- **In the UI:** sign in and open `/demo`. Six timed scenarios replay in an isolated in-memory runtime, with reset and replay. They don't touch real incidents and need no database or model key.
- **In the terminal:** `pnpm exec tsx scripts/run-demo.ts` replays the same scenarios and prints each event's outcome.
- **Against real data:** load the events as in [How to run the agent](#how-to-run-the-agent), then walk through Dashboard → Incident → Schedule → Compliance → Recovery → Approvals → Agent log.

## Evaluation

```bash
pnpm eval   # writes eval/out/scorecard.md and scorecard.json; the /eval page shows the same results
```

The scorecard runs the 12 mandatory kernel scenarios and the held-out specialist evals, each beside a do-nothing
baseline. A local run with no model key and no test database takes about **6 seconds**:

- Scenarios 1–10 and 12 pass. Scenario 11 (parallel incidents on one PO line) needs `TEST_DATABASE_URL`. CI runs it on an isolated Neon branch, where all 12 pass.
- S5 lead time: 85.0% coverage at the 80% interval and 100% at 95%, against 22.5% for trusting the vendor's date. The data is synthetic, so real-world coverage is unmeasured.
- S2 extraction and the live-model injection and recovery checks need `LLM_API_KEY` (`OPENAI_API_KEY` also works as a fallback).
- S3 on the held-out submittals is pending, because there is no PDF layout parser or OCR yet.

See [docs/08](docs/08_Evaluation_Plan.md) for the full metric list.

## Models, cost and response time

| Role | Used by | Default model | Override |
| --- | --- | --- | --- |
| extraction | S2 vendor emails, S3 submittal values, S5 quoted lead times, S8 quote line items | `gpt-4o-mini` | `LLM_MODEL_EXTRACTION` (`MODEL_EXTRACTION` fallback) |
| vision | S9 nameplate photos | `gpt-4o` | `LLM_MODEL_VISION` (`MODEL_VISION` fallback) |
| operator | `OperatorDecider`, S6 recovery narrative | `gpt-4o` | `LLM_MODEL_OPERATOR` (`MODEL_OPERATOR` fallback) |

Any OpenAI-compatible endpoint works (`LLM_BASE_URL`; `OPENAI_BASE_URL` is a fallback). The deployed backend uses NVIDIA's hosted
`nvidia/nemotron-3.5-super-vl-120b-a12b` (see [docs/deploy.md](docs/deploy.md#models-cost-and-response-time)).

- **Deterministic run (no model):** $0. The full scorecard takes about 6 s locally. A delay event reaches its first persisted review within about one worker tick (5 s by default). With 200 ms ticks it took about 150 ms.
- **Live models: not measured yet.** Each specialist call records its model, tokens, elapsed time and cost (from `MODEL_PRICES_JSON`). These appear on the Agent log and `/eval`. No priced, measured run has been recorded yet, so we don't quote a number. Model calls time out after 20 s, with one retry.

## Data sources

Equipment and specification data come from public documents. Operational events are sandbox fixtures.

**Authentic (public documents, 60 Hz US sources only)**
- National Park Service, Sheet M1 pump schedule (CHWP-1, PDF page 4) and November 2024 thermal insulation specifications (Section 23 07 00, PDF page 92). [Construction drawings](https://sam.gov/api/prod/opps/v3/opportunities/resources/files/40a304c81a9948d9b612811b7c47157f/download#page=4) · [Construction specifications](https://sam.gov/api/prod/opps/v3/opportunities/resources/files/f7110d3b7db84e70a46820f1d08e2562/download#page=92)
- Bell & Gossett (Xylem), Series e-1510 performance curves [B-261J](https://www.xylem.com/siteassets/brand/bell-amp-gossett/resources/curve/b-261j.pdf) and 1.25BC submittal [B-880.14B](https://www.xylem.com/siteassets/brand/bell-amp-gossett/resources/submittal/b-880.14b.pdf). Also e-1531 curves [B-263D](https://www.xylem.com/siteassets/brand/bell-amp-gossett/resources/curve/b-263d-e-1531.pdf) (held-out eval).
- Taco Comfort Solutions, [FI 60 Hz curve book](https://www.tacocomfort.com/documents/FileLibrary/FI_Curve_Book_60Hz_20201124.pdf) and [FI1206D submittal 301-1400D](https://www.tacocomfort.com/documents/FileLibrary/FI_1206D_1760_Submittal_301-1400D.pdf).
- Armstrong Fluid Technology, [4300 60 Hz composite curves](https://armstrongfluidtechnology.com/~/media/documents/specifications/composite-curve-documents/43_20_4300_60hz_composite_curves.pdf?display=1) (held-out eval).
- Lead-time priors from public market reports: [Linesight](https://insights.linesight.com/cmi-2026-june/industry-trends-and-supply-chain-dynamics-2026-americas/supply-chain), [Skanska](https://interactive.usa.skanska.com/fall-2026-construction-market-trends/supply-chain), [DPR](https://www.dpr.com/view/q4-2026-market-conditions-report), [SourceBlue](https://sourceblue.com/news-insights/q2-2026-cost-index-report), [IndexBox](https://www.indexbox.io/blog/refrigerant-pumps-market-demand-to-accelerate-by-2035-on-data-center-and-industrial-cooling-expansion/) (see [data/market-reports](data/market-reports/README.md)).

The page, bbox, excerpt and SHA-256 for each cited document are in [data/specs/pump-reference.json](data/specs/pump-reference.json).

**Sandbox (synthetic, labeled as such):** POs, vendor messages, quotes, approvals, shipments, nameplate photos and the
lead-time calibration set. Every file carries a `SYNTHETIC SANDBOX` note, and vendors are fictional. Real manufacturers
appear only as product sources, never as parties to a sandbox PO.

## Testing

```bash
pnpm typecheck
pnpm test                                          # unit tests, no database
TEST_DATABASE_URL=<isolated branch> pnpm test      # adds the Postgres integration suites
```

CI runs typecheck, unit tests, the eval, a backend image build and the Postgres suites on every PR.

## Deployment

The API and worker run on EC2 behind Caddy, the database is Neon, and the UI is on Vercel (root `apps/frontend`, with
`NEXT_PUBLIC_API_URL` set to the API). Images are built and shipped by the **Deploy backend** GitHub Actions workflow.
Setup, access and rollback are covered in [docs/deploy.md](docs/deploy.md).

## Team

| Name | Affiliation |
| --- | --- |
| E Jayanth | Indian Institute of Information Technology (IIIT) Sri City |
| Anchal Tandekar | Indian Institute of Information Technology (IIIT) Sri City |
| Abhishek Anand | Indian Institute of Information Technology (IIIT) Sri City |

## License

Proprietary. All rights reserved. See [LICENSE](LICENSE).
