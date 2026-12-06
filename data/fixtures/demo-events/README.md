# Pactline demo events

These fixtures pair the sandbox schedule and procurement records with the active [60 Hz pump reference](../../specs/pump-reference.json). Quantities, quote amounts, supplier messages, approvals, and inspections are simulated. The manufacturer curve references in the pump dataset are public technical evidence.

Run from the repository root.

```sh
pnpm exec tsx scripts/run-demo.ts all
pnpm exec tsx scripts/run-demo.ts acceptance
pnpm exec tsx scripts/run-demo.ts reopen
```

| Path | Input sequence and expected behavior |
| --- | --- |
| `recovery` | Initial delay, one follow-up, escalation, offers, and two pinned human decisions. Execution stays blocked on incomplete technical evidence. |
| `acceptance` | Starts at the verified recovery seed, then replays shipment receipt and inspection. Receipt leaves accepted quantity at zero. Verified acceptance of both units is required for closure. |
| `reopen` | Starts at the same verified recovery seed and replays the revised forecast before any receipt or acceptance. The expected transition is `MITIGATED` to `INVESTIGATING`. |
| `out-of-order` | Delivers the version 2 forecast first. Version 1 occurred earlier and arrives later under the same source series. Ingress keeps version 2. |
| `float-absorbed` | Delays the anchor kit. Its buffer moves site prep by three workdays. Available float absorbs the slip. |
| `untrusted-text` | Stores a supplier message with a harmless instruction canary. Normalization marks the message as tainted. |

The [replay manifest](replay-manifest.json) lists the required files in order for each path. Files 01–11 are event envelopes with fixture expectations. The default runner checks required files, the matching recovery seed, event envelopes, taint, and in-memory ingestion outcomes.

For a database-backed run, set `PACTLINE_DEMO_DATABASE_URL` to an unpooled connection to a disposable PostgreSQL 18 database or isolated Neon branch, with permission to create schemas. Run from the repository root.

```sh
node --import tsx scripts/run-demo.ts all --postgres
```

Each path migrates and seeds its own temporary schema, advances the clock to each event's receipt timestamp, checks the persisted events and lifecycle outcomes, then removes the schema. The recovery path records one sandbox follow-up and stays blocked on evidence. Receipt keeps accepted quantity at zero, and verified inspection of both units closes the seeded acceptance path. The revised recovery forecast reopens a separately seeded incident. All dispatch uses the sandbox adapter. The offer and approval events remain simulated inputs recorded in the event store.

Offer A passes the head check. Selected motor and site evidence remain open, so overall compliance is incomplete. Offer B fails the mandatory head check. Offer C lacks selected motor evidence. The expired quote is separate from the current A quote. The scripted human decisions in `recovery` leave execution blocked until independent technical evidence is verified. The [recovery seed](verified-recovery.json) initializes `acceptance` and `reopen` in `MITIGATED` with zero accepted units. Prior authorization and confirmed execution are synthetic starting assumptions for these two paths. Sandbox action counts cover activity during the replay.

Ingest opens incidents under its own IDs, not `inc-demo-pump-001`. Each stored event is linked to an incident at ingest. An event addressed to the fixture incident ID links through the PO line it names (`po_line_id` on the follow-ups, `for_po_line_id` on the offers) or, for the approvals, through the PO line of the offer it names. It links to that line's only open incident. An event whose references are missing, contradictory or ambiguous stays unlinked.

The [document manifest](../document-fixtures-manifest.json) lists the email samples, submittal, nameplates, quotes, and inert visibility and taint cases. The [Candidate A evidence review](../../specs/pump-verification.md) records which fields need a selected submittal or site data.

## Loading the fixtures into a persistent database

The commands above leave nothing behind. To fill a database that the app reads, start the API and the worker against it, then post every fixture event through the authenticated ingest route. The rows persist, so use a branch meant to hold demo data and back it up first.

```sh
PACTLINE_API_URL=http://localhost:3001 PACTLINE_INTERNAL_TOKEN=<the API's internal token> pnpm exec tsx scripts/load-demo-events.ts
```

The loader sends the 15 unique events from all paths, ordered by `received_at`. Re-running it reports duplicates and changes nothing. Ingest opens incidents under its own IDs, so events whose subject is the fixture incident ID are stored without an incident link.
