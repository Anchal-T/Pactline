# Phase 4 Backend APIs - Implementation Summary

## Overview

Built complete mock backend APIs for Schedule (4D), Compliance (4E), Recovery (4F), Approvals (4G), and Agent Log (4H) sections. These provide realistic data for frontend development and demo purposes until the real backend implementation is wired up.

## API Routes Created

### 1. Schedule Impact API (`/api/schedule`)
**File**: `apps/api/src/routes/schedule.ts`

**Endpoint**: `GET /api/schedule/impact/:incidentId`

**Mock Data** for 3 incidents (inc-demo-001, inc-demo-002, inc-demo-003):
- Baseline vs current forecast completion dates
- Delay days and P(on-time) probability
- Affected activities with:
  - Baseline vs forecast start/finish dates
  - Critical path status
  - Total float and consumed float
- Monte Carlo simulation results (p50, p80, p95 completion dates)
- Critical path sequence

**Example Response**:
```json
{
  "incident_id": "inc-demo-001",
  "baseline_completion": "2027-02-15",
  "current_forecast": "2027-02-24",
  "delay_days": 9,
  "p_on_time": 0.23,
  "affected_activities": [...],
  "critical_path": ["act-pump-install", "act-pipe-connect", ...],
  "monte_carlo": { "p50_completion": "2027-02-24", ... }
}
```

---

### 2. Compliance Matrix API (`/api/compliance`)
**File**: `apps/api/src/routes/compliance.ts`

**Endpoint**: `GET /api/compliance/:packageId`

**Mock Data** for pkg-pump-chw-001 with 3 candidates:
- Requirement set details (ID, version)
- 3 candidates: Trane CCAP0120, Bell & Gossett 1510, Taco FI-1200
- 5 requirements (flow rate, head, efficiency, motor voltage, NPSH)
- Each cell contains:
  - Verdict: PASS / FAIL / UNKNOWN / NOT_APPLICABLE
  - Confidence: HIGH / MEDIUM
  - Value extracted from submittal
  - Source reference (PDF page, curve ID)
  - Notes explaining the verdict
- Summary statistics per candidate

**Example Cell**:
```json
{
  "verdict": "PASS",
  "confidence": "HIGH",
  "value": "118 ft",
  "source_ref": "submittal-bg-001.pdf#page=2&curve=e-1510",
  "notes": "Within tolerance per ISO 9906 Grade B"
}
```

**Key Features**:
- Demonstrates PASS (B&G), FAIL (Trane head), UNKNOWN (Taco curve error)
- Shows mandatory vs optional requirements
- Realistic compliance checking scenarios from AGENTS.md

---

### 3. Recovery Options API (`/api/recovery`)
**File**: `apps/api/src/routes/recovery.ts`

**Endpoint**: `GET /api/recovery/:incidentId/options`

**Mock Data** for inc-demo-001:
- Recommended option ID
- 3 recovery options:
  1. **Expedite original supplier** ($12.5k freight, P=68%, 7 days faster)
  2. **Substitute B&G 1510** ($2.8k cost delta, P=82%, 10 days faster) ✅ Recommended
  3. **Accept delay** ($0, P=23%, baseline)
- Each option includes:
  - P(on-time) probability
  - Forecast arrival date
  - Cost delta (USD)
  - Required approvals
  - Blockers
  - Step-by-step plan with status (COMPLETED / PENDING)
  - Confidence tier + reason
- 2 eliminated options with rejection reasons
- Pareto frontier data (cost vs P(on-time))

**Decision Support**:
- Shows hard constraints (Taco head failure)
- Shows operator reasoning (B&G best cost/schedule tradeoff)
- Links to approval requirements

---

### 4. Approvals API (`/api/approvals`)
**File**: `apps/api/src/routes/approvals.ts`

**Endpoints**:
- `GET /api/approvals` - List approvals (filterable by status)
- `GET /api/approvals/:id` - Get single approval
- `POST /api/approvals/:id/decide` - Approve/reject decision

**Mock Data**: 3 pending approvals for inc-demo-001:
1. **Technical substitution** (Engineer approval)
   - B&G 1510 substitute pump
   - Pinned revisions (requirement set, config, offer, plan)
   - Evidence summary with compliance findings
   - Operator recommendation: APPROVE (HIGH confidence)
   
2. **Budget increase** (PM approval)
   - $2,800 cost increase (15.1%)
   - Justification: Avoids $45k liquidated damages
   - Recommendation: APPROVE (HIGH confidence)

3. **Change order** (PM approval)
   - $12,500 expedited freight
   - Recommendation: CONSIDER (MEDIUM confidence)
   - Notes: Substitute more cost-effective

**Features**:
- Approval expiry timestamps
- Pinned revisions (requirement_set, config, offer, plan)
- Evidence summaries with structured findings
- Operator recommendations with confidence
- Status tracking (PENDING / APPROVED / REJECTED)

---

### 5. Agent Activity Log API (`/api/agents`)
**File**: `apps/api/src/routes/agent-activity.ts`

**Endpoints**:
- `GET /api/agents/activity` - List activity (filterable by incident, role, type)
- `GET /api/agents/activity/stats` - Aggregate statistics

**Mock Data**: 10 recent activities showing:
- **Specialist calls**:
  - S2 Investigation (gpt-4o, 3292 tokens, $0.0197, 3.2s)
  - S3 Compliance (gpt-4o, 4795 tokens, $0.0287, 4.9s)
  - S4 Product Discovery (gpt-4o-mini, 2123 tokens, $0.0032, 1.8s)
- **Operator decisions**:
  - Recovery evaluation (o1, 6354 tokens, $0.1588, 12.5s)
- **Other activity types**:
  - Approval requests
  - Event ingress
  - Schedule analysis

**Activity Types**:
- SPECIALIST_CALL
- OPERATOR_DECISION
- APPROVAL_REQUEST
- EVENT_INGRESS
- SCHEDULE_ANALYSIS

**Roles**:
- INVESTIGATION
- COMPLIANCE_EXTRACTION
- ALTERNATIVE_SOURCING
- OPERATOR

**Stats Endpoint** provides:
- Total activities
- Total cost (USD)
- Total tokens used
- Average latency
- Breakdown by role and type

---

## Frontend Pages Created

Created placeholder pages at:
- `/schedule` - Schedule impact view (4D)
- `/compliance` - Compliance matrix (4E)
- `/approvals` - Approval queue (4G)
- `/agent-log` - Agent activity log (4H)

Each page uses the existing `Screen` component with the `Pending` state showing the endpoint they will read once wired up.

## Integration

Updated `apps/api/src/index.ts` to wire all routes:
```typescript
app.route("/api/schedule", scheduleRoute);
app.route("/api/compliance", complianceRoute);
app.route("/api/recovery", recoveryRoute);
app.route("/api/approvals", approvalsRoute);
app.route("/api/agents", agentActivityRoute);
```

## Checklist Updates

Updated `docs/checklist.md`:
- 4B (Dashboard) - ✅ Complete
- 4C (Detail/Timeline) - ✅ Complete
- 4D (Schedule) - ✅ Backend API ready, 🟡 Frontend UI pending
- 4E (Compliance) - ✅ Backend API ready, 🟡 Frontend UI pending
- 4F (Recovery) - ✅ Backend API ready, 🟡 Frontend UI pending
- 4G (Approvals) - ✅ Backend API ready, 🟡 Frontend UI pending
- 4H (Agent Log) - ✅ Backend API ready, 🟡 Frontend UI pending

## Testing

All routes return 200 OK with realistic mock data:

```bash
# Schedule
GET http://localhost:3001/api/schedule/impact/inc-demo-001

# Compliance
GET http://localhost:3001/api/compliance/pkg-pump-chw-001

# Recovery
GET http://localhost:3001/api/recovery/inc-demo-001/options

# Approvals
GET http://localhost:3001/api/approvals
GET http://localhost:3001/api/approvals/approval-technical-substitution
POST http://localhost:3001/api/approvals/approval-technical-substitution/decide
  Body: { "decision": "APPROVE", "reason": "..." }

# Agent Activity
GET http://localhost:3001/api/agents/activity
GET http://localhost:3001/api/agents/activity?incident_id=inc-demo-001
GET http://localhost:3001/api/agents/activity?role=OPERATOR
GET http://localhost:3001/api/agents/activity/stats
```

## Next Steps

1. **Frontend UI Implementation**:
   - 4D: Schedule Gantt chart with before/after comparison
   - 4E: Compliance matrix table with evidence viewer
   - 4F: Recovery option cards with Pareto frontier chart
   - 4G: Approval cards with approve/reject actions
   - 4H: Activity log table with filters

2. **Real Backend Wiring**:
   - Connect to actual database via IncidentStore
   - Implement real schedule engine calculations
   - Connect to equipment module for compliance checks
   - Wire operator planner for recovery options
   - Connect to audit_events table for activity log

3. **WebSocket Streams**:
   - `/ws/agent-activity` for real-time activity updates
   - Consider schedule impact updates on event changes

## Design Principles

All mock data follows the design principles from AGENTS.md:
- **No invention**: Every value has a source reference or is marked as calculated
- **Confidence tiers**: HIGH/MEDIUM explicitly stated
- **Explicit unknowns**: UNKNOWN verdicts when evidence insufficient
- **Approval pins**: Exact revision pins for every approval
- **Cost transparency**: Model usage and cost tracked per call
- **Operator reasoning**: Recommendations include confidence + reason

Mock data is realistic enough for:
- Demo video recording
- Frontend UI development
- Judge evaluation of the system design
