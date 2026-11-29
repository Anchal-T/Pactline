# Vercel Deployment Checklist

Use this checklist when deploying Pactline frontend to Vercel.

## ☐ Pre-Deployment

- [ ] Code builds successfully locally
  ```bash
  cd Pactline
  pnpm install --frozen-lockfile
  pnpm turbo build --filter=@pactline/frontend
  ```
- [ ] Type checking passes
  ```bash
  pnpm typecheck
  ```
- [ ] All changes committed and pushed to repository
- [ ] Neon PostgreSQL database is provisioned
- [ ] OpenAI API key (or Cloudflare AI Gateway) is ready

## ☐ Vercel Project Setup

### Import Repository
- [ ] Go to [Vercel Dashboard](https://vercel.com/dashboard)
- [ ] Click "Add New..." → "Project"
- [ ] Import your GitHub/GitLab repository: `Anchal-T/Pactline`
- [ ] Select the repository

### Configure Project Settings

**IMPORTANT**: Set these **before** the first deployment:

#### Root Directory
- [ ] Set **Root Directory**: `apps/frontend`
  - Location: Project Settings → General → Root Directory
  - This tells Vercel where to find the Next.js app in the monorepo

#### Framework Preset
- [ ] Framework should auto-detect as "Next.js"
  - If not, manually select "Next.js" from dropdown

#### Build & Development Settings
- [ ] **Build Command**: Leave default (uses `vercel.json`)
  - The `vercel.json` in `apps/frontend/` overrides this
- [ ] **Output Directory**: Leave default (`.next`)
- [ ] **Install Command**: Leave default (uses `vercel.json`)

#### Node.js Version
- [ ] Set **Node.js Version**: `22.x`
  - Location: Project Settings → General → Node.js Version
  - Required by `package.json` engines field

## ☐ Environment Variables

Add these in: Project Settings → Environment Variables

### Required Variables

**Production + Preview + Development** (select all three):

```bash
# Database
DATABASE_URL=postgresql://user:password@ep-xxx.us-east-2.aws.neon.tech/pactline?sslmode=require

# LLM Gateway
LLM_BASE_URL=https://api.openai.com/v1
LLM_API_KEY=sk-proj-xxxxx

# Model Configuration
LLM_MODEL_EXTRACTION=gpt-4o-mini
LLM_MODEL_INVESTIGATION=gpt-4o
LLM_MODEL_OPERATOR=gpt-4o
```

### How to Add Each Variable:
1. Click "Add New" in Environment Variables section
2. Enter **Key** (e.g., `DATABASE_URL`)
3. Enter **Value** (e.g., your Neon connection string)
4. Select **Environments**: Check all three (Production, Preview, Development)
5. Click "Save"
6. Repeat for each variable

### Optional Variables

Add these if needed:

```bash
# Test Database (for preview deployments)
TEST_DATABASE_URL=postgresql://user:password@ep-test.aws.neon.tech/pactline_test?sslmode=require

# Custom API URL
NEXT_PUBLIC_API_URL=https://your-deployment.vercel.app

# MCP Server Port (if running separately)
MCP_SERVER_PORT=3100
```

## ☐ Deploy

### First Deployment
- [ ] Click "Deploy" button in Vercel
- [ ] Wait for build to complete (2-3 minutes)
- [ ] Check build logs for errors

### Expected Build Output
```
✓ Compiled successfully in 48s
✓ Linting and checking validity of types
✓ Collecting page data
✓ Generating static pages (12/12)
✓ Finalizing page optimization
```

### Common Issues & Fixes

#### ❌ "No Next.js version detected"
**Solution**: Verify Root Directory is set to `apps/frontend`

#### ❌ "Cannot find module '@pactline/domain'"
**Solution**: 
- Check `pnpm-workspace.yaml` exists in repo root
- Verify `vercel.json` builds from correct directory
- Clear Vercel cache: Deployments → [...] → Redeploy

#### ❌ Database connection errors
**Solution**:
- Verify `DATABASE_URL` is set in environment variables
- Check Neon database accepts connections (should be enabled by default)
- Ensure connection string ends with `?sslmode=require`

#### ❌ Build timeout
**Solution**:
- Increase timeout in Vercel settings (usually not needed)
- Check for circular dependencies in workspace packages

## ☐ Post-Deployment Verification

### After First Successful Deploy
- [ ] Visit the deployment URL provided by Vercel
- [ ] Check homepage loads (`/`)
- [ ] Verify login page renders (`/login`)
- [ ] Check dashboard route (`/dashboard`)
- [ ] Open browser console - no critical errors
- [ ] Check Vercel logs: Deployments → [deployment] → Logs

### Database Connection Test
- [ ] Database migrations applied (check logs for migration output)
- [ ] No connection errors in runtime logs

### LLM API Test
- [ ] No authentication errors in logs
- [ ] API key valid and not rate-limited

## ☐ Continuous Deployment Setup

### Production (main branch)
- [ ] Verify "Production Branch" is set to `main`
  - Location: Project Settings → Git → Production Branch
- [ ] Enable automatic deployments for main branch

### Preview Deployments (feature branches)
- [ ] Enable preview deployments for all branches
  - Location: Project Settings → Git → Deploy Previews
- [ ] Consider creating separate `TEST_DATABASE_URL` for previews

## ☐ Domain Setup (Optional)

If using custom domain:
- [ ] Add domain in Project Settings → Domains
- [ ] Update DNS records as instructed by Vercel
- [ ] Wait for SSL certificate (automatic, ~1 minute)
- [ ] Update `NEXT_PUBLIC_API_URL` environment variable

## ☐ Monitoring Setup

### Vercel Dashboard
- [ ] Bookmark deployment URL
- [ ] Enable email notifications: Account Settings → Notifications
- [ ] Configure deployment notifications for: Failed deployments

### External Monitoring
- [ ] Set up Neon database monitoring (Neon Dashboard → Metrics)
- [ ] Monitor LLM API usage (OpenAI Dashboard or Cloudflare Analytics)
- [ ] Consider adding Sentry or similar (future enhancement)

## ☐ Team Access (If Applicable)

- [ ] Invite team members: Project Settings → Members
- [ ] Set appropriate roles (Viewer, Developer, Admin)
- [ ] Share deployment URLs via documentation

## 🎉 Deployment Complete!

Your Pactline frontend should now be live at: `https://[your-project].vercel.app`

### Next Steps
1. Test all major routes and features
2. Monitor first 24 hours for errors
3. Set up staging environment (optional)
4. Document production URL in project README
5. Continue building eval harness and backend features

### Support Resources
- [Vercel Documentation](https://vercel.com/docs)
- [Next.js Deployment](https://nextjs.org/docs/deployment)
- [Troubleshooting Guide](./DEPLOYMENT.md#troubleshooting)
- Pactline Issues: Check Linear project `P-ANC-2`

---

**Deployment Date**: _______________  
**Deployed By**: _______________  
**Production URL**: _______________  
**Vercel Project**: _______________
