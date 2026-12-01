# Startup Instructions - Incident Dashboard

## Current Status

✅ **Implementation Complete**:
- Backend API with real database support
- Mock data fallback (works without database)
- WebSocket real-time updates
- Frontend dashboard with filters, sorting, timeline
- Seed script for database setup

⚠️ **To Test**: You need to start both servers

---

## Quick Start (Works Now - No Database Needed)

### Step 1: Open TWO Terminal Windows

**Terminal 1 - API Server**:
```powershell
cd C:\Users\Abhishek\OneDrive\Desktop\resume projects\Kaya AI Hackathon\Pactline\apps\api
pnpm dev
```

**Terminal 2 - Frontend**:
```powershell
cd C:\Users\Abhishek\OneDrive\Desktop\resume projects\Kaya AI Hackathon\Pactline\apps\frontend
pnpm dev
```

### Step 2: Wait for Startup

**API Terminal** should show:
```
==================================================
🚀 Pactline API Server
==================================================
📍 Listening on: http://localhost:3001
🌐 CORS origins: http://localhost:3000
⚠️  Mock mode: DATABASE_URL not set
   Set DATABASE_URL to connect to real database
==================================================
```

**Frontend Terminal** should show:
```
  ▲ Next.js 15.5.29
  - Local:        http://localhost:3000

 ✓ Ready in 2s
```

### Step 3: Open Dashboard

Visit: **http://localhost:3000/dashboard**

You should see **3 incident cards**:
1. **Chilled Water Pumps - Primary Loop** (CRITICAL, Investigating)
2. **Pump Anchor Kit - Main Basement** (WARNING, Planning)
3. **Piping Tie-In Kit - CHW Loop** (FLOAT_ABSORBED, Mitigated)

---

## What You'll See

### Dashboard Features
- ✅ 3 incident cards with severity badges
- ✅ Days until need date (calculated from today)
- ✅ P(on-time) percentage with confidence indicator
- ✅ Owner and last updated timestamp
- ✅ Filter by status/severity
- ✅ Sort by urgency/severity/updated/created

### Click Any Card
- ✅ Full incident detail page
- ✅ Timeline with 2 events
- ✅ Recovery plan (for Planning/Mitigated incidents)
- ✅ Metric cards (need date, P(on-time), status, owner)
- ✅ Back button to dashboard

### Browser Console
You may see: `"WebSocket error: {}"` - **This is OK!**
- WebSocket works with real database
- In mock mode, it fails gracefully
- Dashboard still loads via HTTP

---

## Common Issues & Solutions

### Issue 1: "Failed to load incidents - The API is not reachable"

**Problem**: API server not running

**Solution**:
1. Check Terminal 1 - Is API running on port 3001?
2. Test manually: Open browser → http://localhost:3001/api/health
3. If port 3001 is busy, change PORT in Terminal 1:
   ```powershell
   $env:PORT=3002
   pnpm dev
   ```
   Then update `.env` in `apps/frontend`:
   ```
   NEXT_PUBLIC_API_URL="http://localhost:3002"
   ```

### Issue 2: Frontend won't start (port 3000 busy)

**Problem**: Another app using port 3000

**Solution**:
```powershell
# Check what's using port 3000
netstat -ano | findstr :3000

# Kill the process (get PID from above)
taskkill /PID <PID> /F

# Or use different port
$env:PORT=3005
pnpm dev
```

### Issue 3: WebSocket error in console

**Status**: **This is expected** in mock mode

**Explanation**:
- Without `DATABASE_URL`, WebSocket may not initialize
- Dashboard works fine via HTTP polling
- Real-time updates only work with database

**To fix**: Set up database (see below)

### Issue 4: Blank dashboard (no cards)

**Problem**: Frontend/API not talking

**Solutions**:
1. Check both terminals are running
2. Test API: http://localhost:3001/api/incidents (should show JSON)
3. Check browser console (F12) for errors
4. Hard refresh: Ctrl+Shift+R

---

## Upgrade to Real Database (Optional)

For WebSocket real-time updates and actual data:

### 1. Get Neon Database

1. Sign up: https://neon.tech (free tier works)
2. Create new project: "pactline-dev"
3. Copy connection string from dashboard

### 2. Configure `.env`

```powershell
cd C:\Users\Abhishek\OneDrive\Desktop\resume projects\Kaya AI Hackathon\Pactline
```

Edit `.env`:
```ini
DATABASE_URL="postgresql://user:password@ep-xxx.aws.neon.tech/pactline?sslmode=require"
DATABASE_URL_UNPOOLED="postgresql://user:password@ep-xxx.aws.neon.tech/pactline?sslmode=require"
```

### 3. Seed Database

```powershell
pnpm db:seed
```

Expected output:
```
✅ Seed completed successfully!
────────────────────────────────
Incidents:       3
────────────────────────────────
```

### 4. Restart API

Stop Terminal 1 (Ctrl+C) and restart:
```powershell
cd apps/api
pnpm dev
```

Should now show:
```
✅ Database: Connected
✅ WebSocket: ws://localhost:3001/ws/incidents
```

### 5. Test Real-time Updates

1. Dashboard: http://localhost:3000/dashboard
2. Console should show: `"WebSocket connected"`
3. Update incident in database:
   ```sql
   UPDATE incidents 
   SET status = 'EXECUTING' 
   WHERE id = 'inc-demo-001';
   ```
4. Dashboard auto-updates (no refresh!)

---

## Files You May Want to Check

### Mock Data
`apps/api/src/routes/incidents-mock.ts` - Edit to add more mock incidents

### API Routes
`apps/api/src/routes/incidents.ts` - Main API logic

### Dashboard Components
`apps/frontend/src/components/incidents/` - All dashboard components

### Environment
`apps/frontend/.env.local` - Frontend config (create if needed)
`Pactline/.env` - Backend config

---

## Testing Checklist

After starting both servers:

- [ ] Visit http://localhost:3001/api/health → Shows `{"status":"ok"}`
- [ ] Visit http://localhost:3001/api/incidents → Shows JSON with 3 incidents
- [ ] Visit http://localhost:3000/dashboard → Shows 3 incident cards
- [ ] Click first card → Navigate to detail page → Shows timeline
- [ ] Click back button → Return to dashboard
- [ ] Open filter panel → Check "CRITICAL" → Shows 1 card
- [ ] Clear filters → Shows 3 cards again
- [ ] Sort dropdown → Select "Severity (high → low)" → Cards reorder

If all checked ✅ → Dashboard working!

---

## Next Steps

Once dashboard is working:

1. **Add more mock incidents**: Edit `incidents-mock.ts`
2. **Test filters**: Try different status/severity combinations
3. **Test sorting**: Try all sort options
4. **Check mobile**: Resize browser to 390px
5. **Test dark mode**: Toggle theme in browser DevTools
6. **Set up database**: For real-time updates
7. **Build other screens**: Schedule, Compliance, Approvals (Phase 4D-4H)

---

## Support Files

- **QUICK_START.md** - Detailed setup guide
- **BACKEND_IMPLEMENTATION.md** - Backend architecture
- **INCIDENT_DASHBOARD_IMPLEMENTATION.md** - Frontend architecture
- **DEPLOYMENT.md** - Production deployment
- **apps/frontend/src/components/incidents/README.md** - Component docs

---

## Architecture Diagram

```
Terminal 1 (API)          Terminal 2 (Frontend)
     ↓                             ↓
http://localhost:3001      http://localhost:3000
     │                             │
     │ ←──── HTTP GET ──────────── │
     │        /api/incidents        │
     │                             │
     │ ─────── JSON ──────────────→ │
     │    (3 incidents)            │
     │                             │
     │ ←──── WebSocket ────────────│
     │   ws://localhost:3001       │
     │   /ws/incidents             │
     │                             │
     │ ─── Real-time updates ─────→│
     │                             │
     ↓                             ↓
 Mock Data Array           React Components
 (or Database)             (Dashboard, Cards)
```

---

## Status: Ready to Test! 🚀

The dashboard is **fully implemented** and ready to test.

**All you need to do**: Start both servers in separate terminals (see Step 1 above).

No database required for initial testing - mock data works out of the box!
