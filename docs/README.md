# Pactline — Documentation Index

Read in order. Each doc states its role, status and date at the top. Labels used throughout: **Agreed / Proposed / Deferred / Rejected**, and **[DOC] / [INF] / [UNV]** for evidence quality.

| # | Doc | What it answers |
| --- | --- | --- |
| 01 | [Research Synthesis](01_Research_Synthesis.md) | What wins Edition 2: judging weights, Kaya/Amber gaps, Edition 1 lessons, Downstream lessons, specialist depth, techniques, competitors |
| 02 | [Product Thesis](02_Product_Thesis.md) | The contract sentence, users, standing responsibility, design laws, what we do NOT do |
| 03 | [Agent Suite Specification](03_Agent_Suite_Specification.md) | All 9 specialists + operator: I/O, deterministic vs model parts, confidence, handoff, shared envelope, MCP tools |
| 04 | [System Workflows & Diagrams](04_System_Workflows.md) | Mermaid: architecture, control loop, incident state machine, hero sequence, delegation, gateway, crash recovery, injection path, forecasting, compliance pipeline, ER model, event catalogue |
| 05 | [Reference Execution Trace](05_Reference_Execution_Trace.md) | The hero scenario hop by hop with literal payloads — the acceptance test |
| 06 | [Demo Strategy](06_Demo_Strategy.md) | Scenario scoring matrix, 5-minute video script, 9-slide deck, Round 2 plan |
| 07 | [Canonical Demo Dataset](07_Canonical_Demo_Dataset.md) | The one frozen project every fixture derives from; ID stability; provenance |
| 08 | [Evaluation Plan](08_Evaluation_Plan.md) | 16 scenarios, published metrics, held-out set, commands |
| — | [Backend Deployment](deploy.md) | EC2 + Docker + Neon + Vercel: image, compose, env, update, logs, security gate (ANC-81), measured memory |
| — | [Build Checklist](checklist.md) | Who builds what, in which order, by Dec 6 |
| — | [Plan Doc (living record)](KAYA_HACKATHON_plan_doc.md) | Full decision history, Phases 1–5, and §20 research-driven expansion |
| — | [Hackathon Guidelines](hackathon_theme_guidline.md) | Official challenge text |

Authority order when docs conflict: **AGENTS.md invariants → 03 → 04 → 05 → others**. Superseded content stays in the plan doc, marked as such.
