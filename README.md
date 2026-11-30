# Pactline

> **Autonomous Procurement Continuity Operator** for the Kaya AI Grand Challenge (Track 03: Vertical Agents)

Pactline keeps required equipment technically compliant and available across `Observe → Interpret → Plan → Act/Coordinate → Verify → Maintain → Recover`.

## Quick Start

```bash
# Install dependencies
pnpm install

# Set up environment (copy and configure)
cp .env.example .env

# Run database migrations
pnpm db:migrate

# Seed demo data
pnpm db:seed

# Start development servers
pnpm dev
```

## Project Structure

This is a **pnpm workspace monorepo** with:

- **apps/frontend** — Next.js dashboard (deferred until kernel + eval harness complete)
- **apps/api** — Next.js API routes (incident ingestion, read projections)
- **apps/mcp** — MCP server for Kaya integration
- **packages/** — Shared libraries (see [AGENTS.md](AGENTS.md) for module boundaries)

## Documentation

See [docs/README.md](docs/README.md) for the full specification index.

**Key documents:**
- [AGENTS.md](AGENTS.md) — Project overview, tech stack, invariants, agent guidelines
- [docs/03_Agent_Suite_Specification.md](docs/03_Agent_Suite_Specification.md) — All 9 specialists + operator
- [docs/04_System_Workflows.md](docs/04_System_Workflows.md) — Architecture diagrams and state machines
- [docs/checklist.md](docs/checklist.md) — Build order and ownership

## Deployment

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

### Database

Migrations run automatically on first connection via `migrate()` in `packages/db`.

Production uses **Neon PostgreSQL**. Tests can run against:
- Dedicated Neon branch (set `TEST_DATABASE_URL`)
- Throwaway schema on the main database (default in `world-store.test.ts`)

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
