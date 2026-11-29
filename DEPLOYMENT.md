# Deployment Guide

## Vercel Deployment (Frontend)

### Initial Setup

1. **Import the repository** to Vercel
2. **Configure the project settings**:
   - **Root Directory**: `apps/frontend`
   - **Framework Preset**: Next.js (auto-detected)
   - **Build Command**: Uses custom command from `vercel.json`
   - **Output Directory**: `.next` (auto-detected)
   - **Install Command**: Handled by build command

### Environment Variables

Configure these in the Vercel project dashboard (Settings → Environment Variables):

#### Required for All Environments

```bash
# Database
DATABASE_URL=postgresql://user:password@ep-xxx.aws.neon.tech/pactline?sslmode=require

# LLM Gateway (Cloudflare AI Gateway or OpenAI direct)
LLM_BASE_URL=https://api.openai.com/v1
LLM_API_KEY=sk-...

# Model Configuration (role-tiered)
LLM_MODEL_EXTRACTION=gpt-4o-mini    # cheap/fast: spec extraction, structured parsing
LLM_MODEL_INVESTIGATION=gpt-4o      # medium: root-cause investigation
LLM_MODEL_OPERATOR=gpt-4o          # high: operator decisions, recovery planning
```

#### Optional

```bash
# Test Database (for integration tests in preview deployments)
TEST_DATABASE_URL=postgresql://user:password@ep-test.aws.neon.tech/pactline_test?sslmode=require

# MCP Server (if running separately)
MCP_SERVER_PORT=3100

# Next.js API URL (defaults to Vercel URL)
NEXT_PUBLIC_API_URL=https://your-deployment.vercel.app
```

### Deployment Workflow

#### Production Deployments (main branch)
- Push to `main` branch
- Vercel automatically deploys
- Database migrations run on first connection

#### Preview Deployments (feature branches)
- Push to any branch
- Vercel creates a preview deployment
- Use preview-specific environment variables if needed

### Monorepo Build Process

The `vercel.json` in `apps/frontend/` configures the build:

1. Install dependencies at workspace root using `pnpm install --frozen-lockfile`
2. Run Turbo to build workspace dependencies: `pnpm turbo build --filter=@pactline/frontend`
3. Output the Next.js build from `apps/frontend/.next`

This ensures all workspace packages (`@pactline/domain`, `@pactline/db`, etc.) are built before the frontend.

### Database Migrations

Migrations run automatically via `migrate()` in `packages/db`:
- On application startup, checks `__pl_migrations` table
- Applies any new migrations in order
- Skips already-applied migrations (idempotent)
- Uses advisory locks to prevent concurrent migration conflicts

**For production**: Ensure `DATABASE_URL` points to your production Neon database.

### Troubleshooting

#### "No Next.js version detected" Error

**Cause**: Vercel can't find `package.json` with `next` dependency.

**Solution**: Ensure Root Directory is set to `apps/frontend` in Vercel project settings.

#### Build Fails with "Cannot find module"

**Cause**: Workspace dependencies not built correctly.

**Solution**: 
1. Verify `pnpm-workspace.yaml` is at repo root
2. Check `turbo.json` has correct `dependsOn: ["^build"]` configuration
3. Ensure `vercel.json` runs build from workspace root

#### Database Connection Errors

**Cause**: Missing or invalid `DATABASE_URL`.

**Solution**:
1. Verify environment variable is set in Vercel dashboard
2. Check Neon database allows connections from Vercel IPs (should be enabled by default)
3. Ensure connection string includes `?sslmode=require`

#### LLM API Errors

**Cause**: Missing or invalid LLM credentials.

**Solution**:
1. Verify `LLM_BASE_URL` and `LLM_API_KEY` are set
2. Test API key with a curl command
3. Check rate limits and quotas

## Alternative Deployment Options

### Self-Hosted (Docker)

```dockerfile
# Dockerfile (not yet implemented)
FROM node:22-alpine
WORKDIR /app
COPY . .
RUN corepack enable pnpm
RUN pnpm install --frozen-lockfile
RUN pnpm turbo build --filter=@pactline/frontend
WORKDIR /app/apps/frontend
CMD ["pnpm", "start"]
```

### Cloudflare Pages

Cloudflare Pages can deploy Next.js apps but requires Edge Runtime compatibility:
- Current build uses Node.js APIs (file system, crypto) in `packages/db`
- Would need to refactor for Edge Runtime or use external database connection pooling

## Monitoring

After deployment, monitor:
- **Application logs**: Vercel dashboard → Deployments → [deployment] → Logs
- **Database metrics**: Neon dashboard → Database → Metrics
- **LLM usage**: OpenAI dashboard or Cloudflare AI Gateway analytics

## Rollback

To rollback a production deployment:
1. Go to Vercel dashboard → Deployments
2. Find the previous working deployment
3. Click "..." → "Promote to Production"

Database migrations are forward-only. If a migration causes issues:
1. Deploy a hotfix that handles the new schema
2. Never rollback migrations in production
