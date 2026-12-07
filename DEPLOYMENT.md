> **Backend deployment (EC2, Docker, Neon) is documented in [docs/deploy.md](docs/deploy.md).** This older guide predates it. The code reads `LLM_API_KEY`, `LLM_BASE_URL` and `LLM_MODEL_EXTRACTION` / `LLM_MODEL_VISION` / `LLM_MODEL_OPERATOR`, with `OPENAI_API_KEY`, `OPENAI_BASE_URL` and `MODEL_*` as fallbacks (see `.env.example`). `LLM_MODEL_INVESTIGATION` below is not read. The API is not a serverless function.

# Deployment Guide

## Environment Variables Setup

### Required Variables

#### Database
```bash
DATABASE_URL="postgresql://user:password@host/database?sslmode=require"
DATABASE_URL_UNPOOLED="postgresql://user:password@host/database?sslmode=require"
```

#### LLM Configuration
```bash
LLM_BASE_URL="https://api.openai.com/v1"  # Or Cloudflare AI Gateway
LLM_API_KEY="sk-..."
LLM_MODEL_EXTRACTION="gpt-4o-mini"
LLM_MODEL_INVESTIGATION="gpt-4o"
LLM_MODEL_OPERATOR="gpt-4o"
```

#### App Configuration
```bash
NODE_ENV="production"

# IMPORTANT: Set this to your frontend URL(s)
# Multiple origins: "https://app.example.com,https://preview.example.com"
WEB_ORIGIN="https://your-frontend-domain.com"

# Frontend uses this to call the API
NEXT_PUBLIC_API_URL="https://your-api-domain.com"

# Port (usually auto-set by hosting provider)
PORT=3001
```

---

## Deployment Scenarios

### 1. Vercel (Frontend) + Railway/Render (Backend)

**Frontend (Vercel):**
1. Set build command: `pnpm build --filter @pactline/frontend`
2. Set output directory: `apps/frontend/.next`
3. Environment variables:
   ```
   NEXT_PUBLIC_API_URL=https://your-api.railway.app
   ```

**Backend (Railway/Render):**
1. Set build command: `pnpm build --filter @pactline/api`
2. Set start command: `pnpm --filter @pactline/api start`
3. Environment variables:
   ```
   DATABASE_URL=postgresql://...
   WEB_ORIGIN=https://your-app.vercel.app
   PORT=3001
   LLM_API_KEY=sk-...
   LLM_BASE_URL=https://api.openai.com/v1
   ```

### 2. Full Stack on Vercel

Deploy frontend to Vercel, use Vercel Serverless Functions for API, Neon for database.

**Environment variables:**
```
DATABASE_URL=postgresql://...
WEB_ORIGIN=https://your-app.vercel.app
NEXT_PUBLIC_API_URL=https://your-app.vercel.app/api
LLM_API_KEY=sk-...
```

### 3. Docker Compose (VPS)

Use `docker-compose.yml` with production overrides:

```bash
# Set environment variables in .env.production
cp .env.production.example .env.production
# Edit .env.production with your values

# Deploy
docker compose -f docker-compose.yml --env-file .env.production up -d
```

---

## CORS Configuration

The API uses the `WEB_ORIGIN` environment variable for CORS. This variable:

- **Supports multiple origins** (comma-separated): `"https://app.com,https://preview.app.com"`
- **Defaults to** `http://localhost:3000` if not set (development fallback)
- **Is required in production** to allow frontend requests

### Example CORS Configurations

**Development:**
```bash
WEB_ORIGIN="http://localhost:3000"
```

**Production (single domain):**
```bash
WEB_ORIGIN="https://pactline.vercel.app"
```

**Production (multiple domains/previews):**
```bash
WEB_ORIGIN="https://pactline.vercel.app,https://pactline-preview.vercel.app,https://staging.pactline.com"
```

---

## Vercel Deployment

### Frontend

1. **Import project** to Vercel
2. **Framework preset:** Next.js
3. **Root directory:** `apps/frontend`
4. **Build settings:**
   - Build command: (auto-detected)
   - Output directory: (auto-detected)
   - Install command: `pnpm install`

5. **Environment variables:**
   ```
   NEXT_PUBLIC_API_URL=https://your-api-url.com
   ```

### Backend API (if using Vercel Functions)

1. Create `vercel.json` in `apps/api`:
   ```json
   {
     "builds": [
       {
         "src": "src/index.ts",
         "use": "@vercel/node"
       }
     ],
     "routes": [
       {
         "src": "/(.*)",
         "dest": "src/index.ts"
       }
     ]
   }
   ```

2. Set environment variables in Vercel dashboard

---

## Railway Deployment (Backend)

1. **Create new project** from GitHub repo
2. **Root directory:** Set to `apps/api` (or use mono repo detection)
3. **Build command:** `pnpm install && pnpm build --filter @pactline/api`
4. **Start command:** `pnpm --filter @pactline/api start`
5. **Environment variables:** Add all required vars from above
6. Railway will auto-assign a PORT, make sure your code uses `process.env.PORT`

---

## Render Deployment (Backend)

1. **Create new Web Service**
2. **Build command:** `pnpm install && pnpm build --filter @pactline/api`
3. **Start command:** `pnpm --filter @pactline/api start`
4. **Environment variables:** Add all required vars
5. Set `PORT=3001` (or leave for Render to auto-assign)

---

## Environment Variables Checklist

Before deploying, ensure these are set:

- [ ] `DATABASE_URL` (Neon connection string)
- [ ] `DATABASE_URL_UNPOOLED` (direct connection)
- [ ] `LLM_API_KEY` (OpenAI or compatible)
- [ ] `WEB_ORIGIN` (your frontend URL for CORS)
- [ ] `NEXT_PUBLIC_API_URL` (your backend URL)
- [ ] `NODE_ENV=production`

---

## Testing After Deployment

```bash
# Test API health
curl https://your-api-url.com/health

# Test CORS (from browser console on your frontend domain)
fetch('https://your-api-url.com/api/incidents')
  .then(r => r.json())
  .then(console.log)

# Should return incident data, not CORS error
```

---

## Troubleshooting

### "CORS policy: No 'Access-Control-Allow-Origin' header"

**Fix:** Ensure `WEB_ORIGIN` is set to your frontend URL in the backend environment variables.

```bash
# Backend .env
WEB_ORIGIN="https://your-frontend.vercel.app"
```

### "Failed to fetch" / API not reachable

**Fix:** Check `NEXT_PUBLIC_API_URL` in frontend environment variables points to correct backend URL.

```bash
# Frontend .env
NEXT_PUBLIC_API_URL="https://your-api.railway.app"
```

### Database connection fails

**Fix:** Ensure `DATABASE_URL` has `?sslmode=require` for Neon, and check connection string is correct.

---

## Security Checklist

- [ ] Never commit `.env` files (already in `.gitignore`)
- [ ] Use environment variables, not hardcoded URLs
- [ ] Set `NODE_ENV=production` in production
- [ ] Use HTTPS for all production URLs
- [ ] Restrict `WEB_ORIGIN` to your actual frontend domains only
- [ ] Rotate API keys if exposed
- [ ] Use connection pooling (`DATABASE_URL` with `-pooler` for Neon)
