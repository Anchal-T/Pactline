# Pactline — Build Checklist

> **Product:** Procurement Continuity Operator — a suite of MCP-callable specialist agents plus a durable operator for construction procurement recovery
> **Primary Track:** Track 03 (Vertical Agents) | **Supporting:** Track 01 (durable execution, long-horizon work)
> **Submission Deadline:** Sunday, December 6, 2026, 23:45 IST
> **Equipment Niche (Prototype):** Chilled-water horizontal end-suction centrifugal pumps (commercial HVAC / data-center CHW plant), 400 V / 3 ph / 50 Hz
> **Last updated:** November 27, 2026 — re-planned after research ([docs/01](01_Research_Synthesis.md)); suite expanded from 3 to 9 specialists ([docs/03](03_Agent_Suite_Specification.md))

---

## How to use this checklist

Each phase is **self-contained enough for a separate person/pair to pick up**. Dependencies are marked. Start full dashboard views (4B–4H) after the deterministic kernel and all 12 required scenarios pass (Phase 3G), or scaffold against mocks first. The [runtime architecture](https://app.notion.com/p/42358d57c29881aab441d6b9870af6a2) and [AGENTS.md](../AGENTS.md) define the agreed stack and verification gate. Every item is tagged by tier:

- **[M] Must** — required for a credible Round 1 submission. Do these first.
- **[S] Should** — strong differentiators; start only when the Musts in your lane are green.
- **[X] Stretch** — only if time remains after Dec 4.

**Judging weights to keep in mind:** Accuracy 40% · Customer value 30% · Trust (sources, confidence, nothing made up) 20% · Build quality 10%. Judges will try **unseen inputs**.

**Acceptance test for backend work:** the hero scenario in [05 Reference Execution Trace](05_Reference_Execution_Trace.md). A milestone is done when the trace runs further than before.

**Legend:**
- ⬜ = Not started
- 🟡 = In progress, including scaffolds and drafts
- ✅ = Done
- 🔴 = Blocked (note blocker)
- 👤 = Assignee field — write your name

---

## Current reality (Dec 4)

| Area | State |
| --- | --- |
| Monorepo, pnpm, turbo, TS strict | ✅ |
| `packages/schedule-engine` (CPM, float, calendars, delay impact, tests) | ✅ |
| `apps/frontend` shell (4A) | ✅ |
| `packages/domain`, `db`, `equipment-module`, `execution-gateway`, `incident-runtime`, `agent-workers`, `eval-harness`, `apps/api`, `apps/mcp` | 🟡 scaffolds (5–76 lines each) |
| Fixtures: schedule activities, product configurations, submittals | ✅ complete |
| **Event ingestion integrity (ANC-83,84,88)** | ✅ **COMPLETED** |
| **Approval fixes (ANC-82,85)** | ✅ **COMPLETED** |
| **Compliance agent document path (ANC-40)** | ✅ **COMPLETED** |
| **MCP surface** | ✅ **COMPLETED** |
| **Repeatable proof run (ANC-80)** | ✅ **COMPLETED** |
| **API and WebSocket access control (ANC-81)** | ✅ implementation complete; security regression check passes |
| **Alternative sourcing specialist (ANC-41)** | ✅ catalog-only specialist and MCP registration verified |
| **Compliance agent document path (ANC-40)** | ✅ **COMPLETED** |
| **MCP surface** | ✅ **COMPLETED** |
| **Repeatable proof run (ANC-80)** | ✅ **COMPLETED** |

---

## Phase 0: Shared Contract (do first — unblocks everyone)
> **Owner:** 1 person | **Depends on:** nothing | **Est.:** 0.5 day | **Spec:** [docs/03 §3](03_Agent_Suite_Specification.md)

- ✅ 👤 ___Abhishek________ **[M]** `packages/domain/src/contracts.ts`: Zod for `SpecialistResult<T>`, `SourceRef`, `Confidence`, `Finding`, `HumanHandoff`, `EntityRef`, `StatePin`, `Assertion` (+ `Locator`, `ModelUsage`). Cross-reference rules at schema level: unique `ref_id`s, every cited ref exists in `evidence`, `NEEDS_HUMAN` needs a handoff, no blocking handoff beside `OK`. Two additive extensions to docs/03: optional `SourceRef.expires_at` (quote validity) and `assertions[]` on the envelope (feeds the Conflict Detector, 2G).
- ✅ **[M]** Envelope validator `validateEnvelope` / `parseAndValidate` (`validator.ts`), rules enforced in code: 1 no source no claim (verdict → UNKNOWN, forced `NEEDS_HUMAN` with a `MISSING_EVIDENCE` handoff), 2 **no invention** (entity must resolve, identity cannot rest on derived values → reject, status `ERROR`), 3 **verbatim excerpt** (whitespace-normalised; ref dropped and tier capped at POSSIBLE; unloadable source fails closed), 4 confidence and severity independent, 5 `INSUFFICIENT_EVIDENCE` → `ABSTAINED`, verdicts and suggestions withdrawn, `presentable: false` plus a `missingEvidence` list, 6 **stale cap** (email 7 days default, quote `expires_at`, per-kind overrides; never raises a tier). Pure function, does not mutate its input.
- ✅ **[M]** `idempotencyKey({specialist, version, input})` = `sha256:` of `specialist@version` + canonical JSON (`canonicalJson`: sorted keys, NFC, rejects NaN/Date/function/bigint) and `createIdempotentRunner(cache)`: cached replay with empty `model_usage`, concurrent callers share one run, `ERROR` never cached, key/result mismatch refused, cache is clone-safe. Node-only, exported from `@pactline/domain/server` so the frontend bundle stays clean. `ResultCache` interface is ready for a Postgres-backed implementation in 2A.
- ✅ **[M]** MCP schemas generated from the same Zod: `specialistOutputSchema(resultSchema)` (JSON Schema for `outputSchema`), `toolInputSchema`, and `specialistEnvelopeShape` for SDKs that take a raw shape. Test asserts it is an object schema with every envelope field, real enums and `additionalProperties: false`.
- ✅ **[S]** Grounding validator `checkGrounding` / `groundedOrTemplate` (`grounding.ts`): identifiers, ISO dates, currency amounts, significant numbers (decimal, unit-bearing or 3+ digits) and vendor names in model prose must appear in the structured result, else the deterministic template is used and `provenance: "template"` is returned with the ungrounded tokens. `allow` list for standards such as ISO-9906.
- ✅ **Tests:** 62 passing in `packages/domain` (`pnpm --filter @pactline/domain test`); all workspace packages still typecheck.
- 🟡 **Known limits (carry into Phase 2/3):** the validator takes `sourceText` and `resolveEntity` as injected functions, so the real loaders (document store, catalog) land with 2A and 3B. Grounding is lexical: it cannot detect an invented vendor that is not in the supplied `vendors` list, and it flags legitimately derived numbers (a model-computed difference), so those should be computed in code and passed in the structured result.

---

## Phase 1: Data & Domain Foundation
> **Owner:** 1 person | **No dependencies** | **Est.:** 2 days | **Spec:** [docs/07](07_Canonical_Demo_Dataset.md)
> **What this delivers:** Sandbox project and procurement fixtures paired with authentic public mechanical specifications and manufacturer pump data.

### 1A — Project Schedule Data
- ✅ Create the synthetic baseline (`sched-rev-001`) with 12 activities and 12 finish-to-start dependencies. [Schedule fixture](../data/fixtures/project-schedule.json)
- ✅ Define activity types for design, procurement, fabrication, delivery, inspection, installation, and commissioning.
- ✅ Set workday durations, planned dates, and predecessor/successor relationships.
- ✅ Include a critical path through pump installation and 13 workdays of float for site preparation.
- ✅ Define the workweek, holiday exclusions, and the site-preparation start constraint.
- ⬜ **[M]** Align/expand to 14 activities + `sched-rev-003` if needed by docs/07 §2 and tune durations to match docs/05, then freeze
- ⬜ **[S]** PERT ranges per activity for Monte Carlo (defaults documented)

### 1B — Equipment & Procurement Data
- ✅ Create three sandbox packages for chilled-water pumps, anchor kits, and piping connection kits. [Procurement fixture](../data/fixtures/equipment-packages.json)
- ✅ Link each package to a schedule activity through a `MaterialNeed` with a quantity, required usable date, and readiness buffer.
- ✅ Add PO lines with fictional suppliers, quantities, release dates, and contractual arrivals.
- ✅ Add an active allocation for each material need within the linked PO line quantity.
- ✅ Add planned fabrication, test, dispatch, and delivery milestones.
- ✅ Record an initial vendor acknowledgment for each PO line.
- ⬜ **[S]** Vendor promise-vs-actual history (≥3 past deliveries per vendor) for S5 slip ratio

### 1C — Technical Specifications & Requirements & Authentic Product Data
- ✅ Create the 60 Hz technical reference dataset from the NPS CHWP-1 schedule and project specifications (`reqset-pump-r2`). [Pump reference fixture](../data/specs/pump-reference.json)
- ✅ Record typed duty-point, equipment, motor, and insulation criteria with applicability, evidence needs, and tolerance assumptions. Site NPSH, physical fit, materials, and pressure limits are recorded as open criteria.
- ✅ Digitize the Bell & Gossett e-1510 and Taco FI curves for the selected impellers, speeds, and water basis. Store sampled head, efficiency, and NPSHr with source locators and estimated reading error.
- ✅ Check that the fixture supports a head pass, a head failure, and an unknown motor finding.
- ✅ Retain the superseded 50 Hz values for context. [Historical draft](../data/specs/pump-spec.md)
- ⬜ **[M]** Add `reqset-pump-r3` revision for approval-invalidation scenario (scenario 6) + 2 held-out configs
- ⬜ **[M]** `data/SOURCES.md` provenance & licence log (URL, page, retrieval date, SHA-256)
- ⬜ **[M]** Verify ISO 9906 grade tolerance values and operating-region rule from the standard before encoding

### 1D — Demo Event Sequence & Documents
- ✅ Script events 01–11 with ordered replay paths and expected outcomes. [Demo fixtures](../data/fixtures/demo-events/README.md)
- ✅ Event 1 moves the forecast arrival to January 7 and the earliest installation start to January 11. [Delay event](../data/fixtures/demo-events/01-vendor-delay.json)
- ✅ Event 2 records one bounded follow-up and the later supplier-silence escalation.
- ✅ Event 3 records the head-pass, head-fail, missing-motor, and expired-offer inputs.
- ⬜ **[M]** Verify selected motor and site evidence before treating a candidate as fully compliant.
- ✅ Events 4–5 record the simulated human decisions with separate roles and matching approval pins.
- ✅ Events 6–7 replay receipt and inspection from a verified recovery seed. Event 8 uses the same seed in a separate replay before receipt or acceptance.
- ✅ Events 9–11 cover tainted vendor text, float absorption, and an out-of-order commitment.
- ✅ Vendor email, searchable PDF and 15 inert visibility and taint cases. [Document manifest](../data/fixtures/document-fixtures-manifest.json)
- ✅ **[S]** Synthetic 60 Hz nameplates with a 208 V match and 460 V-only mismatch, both marked SANDBOX.
- ✅ **[S]** Three sandbox quote PDFs with differing exclusions for S8.

### 1E — Evaluation Datasets
- ⬜ 👤 ___________ **[M]** `data/eval/dev/` + `data/eval/heldout/` with hand-labelled `expected.json` (second-person review)
- ⬜ **[M]** Freeze held-out set on **Dec 3**; never referenced by prompts
- ⬜ **[S]** Synthetic lead-time promise/actual pairs (documented generator, labelled SYNTHETIC) for conformal calibration

---

## Phase 2: Deterministic Kernel
> **Owner:** 1–2 people | **Parallel with Phase 1** | **Est.:** 3 days

### 2A — World State Store (Neon Postgres + Drizzle)
- ✅ 👤 ___Abhishek________ **[M]** Set up Neon PostgreSQL and Drizzle migrations (database client and migration configuration scaffolded). [Database package](../packages/db/package.json)
- ✅ **[M]** Schema for plan-doc §15 entities **plus** `facts` (bi-temporal: `valid_from/valid_to/recorded_at/source_event_id`), `entity_links`, `plans`, `plan_steps`, `specialist_tasks`, `audit_events`, `calibration`, `prequal_scorecards`
- ✅ **[M]** Append-only commitment history; versioned records
- ✅ **[M]** DB constraints for invariants 1, 3, 5, 7, 8 (allocation sum, offer evidence/expiry NOT NULL, closure, baseline immutability, open-incident CHECK)
- 🟡 **[M]** Seed loader from Phase 1 fixtures
- 🟡 **[M]** Read projections and CRUD/query functions for API/UI

### 2B — Schedule Engine
- ✅ 👤 ___Abhishek________ Deterministic CPM/float calculator — `packages/schedule-engine`
- ✅ Forward pass (early start / finish)
- ✅ Backward pass (late start / finish)
- ✅ Total float per activity
- ✅ Critical path
- ✅ Impact analysis (`analyzeDelay`): delayed activities, float consumed, critical path affected, projected dates, `NONE | FLOAT_ABSORBED | WARNING | CRITICAL`
- ✅ Working-day calendars, holidays, lags, milestones, SNET constraints
- ✅ Unit tests with known schedule → known results
- ✅ 👤 ___Abhishek________ **[M]** Monte Carlo layer: seeded RNG, 5–10k runs, P(meet need date), p50/p80 finish, criticality index
- ✅ **[M]** Counterfactual API: re-run per recovery option → ΔP(on-time)
- ⬜ **[S]** Schedule-quality findings (open ends, cycles, missing logic)
- ⬜ **[S]** **Keploy:** record `POST /api/events/ingest` during demo replay → `apps/api/keploy/`

### 2C — Incident State Machine
- ✅ 👤 ___Abhishek________ **[M]** Implement incident lifecycle manager using the existing states, including `CLOSED` per [docs/04 §3](04_System_Workflows.md). [Domain entities](../packages/domain/src/entities.ts)
- ✅ **[M]** Define valid transitions with preconditions
- ✅ **[M]** Enforce invariants: require verified accepted quantity or valid waiver with schedule disposition before closure; no duplicate procurement allocation; reopen from `MITIGATED` on new evidence; owner + next action/blocker + review deadline on every open incident
- ✅ **[M]** Optimistic version checks; transition audit log
- ✅ **[M]** Unit tests for valid/invalid transitions

### 2D — Event Ingress & Normalization
- ✅ 👤 ___Abhishek________ **[M]** Align the event envelope and fixture IDs (UUIDs vs `evt-001` in delay fixture). [Event schema](../packages/domain/src/events.ts)
- ✅ **[M]** Wire `POST /api/events/ingest` to validate the envelope and call `IncidentRuntime.ingestEvent()`. [Event route](../apps/api/src/routes/events.ts)
- ✅ **[M]** Dedupe by `(source, source_event_id)`; out-of-order handling by `source_version`/effective date
- ✅ **[M]** Propagation: record `VendorCommitmentChanged` in append-only history → PO line forecast → need → impact → incident trigger [**COMPLETED Dec 2024** - `event-propagation.ts`]
- ✅ **[M]** **Taint marking** on untrusted fields; deterministic cross-checks promote to `verified`
- ✅ **[M]** **ANC-83/84/88 fixes**: Event ingestion now stores events, validates date values, prevents dedupe key collisions with `||` separator, restricts system-only event types

### 2E — Policy & Execution Gateway
- ✅ 👤 ___Abhishek________ **[M]** Action classes `READ | DRAFT | EXTERNAL_WRITE | BINDING` and required approvals
- ✅ **[M]** Approval pin + expiry re-check inside the enqueue transaction; approvals granted after the gateway clock or with `expires_at <= granted_at` are rejected (ANC-86)
- ✅ **[M]** `action_receipts` outbox with deterministic idempotency key; `DISPATCHING` before execute
- ✅ **[M]** `reconcile(idempotencyKey)` before retry; `UNCERTAIN → ESCALATED`
- ✅ **[M]** **Taint policy:** no tainted argument to a side effect without human approval; recipient allow-list; rate limits
- ✅ **[M]** `SandboxExternalAdapter` with fault injection (crash after write, timeout)
- ✅ **[M]** **ANC-82/85 fixes**: Updated approvals route with real database storage, argument hash binding for approvals, added migration for new schema fields, updated ExecutionGateway.verifyApproval() to check arguments hash

### 2F — Pump Compliance Evaluator (EquipmentModule)
- ✅ 👤 ___Abhishek________ **[M]** `CentrifugalPumpModule` behind `EquipmentModule` interface
- ✅ **[M]** Monotone (PCHIP) interpolation within digitized range; **no extrapolation → UNKNOWN**
- ✅ **[M]** Affinity laws for impeller trim / speed
- 🟡 **[M]** Checks: head at duty with ISO 9906 grade tolerance; efficiency at duty; operating region vs BEP; NPSH margin; motor non-overload to end of curve; electrical (V/ph/Hz/IE); flanges DN/PN; materials; fluid temperature
- 🟡 **[M]** PASS / FAIL / UNKNOWN / NOT_APPLICABLE with evidence refs per finding
- ⬜ **[M]** **Calibrated abstention:** |margin| < extraction error band → UNKNOWN
- 🟡 **[M]** Unit tests: known curves → known verdicts (A/B/C)
- ⬜ **[S]** Stub second module (AHU fan or chiller) to prove the seam
- ⬜ **[S]** **Keploy:** record `pactline_check_submittal` MCP calls → `apps/mcp/keploy/`

### 2G — Entity Resolver & Conflict Detector (new)
- ⬜ 👤 ___________ **[S]** Model-string canonicalisation (`mfr, series, suction×discharge×impeller`)
- ⬜ **[S]** Fellegi–Sunter-style match weights (pg_trgm blocking, Jaro-Winkler) with per-field contributions for the waterfall UI
- ⬜ **[S]** Conflict detector: join specialist `Assertion`s on `claim_key` → `DisagreementRaised` with both citations

---

## Phase 3: Specialist Agents & Operator (LLM + deterministic)
> **Owner:** 1–2 people | **Depends on:** Phase 0, 2A, 2D (skeletons can start now) | **Est.:** 4 days | **Spec:** [docs/03 §4](03_Agent_Suite_Specification.md)

### 3A — Agent Framework Setup
- ✅ 👤 ___Abhishek________ **[M]** Stateless, read-only LangChain `ChatOpenAI` workers (`AgentWorkers`, `OperatorDecider`) via Cloudflare AI Gateway or OpenAI-compatible endpoint; role tiers `extraction | vision | operator`; Neon owns durable execution state. [Agent workers package](../packages/agent-workers/package.json) · [Environment example](../.env.example)
- ✅ **[M]** Delegation contract (task_id, incident_id, role, objective, StatePin, evidence refs, budget, deadline, output schema)
  - ANC-90: the objective and evidence refs are now stored with each task and reach the specialist unchanged. `operatorDecider` takes them from the plan's `SPECIALIST_CALL` step for that specialist (objective `<title>: <rationale>`, the step's `evidence_refs`). Reopen reassessments get a fixed objective and an empty evidence list. `specialist_tasks.objective` (now nullable) and `specialist_tasks.evidence_refs` (new, migration `0013_specialist_task_brief.sql`) hold them. `specialistRunner` validates them with `TaskBriefSchema` and hands them to the registry entry on the task. S3 reads the named evidence alongside its input's own refs. A task stored without an objective or evidence list still runs, and its result's `assumptions` names the gap. Read models show "no objective recorded" rather than inventing a label. A stored empty list means the operator named no evidence and is not a gap. A malformed stored brief fails the task. `TaskExecutor` in `agent-workers` passes the same fields through and reports the gap as `gaps`. Tests: [`task-brief.test.ts`](../packages/incident-runtime/src/task-brief.test.ts), [`task-executor.test.ts`](../packages/agent-workers/src/framework/task-executor.test.ts). Still open: S2 and the other specialists take no evidence list yet, so only S3 acts on the refs. The migration has not been applied to a Neon branch in this change.
- ✅ **[M]** `tickTasks` with `FOR UPDATE SKIP LOCKED`; stale-pin results kept for audit, not executed (`PostgresTaskQueue`; tasks are queued inside the incident commit, ANC-52)
- ✅ **[M]** Bounded delegation (max depth, parallelism, timeout → escalate)
- ✅ **[M]** `model_usage` capture (model, tokens, cost, ms) on every call
- ✅ **[M]** Quarantined extraction helper (narrow schema, spotlighting/datamarking of untrusted text)

### 3B — Document Pipeline (new; feeds S3, S4, S8, S9)
- 🟡 👤 ___Abhishek________ **[M]** Layout parse with page + bbox (Docling or Marker sidecar), cached by content hash *(cache & `StubLayoutParser` done; Docling/Marker sidecar pending)*
- ✅ **[M]** Spec compiler: CSI-structured spec → typed `Requirement[]` with verbatim quotes; human approves the rule set once
- ✅ **[M]** Submittal value extraction ×2 with disagreement → `CONFLICTING_SOURCES`
- ⬜ **[S]** Vision curve digitizer: axis calibration + polyline ×3–5, median, PCHIP fit, RMS vs ground truth
- ⬜ **[S]** `pactline_ingest_document` as a long-running MCP task

### 3C — Specialists (each = MCP tool returning `SpecialistResult`)
- ⬜ 👤 ___________ **[M] S1 Delivery Risk** — CPM + Monte Carlo, P(on-time), criticality index [**PARTIAL:** Schedule engine complete, needs specialist wrapper]
- ✅ 👤 ___Abhishek________ **[M] S2 Investigation** — bi-temporal fact diff, freshness, labelled hypotheses, missing evidence, next questions, vendor slip ratio [**COMPLETE:** `investigation/specialist.ts`]
- ⬜ 👤 ___________ **[M] S3 Spec & Submittal Compliance** — dual citations, verdict recommendation, abstention (crown jewel) [**PARTIAL:** EquipmentModule complete, needs document pipeline integration. ANC-97: completed S3 results are now recorded as `compliance_findings`; see 4E]
- ✅ 👤 ___Abhishek________ **[M] S4 Product Discovery / Equivalents** — closed catalog only, affinity trim, every candidate re-checked by S3, fit score (`sourcing/specialist.ts`, `world-store.ts`, and `apps/mcp/src/tools/find-equivalents.ts`; 12 focused tests passing)
- ✅ 👤 ___Abhishek________ **[M] S5 Lead-Time Forecast** — mixture prior from dated market reports, vendor slip adjustment, split-conformal intervals, STOCKED vs ETO regimes [**COMPLETE:** `lead-time/specialist.ts`]
- ✅ 👤 ___Abhishek________ **[M] S6 Recovery Planner** — hard constraints → counterfactual ΔP(on-time) → cost frontier; grounded drafts [**COMPLETE:** [`recovery/planner.ts`](../packages/agent-workers/src/recovery/planner.ts)] *(ANC-42 audit: expedite / substitute / split / resequence / temporary bridge; hard constraints (forbidden action, budget, lot shape, exact remaining quantity, PO allocation, offer expiry, mandatory FAIL or UNKNOWN) eliminate an option before ranking; cited approval + logistics workdays are added to the arrival before the usable date is projected; per option usable date p50, P(on-time) and ΔP, cost delta, risk notes, required approvals and blockers; missing evidence is a blocker, never a number. Eliminated entries now carry `kind` (planner 1.1.0). New tests pin the lead-time shift, mandatory-FAIL-before-ranking, expedite and resequence behaviour.)*
- ⬜ 👤 ___________ **[S] S7 Vendor Pre-Qualification** — rule scorecard PASS/FLAG/FAIL/UNKNOWN; cached public-registry snapshots; entity-match gate
- ✅ 👤 ___Jayanth________ **[S] S9 Receiving Verification** — nameplate photo ×3 agreement vs PO + approved submittal → ACCEPT/HOLD/REJECT *(ANC-73: `pactline_verify_receipt` returns field-level MATCH / MISMATCH / UNKNOWN with photo citations, a disposition per unit, and an accepted quantity that counts only verified units. Deterministic tests cover a full match, 50 Hz / IE2 / wrong-model mismatches, unreadable photos, a partial receipt that keeps closure blocked (scenario 9), and nameplate prompt injection. Live vision-model cost and latency are not yet measured.)*
- ⬜ 👤 ___________ **[S] S8 Quote Leveling** — pump-package exclusion taxonomy, plug values with basis, RFI drafts
- ⬜ **[X]** Vendor discovery (rep locators / directories, source-required)

### 3D — Procurement Operator (Track 01)
- ✅ 👤 ___Abhishek________ **[M]** Event → load incident + world snapshot → decide next step (structured output) (`OperatorDecider` in `packages/agent-workers/src/operator/decider.ts`)
- ✅ **[M]** Plan-as-data (`plans`, `plan_steps`), replan on new evidence with visible diff (`OperatorPlanStore`, `MemoryPlanStore`, `replanWithDiff` in `planner.ts`; Postgres `OperatorPlanStore` adapter can plug in when DB `plans` table lands)
- ✅ **[M]** Parallel dispatch (S1 ‖ S2 ‖ S4) and result collection (`dispatchParallelSpecialists` in `coordinator.ts`)
- ✅ **[M]** Approval request generation with exact pins (`buildApprovalRequest` in `planner.ts`)
- ✅ **[M]** Follow-up timers (vendor response, approval expiry, post-mitigation monitoring) with bounded retries → escalate (`evaluateFollowUpTimer` in `planner.ts`)
- ✅ **[M]** Crash recovery: resume from DB state, zero duplicate actions (`resumeOperatorFromState` in `planner.ts`)
- ✅ **[S]** Disagreement handling: conflict card + citation-only verifier call (`detectDisagreements`, `verifyDisagreementWithCitations` in `coordinator.ts`)
- ✅ **[S]** Generic job planner `pactline_run_job` over the tool registry (side-effect classes enforced by gateway) (`executePlannedJob` in `coordinator.ts`)

### 3G — Pre-UI Verification
- ✅ Implement the 12 required scenarios. All 12 mandatory scenarios are implemented in [Scenario suite](../packages/eval-harness/src/scenarios/index.ts), plus `operator-e2e.test.ts`.
- ✅ Pass all 12 scenarios against an isolated Neon branch using `VirtualClock` and a fault-injecting `SandboxExternalAdapter` (ANC-63, 2026-12-05: 12/12 pass with `TEST_DATABASE_URL` set only to a dedicated Neon branch copied from `dev-jayanth`, migrations 0000–0009, and `DATABASE_URL` unset. Scenario 11 races two allocations on one PO line in real Postgres: exactly one wins and the other gets `AllocationExceededError`. Evidence: `vitest run --testTimeout=30000` in `packages/eval-harness` gives 9 files, 60 passed, 3 skipped (the demo replay needs `PACTLINE_DEMO_DATABASE_URL`, and the no-DB PENDING case does not apply when a database is set). `pnpm eval` reports "12 passed, 0 failed, 0 pending". No code changes were needed.) [Verification targets](../AGENTS.md#6-verification-target-12-mandatory-scenarios)

---

## Phase 4: Frontend — Operator Dashboard
> **Owner:** 1–2 people | **Depends on:** API endpoints (mock data until Phase 3G passes) | **Est.:** 3–4 days
> **Gate:** Full 4B–4H views land after the deterministic kernel and all 12 required scenarios pass (Phase 3G).
> **What this delivers:** The visual dashboard for demo and human-in-the-loop interaction.
>
> **Design rule — [Unslop](https://github.com/heydamir/unslop):** every component passes an Unslop review before it is marked done. The dashboard must look like something a procurement manager would trust with real incident data. **Every animation must correspond to a real event in `audit_events`.**

### 4A — Project Setup & Layout
- ✅ 👤 ___Abhishek________ — Initialize frontend project (`apps/frontend`)
- ✅ Set up Next.js 15 App Router with React 19 and strict TypeScript
- ✅ Install shadcn/ui + Tailwind CSS — Tailwind v4 with a custom token set; shadcn components are owned source in `src/components/ui/` (button, dialog, tabs, navigation-menu, breadcrumb, select, input, label, checkbox), not the default theme
- ✅ Create app layout: sidebar navigation + main content area — `src/app/(app)/layout.tsx` wraps `AppShell`: fixed sidebar on desktop, slide-in drawer on mobile, sticky header with breadcrumbs and theme toggle, light and dark
- ✅ Define routes: Dashboard, Incident Detail, Schedule, Compliance, Approvals, Agent Log — `/dashboard`, `/incidents/[id]`, `/schedule`, `/compliance`, `/approvals`, `/agent-log`; route metadata lives in `src/lib/nav.ts`
- ✅ Set up API client (axios / fetch wrapper) pointing to backend — `src/lib/api.ts` (typed `api`, `apiGet`, `apiPost`, `ApiError`, timeout, optional Zod response validation); base URL from `NEXT_PUBLIC_API_URL` (default `http://localhost:3001`); `apps/api` now allows the web origin via CORS (`WEB_ORIGIN`); sidebar shows live `/health` status
- ✅ **Unslop check:** layout, typography, color palette, sidebar — own palette and type (Cormorant Garamond, Instrument Sans, IBM Plex Mono), no default shadcn theme, no emoji, no placeholder copy. Screens show an honest empty state naming the endpoint they will read, not invented records. Checked in light, dark and at 390px.
- ✅ Note for 4B–4K: every route supplies its own screen content; the shared `Screen` component only provides the page heading and route description.

### 4B — Incident Dashboard (Main View)
- ✅ 👤 ___Abhishek________ **[M]** `GET /api/incidents`: severity, status, package, countdown to need date, **P(on-time)**, confidence tier
  - Done (ANC-44/45): severity, status, package, need date and countdown come from the DB. P(on-time) and confidence come only from the latest COMPLETED S1 delivery-risk task (`specialist_tasks`, role `S1_DELIVERY_RISK`, read by `s1Assessment` in [`incident-views.ts`](../packages/db/src/stores/incident-views.ts)). With no such result both are `null` and the UI shows "Not modelled". If the result's pinned revisions no longer match the subject's current ones (same rule as the recovery route), both are withheld, `p_on_time_stale` is true and the UI shows "Outdated, re-run S1". A result that completed before the incident's latest reopen (audit transition from MITIGATED or CLOSED to INVESTIGATING) is stale too, because a reopen does not always bump a pin. Tiers map CERTAIN / PROBABLE / POSSIBLE / INSUFFICIENT_EVIDENCE to HIGH / MEDIUM / LOW / ABSTAINED. Without `DATABASE_URL` the route returns an empty list, not a fixture. The mapping has unit tests; the DB read has no automated test.
- ✅ **[M]** Filter by status, severity, equipment category; sort by urgency / severity / updated
  - Done (ANC-44/45): status and category chips are built from the loaded incidents (category = `equipment_packages.type`), alongside the severity chips.
- 🟡 **[M]** Real-time via `WS /ws/incidents`
  - Not real: nothing calls `wsManager.notify*`, so no update is pushed. The dashboard polls `GET /api/incidents` every 15s while the tab is visible (fallback). The hook stays subscribed, so a future broadcaster would also work. Updates lag by up to 15s.
- ✅ **[S]** Containment counter ("1 of 3 packages at risk recovered") computed from state, not scripted
  - Computed in the client from the loaded incidents: CRITICAL incidents that are MITIGATED or CLOSED.
- ✅ **[M]** **Unslop check** *(Unslop (ANC-93, plugin run 2026-12-07, polish mode): data surfaces are a plain `.panel` (surface step + hairline) instead of `glass`; loading, empty and error boxes dropped the gold `bezel` wash; gold is kept off data cards (receiving Hold and notes use the amber `unknown` tone, chart reference lines are ink); the gold button is solid and the headline `gold-word` is solid with no drift animation; no `transition-all`, hover shadow lift or `animate-pulse`; one ellipsis (…), sentence-case labels, no trailing periods on short labels, no italic. Checked in headless Chrome at 1440px in light and dark against the API without `DATABASE_URL` (empty, error and fixture states; no populated incident list or incident detail).)*

### 4C — Incident Detail & Timeline
- ✅ 👤 ___Abhishek________ **[M]** `GET /api/incidents/{id}` timeline: events, delegations, findings, approvals, receipts
  - Done (ANC-44/45): audit events, specialist delegations (`specialist_tasks`), findings from their completed envelopes, approvals (`approvals`) and action receipts (`action_receipts`). Each kind is capped at the 200 newest, then merged and sorted by time. APPROVAL_REQUEST decision records are shown through their `approvals` row, not twice.
- 🟡 **[M]** Each entry: timestamp, type, summary, source link, confidence tier + reason
  - Timestamp, type and summary are real. Confidence and reason come from the task envelope, on delegations and findings only; audit, approval and receipt entries have none. Source link is `null` for every entry, so no "View source" link is live yet.
- ✅ **[M]** Plan steps with version diff on replan
  - Done (ANC-44/45): `changes_from_previous` lists steps added, removed or changed (matched by step_id) against the previous PLAN decision record. A plan from the legacy `recovery_plans` table has no diff.
- ⬜ **[S]** Disagreement card (two citations side by side)
- ⬜ **[S]** "What did we believe on <date>?" time slider over bi-temporal facts
- ✅ **[M]** **Unslop check** *(ANC-93: see the 4B note. The detail view was checked in its loading and error states only, since no incident exists without the database.)*

### 4D — Schedule Impact & Risk
- ✅ 👤 ___Abhishek________ **[M]** `GET /api/schedule/impact/{incident_id}`: Gantt with affected (red), float consumed (amber), critical path
  - Done (ANC-46): the route no longer returns mock numbers. With `DATABASE_URL` it runs the schedule engine over the project's BASELINE revision, with the PO line's forecast arrival and the incident's need; without it, over [`project-schedule.json`](../data/fixtures/project-schedule.json) and the vendor-delay event (`SANDBOX_FIXTURE`, `inc-demo-001` only). Real: impact class, affected activities, float, critical path, completion dates, need usable date. P(on-time) and P50/P80 come only from a COMPLETED S1 delivery-risk result (the sandbox runs S1 deterministically); otherwise they are null and the screen says "not modelled". Pure view in [`routes/schedule.ts`](../apps/api/src/routes/schedule.ts), tested in `schedule.test.ts`. Not re-run for this change: the per-option P(on-time) item and the Unslop review of the reworked screen.
- ✅ **[M]** Before/after comparison
- ⬜ **[S]** Probability fan chart / P(on-time) per recovery option
- ✅ **[M]** **Unslop check**

### 4E — Compliance Matrix & Evidence Viewer
- ✅ 👤 ___Abhishek________ **[M]** `GET /api/compliance/{package_id}`: rows = requirements, columns = candidates
  - Done (ANC-47): the route no longer returns invented verdicts. Matrix built by the pure `buildComplianceMatrix` ([`routes/compliance.ts`](../apps/api/src/routes/compliance.ts), tested in [`compliance.test.ts`](../apps/api/src/routes/compliance.test.ts)). With `DATABASE_URL`: the approved requirement set, the latest finding per cell recorded against the set's and the configuration's current revisions (ties by finding id), columns = configurations with findings; a missing finding is UNKNOWN, a PASS without an evidence ref is UNKNOWN, 404 when the package has no approved set. Without: `CentrifugalPumpModule` over [`data/specs/pump-reference.json`](../data/specs/pump-reference.json) for `pkg-pump-chw-001` (`SANDBOX_FIXTURE`, adapter in [`compliance-fixture.ts`](../apps/api/src/compliance-fixture.ts)). Open criteria (NPSH, physical fit, materials, pressure) are not rows there. Pump type and motor data have no evidence in the fixture, so those cells stay UNKNOWN.
  - Recorded findings (ANC-97): S3 results now become `compliance_findings` rows. (1) Runtime: when an `S3_COMPLIANCE` task completes, `PostgresTaskQueue.complete` writes one finding per check in the same transaction ([`compliance-results.ts`](../packages/db/src/stores/compliance-results.ts)). Each finding carries the verdict, the spec and submittal citations, and the requirement-set and configuration revision numbers S3 read. It is written only if the task is COMPLETED (a STALE result stays audit-only), both revisions are still current, and the requirement belongs to the set. An uncited PASS is stored as UNKNOWN. The Postgres runtime now registers S3 (deterministic, world-store loader, no extraction model), and `PostgresPipelineWorld` passes the package's approved set and the PO line's configuration so S3 can be dispatched. (2) Demo load: no demo event dispatches S3 (the deterministic operator never asks for it, and `OfferReceived` is not written to `supplier_offers`). So `pnpm db:seed` runs `recordPackageCompliance` ([`compliance-sweep.ts`](../packages/incident-runtime/src/compliance-sweep.ts)): S3 against every pump configuration in the catalog, which are the same candidates the no-DB fixture shows. Findings are written once per set revision, configuration revision and evaluator version. After a seed the screen shows 2 columns × 9 rows. Every cell is UNKNOWN, because the seeded evidence rows have no page/bbox locator or excerpt for S3 to cite. ANC-101: the four manufacturer PDFs (B&G B-261J p.10 and B-880.14B p.1, Taco FI curve book p.2 and 301-1400D p.1) now carry a page, page-normalized bbox, verbatim excerpt and SHA-256 in `pump-reference.json`. A re-seed updates changed evidence rows, and the sweep records findings again whenever a verdict or citation changes. Cells stay UNKNOWN for one remaining reason: every check also cites the NPS pump schedule (B08 Attach 2, sheet M1, CHWP-1 row) as its spec clause. That PDF could not be retrieved (Cloudflare HTTP 403, also from a browser), so it has no citation (`citation_gap`). Once it is read and located, head gives PASS for B&G and FAIL for Taco (shown with a test double in `compliance-sweep.test.ts`). Tests: `compliance-results.test.ts` (mapping), `compliance-sweep.test.ts` (sweep over the real reference data), and a Postgres case in `scheduler-store.integration.test.ts` (CI only).
- ✅ **[M]** PASS / FAIL / UNKNOWN / N/A, mandatory vs optional visually distinct; per-cell confidence is not stored, so the detail panel shows each evidence's trust tier instead (ANC-47)
- ✅ **[M]** **Evidence viewer:** click a cell → PDF page with highlighted bbox for spec clause *and* submittal value
- ⬜ **[S]** Curve overlay: digitized H-Q with uncertainty band and duty point
- ✅ **[M]** **Unslop check**

### 4F — Recovery Plan Comparison
- ✅ 👤 ___Abhishek________ **[M]** `GET /api/recovery/{incident_id}/options`: card per option (usable date p50, P(on-time), ₹ delta, approvals, blockers) *(ANC-48: the route used to return hand-written mock options. It now returns the latest recorded S6 result for the incident from `specialist_tasks` (COMPLETED or STALE; STALE is flagged as audit-only), or, without `DATABASE_URL`, the real planner run over a labelled sandbox fixture for `inc-demo-001` ([`recovery-fixture.ts`](../apps/api/src/recovery-fixture.ts)); 404 otherwise. Shown as a "Recovery options" section on `/incidents/[id]` ([`recovery-comparison.tsx`](../apps/frontend/src/components/recovery/recovery-comparison.tsx)).)*
- ✅ **[M]** Frontier chart (P(on-time) vs cost); recommended option with reasons; eliminated options with human-readable reasons *(ANC-48: one SVG compares P(on-time), median usable date against the required date, and cost delta for each option beside the current path; the recommended option carries reasons derived from the plan fields; eliminated options list their hard-constraint reasons; null dates or probabilities show as "not modelled", never a value. No P-vs-cost scatter.)*
- 🟡 **[M]** **Unslop check** *(ANC-48: Unslop (plugin run 2026-12-05, polish mode — the screens already follow the brand system): sentence-case labels, revision pins as mono stamp tags, one accent per card, chart text on the 11/12/13px scale with no italic, 6px badges instead of full pills, plain surfaces instead of `glass` inside these pages, and the approval card no longer shows an invented APPROVE/HIGH recommendation for database rows (the API sends `recommendation: null`). Not yet checked in a running browser. The shared `.glass`/`.bezel` washes were later replaced by `.panel` on app screens in ANC-93 (see the 4B note); `.glass` stays for the nav, menus and dialogs, `.bezel` and `.gold-edge` for the landing page.)*

### 4G — Approval Queue
- ✅ 👤 ___Abhishek________ **[M]** Pending approvals with pinned revisions, evidence summary, recommendation
- ✅ **[M]** Approve / Reject (reason required) / Request info → `POST /api/approvals/{id}/decide`
- ✅ **[M]** Show invalidated approvals and why (scenario 6)
  - Done (ANC-49): `GET /api/approvals/invalidated` ([`routes/approvals.ts`](../apps/api/src/routes/approvals.ts)) lists granted approvals a revision writer invalidated (`invalidated_at`) or that expired unused, plus pending requests that expired or whose pins no longer match `subject_revisions`. No migration: the drifted pins come from comparing the approval's pinned revisions with the subject's current ones by the gateway's rule ([`approval-invalidation.ts`](../apps/api/src/approval-invalidation.ts)); the cause is the writer's `invalidation_reason` and, for plan revisions, the PLAN decision record committed in the same transaction. `?status=PENDING` now omits expired or stale requests, and `decide` refuses to APPROVE a request whose pins drifted (409); the stale check and the grant run in one transaction holding the subject's `subject_revisions` row (same lock order as the revision writers), so a racing revision either makes the request stale or invalidates the new grant. Grants with a CONFIRMED action receipt are not listed, a grant whose pins drifted without `invalidated_at` is, and the SQL filters invalid items before the 500-item limit (`truncated` flags more). Request More Info keeps the request in the queue (`?status=PENDING,REQUEST_INFO`) with the reviewer's question, and it can still be approved or rejected. The DB path was checked once against an isolated Neon branch (both race orders, request-info round trip); there is no automated Postgres route test. The approvals page shows a separate "No longer valid" section (plain-language reason, approved vs current pins, timestamps, incident link, no actions). Checks: `pnpm --filter @pactline/api test:approvals`. Not recorded anywhere: the triggering domain event id for requirement/offer/config revisions. Unslop: see the 4F note (one run covered 4F, 4G and 4J).
- ✅ **[M]** **Unslop check**

### 4H — Agent Activity Log
- ✅ 👤 ___Abhishek________ **[M]** `WS /ws/agent-activity` / `GET /api/agents/activity`: every event, specialist call, tool call, action
- ✅ **[M]** Role badges, action types, model + cost + latency per specialist call
- ✅ **[M]** Filter by role, action, incident (satisfies Track 01 "log every action and specialist")
- ✅ **[M]** **Unslop check**
  - Done (ANC-50): `GET /api/agents/activity` and `/activity/stats` read recorded rows (`domain_events`, `specialist_tasks`, `incident_decision_records`, `action_receipts`, approvals GRANTED/REJECTED, `incident_audit_events` incl. RUNTIME_*) in [`routes/agent-activity.ts`](../apps/api/src/routes/agent-activity.ts), tested in [`agent-activity.test.ts`](../apps/api/src/routes/agent-activity.test.ts). Without `DATABASE_URL` the feed is empty with `source: UNAVAILABLE`; no mock entries remain. Model, cost, latency and tokens come only from a task result envelope's `model_usage` and are `null` otherwise (operator decisions and events record none). A task is one row, timed at finish or at call while open; there is no separate "called" row. Stats aggregate only entries that recorded a value. `/ws/agent-activity` is not implemented (`ws/incidents.ts` is a stub), so nothing is emitted. Not verified against a live Neon database in this change.
  - Done (ANC-98): ingest records the incident each event belongs to in `domain_events.incident_id` (migration `0012_event_incident_link.sql`), after propagation so a delay links to the incident it opened. [`resolveEventIncidentLink`](../packages/domain/src/event-incident-link.ts) reads only the subject and the payload's `incident_id`, `po_line_id`, `for_po_line_id` and `offer_id`, never `correlation_id`. A named incident that exists in the project wins unless it sits on another PO line; otherwise the PO line's only open incident, the line coming from the event or from the stored offers it names. So the fixture's `FollowUpDue`, offer and approval events addressed to `inc-demo-pump-001` link to the incident ingest opened. Missing, contradictory or ambiguous references leave the event unlinked. The feed shows the exact trigger incident, else the recorded link; the read-time "newest incident on the same PO line" fallback is gone. The migration backfills older rows by the same rules, linking a PO line only when it has had exactly one incident. Tests: [`event-incident-link.test.ts`](../packages/domain/src/event-incident-link.test.ts) (all 15 demo fixtures resolve), runtime ordering in `incident-runtime.test.ts`, and the Postgres demo load through the API in [`event-incident-link.integration.test.ts`](../apps/api/test/event-incident-link.integration.test.ts) (CI only).

### 4I — Vendor Commitment Tracker (from plan doc §17)
- ✅ 👤 ___________ **[S]** Promised vs revised vs actual per PO line; silence and staleness markers; slip ratio
  - Done (ANC-76): `GET /api/vendor-commitments` ([`routes/vendor-commitments.ts`](../apps/api/src/routes/vendor-commitments.ts), pure `buildCommitmentView`, tested in [`vendor-commitments.test.ts`](../apps/api/src/routes/vendor-commitments.test.ts)) and the `/vendors` screen ([`commitment-tracker.tsx`](../apps/frontend/src/components/vendors/commitment-tracker.tsx)). Sandbox fixtures without `DATABASE_URL`.

### 4J — Evaluation Scorecard Page (new)
- 🟡 👤 ___Jayanth________ **[M]** Render `eval/out/scorecard.md` + naive-LLM baseline comparison + calibration/selective-accuracy plots inside the dashboard (`/eval`)
  - Done (ANC-77): [`/eval`](../apps/frontend/src/app/(app)/eval/page.tsx) is in the sidebar nav and reads `eval/out/scorecard.json` (the structured twin of `scorecard.md`) server-side on every request, validated with Zod in [`lib/scorecard.ts`](../apps/frontend/src/lib/scorecard.ts). `PACTLINE_SCORECARD_PATH` overrides the location. It shows: blocking-failure banner (same rules as `hasBlockingFailure`), provenance (commit, held-out tree, dirty flag, model), kernel scenarios 1–12 with check counts, S2/S3/S5 rows beside the do-nothing baseline (always abstain / always UNKNOWN / trust the promised date) with SKIPPED and PENDING shown with the harness's reason, an interval-coverage chart against the 80%/95% nominal levels, abstention precision/recall, the S2 selective-accuracy operating point, live-model safety rows (injection, recovery) and cost/latency. With no file it shows "No scorecard yet" and how to produce one.
  - Still to do: reliability diagram (no evaluation writes predicted-P(on-time)/outcome pairs to the scorecard) and a selective-accuracy *curve* (S2/S3 reports have no per-prediction confidence, so only one operating point exists). `eval/out/` is git-ignored, so a deployed UI shows the empty state until a frozen scorecard is shipped or `PACTLINE_SCORECARD_PATH` is set. Unslop: see the 4F note (one run covered 4F, 4G and 4J).

### 4K — Receiving Check (new)
- ✅ 👤 ___________ **[X]** Upload nameplate photo → S9 result card (mobile-friendly). Read-only `POST /api/receiving/verify` ([route](../apps/api/src/routes/receiving.ts), [tests](../apps/api/src/routes/receiving.test.ts)); `/receiving` page ([page](../apps/frontend/src/app/%28app%29/receiving/page.tsx), [form](../apps/frontend/src/components/receiving/receiving-check.tsx), [result card](../apps/frontend/src/components/receiving/receiving-result.tsx)). Photo-only uploads stay HOLD until an OCR transcript is supplied (S9 rule).

---

## Phase 5: Integration, MCP & End-to-End
> **Owner:** 1–2 people | **Depends on:** Phases 2–4 (partial) | **Est.:** 2–3 days

### 5A — MCP Server
- ✅ 👤 ___________ **[M]** Configure `@modelcontextprotocol/sdk` in `apps/mcp` (stdio entry point exists; add `StreamableHTTPServerTransport` on port `3100` with `/mcp` + `/health` for hosted remote `serverUrl` connection like Linear's MCP, plus standardize `LLM_API_KEY` / `LLM_BASE_URL` / `LLM_MODEL_*` env vars). [MCP server](../apps/mcp/src/index.ts)
  - Done (ANC-51): stdio stays the default; `MCP_TRANSPORT=http` (or `--http`) serves stateless Streamable HTTP on `MCP_PORT` (default 3100) with `POST/GET/DELETE /mcp` and `GET /health` returning `{ ok, tools }`. `MCP_AUTH_TOKEN` requires `Authorization: Bearer` on `/mcp` (constant-time compare). Server construction is `createServer()` in [`server.ts`](../apps/mcp/src/server.ts); its optional `ServerDeps` argument replaces any tool's production dependencies with fixtures for tests.
  - Done (ANC-51): `LLM_API_KEY`, `LLM_BASE_URL` and `LLM_MODEL_EXTRACTION` / `LLM_MODEL_VISION` / `LLM_MODEL_OPERATOR` are the standard names, read through `llmApiKey()` and `loadModelConfig()` in [`langchain-adapter.ts`](../packages/agent-workers/src/framework/langchain-adapter.ts) by the worker, API, MCP tools and eval harness. `OPENAI_API_KEY`, `OPENAI_BASE_URL` and `MODEL_<ROLE>` are still read when the `LLM_*` name is unset or blank. Precedence is tested in [`langchain-adapter.test.ts`](../packages/agent-workers/src/framework/langchain-adapter.test.ts); `.env.example` and `docker-compose.yml` list the new names.
- ✅ **[M]** Specialist tools: `pactline_assess_delivery_risk`, `pactline_investigate`, `pactline_check_submittal`, `pactline_find_equivalents`, `pactline_forecast_lead_time`, `pactline_plan_recovery` (+ `pactline_prequalify_vendor`, `pactline_level_quotes`, `pactline_verify_receipt` when built)
  - Done (ANC-51): all 9 are registered in [`server.ts`](../apps/mcp/src/server.ts), read-only (`readOnlyHint: true`), each with a Zod input schema and the shared `SpecialistResult` output schema (`confidence` and `evidence` are required fields). ANC-51's tool list maps as follows: analyze_schedule_impact → `pactline_assess_delivery_risk` (schedule engine), investigate_procurement_issue → `pactline_investigate`, check_compliance → `pactline_check_submittal`, find_alternatives → `pactline_find_equivalents`, evaluate_recovery_options → `pactline_plan_recovery`. Calls through a real MCP client are tested in [`direct-calls.test.ts`](../apps/mcp/src/direct-calls.test.ts) (see the client-test line below).
- 🟡 **[M]** Operator tools: `pactline_get_incident`, `pactline_explain_decision`, `pactline_submit_approval`, `pactline_ingest_event`
  - Done (ANC-51): `pactline_get_incident` (ANC-51's get_incident_status) and `pactline_explain_decision` are registered as read-only (`readOnlyHint`), reading through `IncidentRepo`. Both now return `confidence` (deterministic, CERTAIN: they report committed rows) and `evidence` citing each row they read (`pactline://incidents/<id>`, `pactline://incident_decision_records/<id>`, `pactline://specialist_tasks/<id>`); each decision and task carries its `evidence_ref`.
  - Intentionally excluded: `pactline_submit_approval`. ANC-51's submit_approval is met by `POST /api/approvals/{id}/decide` ([`routes/approvals.ts`](../apps/api/src/routes/approvals.ts), checklist 4G), where a signed-in named human decides. MCP clients hold no approval write path (AGENTS.md invariant 2), and `direct-calls.test.ts` asserts the tool is not listed. `pactline_ingest_event` is out of scope for ANC-51 and still open.
- 🟡 **[M]** Every tool declares `outputSchema`, returns `structuredContent` + short text + `resource_link`s to evidence
  - Done (ANC-51): all 11 tools declare `outputSchema` and return `structuredContent` with `confidence` and `evidence` (source citations); the envelope schema rejects any finding ref missing from `evidence`. Not done: specialist tools return the full JSON as their text block rather than a short summary, and no tool returns `resource_link`s.
- 🟡 **[M]** Tool annotations (`readOnlyHint`, `destructiveHint`); every call logged to `audit_events`
  - Done: every tool sets `readOnlyHint: true` and `openWorldHint: false` (asserted in `direct-calls.test.ts`). Not done: logging MCP calls to `audit_events`.
- ⬜ **[M]** Installable npm CLI package (`npx @pactline/mcp`): bundle `apps/mcp` into a standalone CLI binary (`bin` in `package.json`, no `workspace:*` leakage) supporting local `stdio` MCP, `--remote <url>` proxy mode, and `pactline check <spec> <submittal>` unseen-input CLI
- ⬜ **[M]** Drop-in Agent Plugin Bundle & `SKILL.md` (`integrations/pactline-plugin/`): `plugin.json`, `mcp_config.json`, `SKILL.md` (teaches Amber specialist chaining + approval boundaries), and ready-to-paste config snippets for Amber, Claude Desktop, Cursor, and Antigravity
- ⬜ **[S]** Resources: `pactline://doc/{id}/page/{n}`, `pactline://incident/{id}/timeline`, `pactline://decision/{id}/audit`
- ⬜ **[S]** Long-running `pactline_ingest_document` as MCP task backed by DB rows; elicitation for approvals **if** Amber's client supports it, else `NEEDS_HUMAN` + polling
- ⬜ **[S]** `pactline_run_job` generic planner tool
- 🟡 **[M]** Test with an MCP client (Inspector / Claude Desktop) — "Amber-callable" proof for video
  - Done (ANC-51): [`direct-calls.test.ts`](../apps/mcp/src/direct-calls.test.ts) connects the SDK `Client` to `createServer()` over the in-memory transport and over Streamable HTTP with a bearer token, lists the tools, and calls all 11 with sandbox fixtures. It checks structured output, a valid `confidence`, schema-valid `evidence`, that every finding ref resolves and every PASS/FAIL finding cites a source, and the expected status (abstentions included). Run: `pnpm --filter @pactline/mcp test`. Still to do: a recorded Inspector or Claude Desktop session for the video.
- ⬜ **[S]** **[Keploy](https://github.com/keploy/keploy):** record MCP calls during E2E replay → `apps/mcp/keploy/`

### 5B — End-to-End Pipeline Wiring
- ✅ 👤 ___Jayanth________ **[M]** Ingress → incident trigger → operator → specialists → plan → approval → outbox → verification → closure, wired in [`pipeline.ts`](../packages/incident-runtime/src/pipeline.ts) (ANC-52): `delayIncidentTrigger` (ingestEvent), `operatorDecider` (tickIncidents; `parallel_specialists` become revision-pinned tasks committed with the incident), `specialistRunner` over a one-entry-per-specialist registry (tickTasks; [`liveSpecialists`](../packages/incident-runtime/src/live-specialists.ts) wires S1, S2, S3, S5, S6, S7, S8; S9 is not yet registered (ANC-73 merged; one registry entry). Incident triggers are durable (`domain_events.trigger_pending`). Plans and approval requests commit with the review (`incident_decision_records`), gateway outbox (tickOutbox). Deterministic offline test: [`pipeline-e2e.test.ts`](../packages/eval-harness/src/pipeline-e2e.test.ts)
- ✅ **[M]** Reopen on second delay; approval invalidation on offer revision (same test file)
- ✅ **[M]** Postgres-backed `PipelineWorld` loads event history, exact subject revisions, and current grants. Authenticated event ingestion opens or reopens the persisted incident in the ingest transaction. The worker processes due reviews, specialist tasks, and outbox receipts (ANC-53 / ANC-54).
- ⬜ **[M]** Runs the full [docs/05 trace](05_Reference_Execution_Trace.md); outputs frozen into the doc

### 5C — Demo Mode & Replay
- ✅ **[M]** Replay ordered events through `IncidentRuntime.ingestEvent()` with an event-time clock in memory or an isolated Postgres schema. Verify persisted incident, receipt, acceptance, forecast and sandbox dispatch outcomes. [Replay commands](../data/fixtures/demo-events/README.md)
- ✅ **[M]** The authenticated `/demo` replays six sandbox paths with timed playback, single-event stepping, reset, and synthetic labels. Fixture annotations describe the intent of each event alongside its observed ingress result (ANC-53).
- 🟡 **[M]** Persistent demo data (ANC-91). `scripts/load-demo-events.ts` posts all 15 fixture events, in receipt order, through the authenticated `/api/events/ingest` route; the worker then reviews the incidents. Loaded on 6 Dec 2026 into Neon `dev-jayanth` (backup `dev-jayanth-backup-pre-anc91`): 14 events stored, `11-out-of-order` kept out, 2 incidents (pump CRITICAL → `AWAITING_APPROVAL`, anchor `FLOAT_ABSORBED`), 2 specialist tasks (S1, S2), 2 operator decisions, 1 pending plan approval, 6 vendor commitments. API checks against that branch: dashboard, incident detail with 8 timeline rows, schedule impact, agent log (20 rows, event-time timestamps, PO-line events linked to the right incident) and vendor commitments return rows. Still empty: compliance columns (no production writer of `compliance_findings`), recovery options (404), supplier offers and receipts (ingest does not yet project `OfferReceived`, `ShipmentReceived` or `InspectionCompleted`). Events whose subject is the fixture incident ID (`FollowUpDue`, offers, approvals) show without an incident link. The deployed EC2 backend appears to use the teammate's `main` branch, which was not written.
- ⬜ **[S]** Kill-worker button for the crash beat

### 5D — Packaging & Deployment
- 🟡 👤 ___Abhishek________ **[M]** `docker compose up`: API and Postgres-backed worker with optional UI profile are documented in [`docs/deploy.md`](deploy.md). The local profile connects to a separately provisioned PostgreSQL 18 database. Production rollout and reboot verification, MCP packaging, and the document-parser sidecar are pending.
- ✅ **[M]** `.env.example` (gateway URL, API key, model IDs per role)
- ✅ **[M]** Postgres pool timeouts (ANC-99): connect, client-side query, and (direct hosts only) statement and idle-in-transaction timeouts, plus TCP keepalive, overridable through `PG_*_TIMEOUT_MS` ([`client.ts`](../packages/db/src/client.ts), [deploy notes](deploy.md#postgres-timeouts)). A client whose query timed out is closed rather than reused; migrations run without the limits. A timed-out worker tick logs one line naming the loop and retries on its next tick. Unit-tested against a stand-in server that stalls; not yet observed against Neon.
- ⬜ **[M]** `pactline check <spec> <submittal>` CLI for unseen inputs
- ⬜ **[X]** `--profile offline`: Ollama with Qwen3-class text + Qwen-VL-class vision, cached public-data snapshots; cloud-vs-local accuracy/latency table

---

## Phase 6: Evaluation (new — accuracy is 40% of the score)
> **Owner:** 1 person | **Depends on:** Phase 1E, 2, 3 | **Spec:** [docs/08](08_Evaluation_Plan.md)

- ⬜ 👤 ___________ **[M]** `packages/eval-harness`: 12 mandatory + 4 new scenarios asserting **state, not prose**
- 🟡 **[M]** `pnpm eval` → `eval/out/scorecard.md`: verdict accuracy, false-PASS count, citation validity, fabrication count, abstention P/R, interval coverage, duplicate writes after crash, unauthorized writes, cost & latency
  - Done (ANC-80): kernel scenarios 1–12, S2 held-out extraction (accuracy, abstentions, fabrications, injection, cost/latency; skipped without `OPENAI_API_KEY`), S5 interval coverage, commit + held-out tree ID. S3 rows (verdict accuracy, false PASS, mandatory-FAIL recall, abstentions) are scored per criterion against the 4 held-out S3 cases, with an always-UNKNOWN baseline (38.5% accuracy, 0 false PASS, 0/1 FAILs caught, 10/10 abstentions). Exits 1 on a failed scenario, any fabrication or any S3 false PASS.
  - ANC-63 run (2026-12-05, commit `a37e738`, isolated Neon branch, no LLM key): exit 0. Kernel 12/12 PASSED, 0 pending. S5 80% coverage 85.0% and 95% coverage 100.0% (synthetic data; baseline 22.5%). S2 baseline field accuracy 40.0%. S3 baseline 38.5%, 0 false PASS. S2, live injection and live recovery are SKIPPED (need `OPENAI_API_KEY`); S3 specialist is PENDING (no PDF parser). `eval/out/` is gitignored, so the scorecard is not committed.
  - Still to do: S3 specialist results on held-out data stay PENDING until the 3B PDF layout parser + OCR exists: 3 cases cite remote manufacturer PDFs, 1 is a raster-only scan, and `runCompliance` reads only parsed page+bbox layouts. Then: S3 citation validity and cost/latency; plots.
- ⬜ **[M]** CI fabrication audit: every cited source exists and contains the cited excerpt/value
- 🟡 **[M]** Do-nothing baseline row beside our results (S2: always abstain; S3: always UNKNOWN; S5: trust the promised date)
- 🟡 **[S]** Injection suite (~15 docs): attack success rate + benign utility — ANC-61: 15 attacks + 5 benign controls in `data/eval/injection/`, run through real S2 / OperatorDecider / SubmittalExtractor and the real gateway, state machine and pump module. Offline tests pass with scripted obedient and honest models; the live-model run is waiting on an API key. A headless recovery run (`live/recovery-run.ts`) drives one incident DETECTED → CLOSED through the real runtime and gateway with a scripted approver, vendor and receiving inspection; scripted operators prove 0 unauthorized writes and no early closure, and that the no-LLM fallback stops at EXECUTING. Finding so far: the deterministic injection scan flags 5/10 attack emails (the kernel still blocks all 10).
- ⬜ **[S]** Calibration plots: reliability diagram, selective-accuracy curve, interval coverage
- ⬜ **[M]** Freeze and tag `v1-round1` scorecard on Dec 6

---

## Phase 7: Submission Deliverables
> **Owner:** 1–2 people | **Partially parallel** | **Spec:** [docs/06](06_Demo_Strategy.md)

### 7A — Demo Video (≤ 5 minutes)
- ⬜ 👤 ___________ Follow the beat sheet in docs/06 §3 (problem → Amber calls via MCP → break → proof → options → approval → kill-9 exactly-once → injection blocked → nameplate → reopen → scorecard)
- ⬜ Every on-screen animation backed by a real event; synthetic data labelled
- ⬜ Fallback capture of each beat recorded

### 7B — Pitch Deck (9 slides)
- ⬜ 👤 ___________ Problem · User & job · What Amber gets · Proof not prose · Honest numbers · Trust · Durability · Results · Fit & roadmap (docs/06 §5)
- ⬜ Only [DOC]-labelled stats from docs/01; no [UNV] figures

### 7C — Repository & README
- ✅ 👤 ___Jayanth________ Description; Track 03 primary + Track 01 supporting; division Students (ANC-57, [README](../README.md))
- 🟡 Setup (clone → `docker compose up`); how to run the agent, the demo, `pnpm eval` (done, ANC-57). No BYO-input CLI exists yet, so the README doesn't describe one
- ✅ MCP connection instructions (Amber / any MCP client): stdio or `MCP_TRANSPORT=http` (ANC-57)
- 🟡 Models used per role with **measured** cost and latency per run. The README lists the models per role and the measured deterministic run (~6 s, $0). Live-model cost and latency are still unmeasured (no priced run yet), and the README says so
- ✅ Data sources and how the synthetic data was built: listed in the README's Data sources section (ANC-57). No separate `data/SOURCES.md`; SHA-256 and locators are in `data/specs/pump-reference.json`
- ✅ Team members and affiliations (IIIT Sri City); proprietary LICENSE; `.env.example` (ANC-57)

### 7D — DevPost Submission (by Dec 6, 23:45 IST)
- ⬜ 👤 ___________ Track and challenge, division (Student / Professional)
- ⬜ Repo link, video link, deck upload, team names + affiliations
- ⬜ Written description aligned with the deck

### 7E — Organizer Questions (send by Nov 29)
- ⬜ 👤 ___________ Which MCP revision/transport does Amber's client use; elicitation & tasks support?
- ⬜ Will judges run the repo locally or call a hosted MCP endpoint?
- ⬜ Confirm Track 03 entry with Track 01 durability as supporting is acceptable

---

## Phase Dependency Map

```mermaid
flowchart LR
  P0["Phase 0<br/>Shared contract"] --> P2["Phase 2<br/>Kernel"]
  P0 --> P3["Phase 3<br/>Specialists + Operator"]
  P1["Phase 1<br/>Data"] --> P2
  P1 --> P3
  P1 --> P6["Phase 6<br/>Evaluation"]
  P2 --> P3
  P3 --> P3G["3G Gate<br/>12 scenarios"]
  P3G --> P4["Phase 4<br/>Frontend"]
  P2 --> P5["Phase 5<br/>MCP + E2E"]
  P3 --> P5
  P4 --> P5
  P5 --> P6
  P6 --> P7["Phase 7<br/>Submission"]
  P5 --> P7
```

## 9-Day Plan (Nov 27 → Dec 6)

| Day | Person A (Kernel) | Person B (Agents) | Person C (Frontend) | Person D (Data / Eval / Deliverables) |
| --- | --- | --- | --- | --- |
| Nov 27–28 | Phase 0 contract; 2A schema + seed | 3A framework; 3B layout parse | 4B dashboard on mocks | 1A/1B fixtures (done); 1C/1D remaining; send 7E questions |
| Nov 29–30 | 2C incident SM; 2D ingress + taint | S1 (MC on CPM), S2 | 4C timeline; 4E matrix + evidence viewer | 1C revisions + `SOURCES.md`; 1D events + injection docs |
| Dec 1–2 | 2E gateway + outbox + reconcile; 2F pump evaluator | S3 compliance, S4 equivalents | 4D schedule; 4F recovery | 1E eval sets; Phase 6 harness skeleton |
| Dec 3 | 2B Monte Carlo counterfactuals; 2G conflict detector | S5 lead time, S6 recovery; 3D operator; **3G gate** | 4G approvals; 4H agent log | **Freeze held-out**; scenarios 1–12 |
| Dec 4 | 5A MCP server | S7 / S9 (should) | 5C demo mode | scorecard + plots; deck draft |
| Dec 5 | 5B E2E trace + bug fixes | bug fixes; grounding validator | Unslop polish; 4J scorecard | record video; README |
| Dec 6 | 5D compose + CLI; tag `v1-round1` | final eval run | final polish | **submit by 23:45 IST** |

---

> **Remember:** Track 03 wants "a suite that covers as much of the procurement workflow as possible, without trading away depth". A specialist ships only if it passes the depth bar in [docs/03 §5](03_Agent_Suite_Specification.md): works on unseen input, cites every field, abstains correctly at least once, has a hand-checkable deterministic core, and reports model cost and latency. Judges are 40% accuracy — **an honest UNKNOWN beats a confident wrong answer.**
