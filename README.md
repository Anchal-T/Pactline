# Pactline

> **Autonomous Procurement Continuity Operator** for the Kaya AI Grand Challenge (Track 03: Vertical Agents)

Pactline keeps required equipment technically compliant and available across `Observe → Interpret → Plan → Act/Coordinate → Verify → Maintain → Recover`.

## Quick Start

### One-Command Start (Recommended)

**Windows:**
```powershell
.\start-dev.ps1
```

**Mac/Linux:**
```bash
chmod +x start-dev.sh
./start-dev.sh
```

This automatically sets up PostgreSQL (Docker), runs migrations, seeds data, and starts all services.

### Manual Setup

```bash
# Install dependencies
pnpm install

# Set up environment (copy and configure)
cp .env.example .env
# Edit .env and add your LLM_API_KEY

# Start PostgreSQL (Docker)
docker compose -f docker-compose.dev.yml up -d

# Run database migrations
pnpm db:migrate

# Seed demo data
pnpm db:seed

# Start development servers (API :3001, Frontend :3000, MCP :3100)
pnpm dev
```

### Access Points

- **Incident Dashboard**: http://localhost:3000/dashboard
- **API**: http://localhost:3001
- **API Health**: http://localhost:3001/health
- **MCP Server**: http://localhost:3100

### Full Documentation

- **[AGENTS.md](AGENTS.md)** - Project overview, invariants, and module boundaries
- **[docs/README.md](docs/README.md)** - Full specification index
- **[docs/04_System_Workflows.md](docs/04_System_Workflows.md)** - System diagrams & data flows
- **[docs/checklist.md](docs/checklist.md)** - Build order & current status

## Project Structure

This is a **pnpm workspace monorepo** with:

- **apps/frontend** — Next.js dashboard (deferred until kernel + eval harness complete)
- **apps/api** — Next.js API routes (incident ingestion, read projections)
- **apps/mcp** — MCP server for Kaya integration
- **packages/** — Shared libraries (see [AGENTS.md](AGENTS.md) for module boundaries)

## Evaluation

```bash
pnpm eval   # scorecard -> eval/out/scorecard.md
```

Runs kernel scenarios 1–12 and the held-out specialist evals, with a do-nothing baseline beside each result. Set `OPENAI_API_KEY` to include S2 extraction and `TEST_DATABASE_URL` (an isolated Neon branch) to include scenario 11. See [docs/08](docs/08_Evaluation_Plan.md).

## Documentation

See [docs/README.md](docs/README.md) for the full specification index.

**Key documents:**
- [AGENTS.md](AGENTS.md) — Project overview, tech stack, invariants, agent guidelines
- [docs/03_Agent_Suite_Specification.md](docs/03_Agent_Suite_Specification.md) — All 9 specialists + operator
- [docs/04_System_Workflows.md](docs/04_System_Workflows.md) — Architecture diagrams and state machines
- [docs/checklist.md](docs/checklist.md) — Build order and ownership

## Deployment

### Docker Compose (Full Stack)

```bash
# Start all services (PostgreSQL, API, Frontend, MCP)
docker compose up

# Stop services
docker compose down

# Stop and remove data
docker compose down -v
```

### Database Options

**Option 1: Local PostgreSQL (Docker)**
```bash
# Start PostgreSQL only
docker compose -f docker-compose.dev.yml up -d

# In .env
DATABASE_URL="postgresql://pactline:pactline_dev@localhost:5432/pactline"
```

**Option 2: Neon (Cloud)**
```bash
# No Docker needed, just configure .env
DATABASE_URL="postgresql://user:password@ep-xxx.neon.tech/pactline?sslmode=require"
```

Migrations run automatically via `migrate()` in `packages/db`, or manually with:
```bash
pnpm db:migrate
```

### Vercel (Frontend)

The Next.js frontend is configured for Vercel deployment:

1. **In Vercel project settings**, set:
   - **Root Directory**: `apps/frontend`
   - **Framework Preset**: Next.js
   - **Build Command**: Uses custom command from `vercel.json` (builds through Turbo)
   - **Install Command**: Handled by build command (monorepo-aware)

2. **Environment Variables**: Configure in Vercel dashboard:
   - `DATABASE_URL` — Neon PostgreSQL connection string
   - `LLM_BASE_URL` — OpenAI-compatible API endpoint
   - `LLM_API_KEY` — API key
   - `LLM_MODEL_*` — Model IDs (see `.env.example`)

3. The `vercel.json` in `apps/frontend/` ensures Turbo builds workspace dependencies first.

## Testing

```bash
# Type check
pnpm typecheck

# Run tests
pnpm test

# Integration tests (requires DATABASE_URL)
pnpm test packages/db
```

## License

Proprietary — Kaya AI Grand Challenge submission.
