# Market-report lead-time registry

`lead-time-priors.json` holds dated, cited lead-time ranges from public market reports. It feeds the market-report mixture prior of the S5 Lead-Time Forecast specialist (Linear ANC-69). Each entry conforms to `MarketReportPriorSchema` in `packages/agent-workers/src/lead-time/types.ts`. `packages/agent-workers/src/lead-time/market-reports.test.ts` enforces the rules below.

## Rules

- **No invented numbers.** A `range_weeks` value is recorded only when its figure appears verbatim in the `excerpt`, and the excerpt was read on the live source page during retrieval. Figures quoted second-hand in `docs/KAYA_HACKATHON_plan_doc.md` or `docs/01_Research_Synthesis.md` were never copied in. Each was re-read at its source.
- **`content_hash` covers the excerpt only.** It is `"sha256:" + sha256(UTF-8 bytes of excerpt)`. It does not hash the whole page, because pages change: ads, navigation and later edits would break a page hash. If a page is edited, the hash still proves which text this registry relied on. Re-retrieve the page to confirm the text is still there.
- **`verified: true`** means the excerpt was found as an exact substring of the page text fetched at `retrieved_at`. The page text is the HTML with tags removed, entities decoded and runs of whitespace collapsed to one space. Unverified entries must have `excerpt: ""`, `content_hash: null` and `range_weeks: null`. The forecaster must never use them.
- **`pump_specific: true`** only when the excerpt itself is about pumps. One entry qualifies, and it is not about our niche (see the IndexBox caveat below). **No public source checked gives a lead time for commercial HVAC chilled-water centrifugal (end-suction) pumps.** Every other entry is a proxy for broader equipment categories.

## How entries were retrieved

On 2026-11-30 (UTC), each page was fetched with `curl` using a browser User-Agent. HTTP 200 was returned for all of them, and none was paywalled or behind a form. The text was then searched for "week" and "pump". `locator.section` is the nearest page heading above the excerpt, with `>` separating nested headings. No `locator.page` is recorded, because all sources are HTML pages, not PDFs. `published` is the date as stated on the page, or as given in the page's `datePublished` metadata for DPR.

## Entries

| ref_id | Source | Category | Range (weeks) | Notes |
|---|---|---|---|---|
| `skanska-fall2026-hvac-equipment` | Skanska, *Fall 2026 Construction Supply Chain Outlook*, "HVAC Equipment" | hvac_equipment | 30–52 | All HVAC equipment, "depending on the type and manufacturer". Not pump-specific. |
| `dpr-q4-2026-generators` | DPR, *Q4 2026 Market Conditions Report* (2026-11-03) | generators | 56–56 | Point estimate ("roughly 56 weeks"), stored as lo = hi. |
| `dpr-q4-2026-switchgear` | same | switchgear | 37–37 | Point estimate ("37 weeks for switchgear and switchboards"), stored as lo = hi. |
| `dpr-q4-2026-mv-equipment` | same | medium_voltage_equipment | 66–132 | "some medium-voltage equipment". |
| `sourceblue-q2-2026-chillers-water-cooled` | SourceBlue, *Q2 2026 Cost Index Report* (06 August 2026), "Estimated Equipment Lead Times" table | chillers_water_cooled | 12–60 | Range is the **Current** column. The excerpt is the verbatim table-row text, not a sentence. |
| `sourceblue-q2-2026-ahu` | same | air_handling_units | 8–78 | **Current** column (Previous was 7–78). |
| `linesight-2026-americas-mechanical` | Linesight, *Industry trends and supply chain dynamics 2026 Americas – Supply chain*, "Mechanical equipment" | mechanical_equipment | 26–46 | US and Canada, as of Q1 2026. |
| `linesight-2026-global-mechanical-systems` | same, "Global overview" | mechanical_systems_chillers_crah_cooling_towers | 20–43 | The excerpt is a verbatim prefix of a 311-character sentence, cut after "into 2026" to fit the 300-character limit. |
| `indexbox-2026-refrigerant-pumps-custom` | IndexBox, *Refrigerant Pumps Market Demand to Accelerate by 2035…* (Jul 19, 2026; report update Nov 1, 2026), "Potential Growth Constraints" | refrigerant_pumps_custom_engineered | 12–20 | **The only pump-specific entry. Treat it with caution.** It covers *custom-engineered refrigerant pumps* in a market-research summary, not chilled-water end-suction HVAC pumps. It is a bullet point, with no stated methodology. |

The three DPR entries share one excerpt and one hash, because one sentence gives all three figures. The DPR figures are described on the page as DPR internal estimates.

## Sources checked but not recorded

- **SourceBlue: no pump row.** The word "pump" does not appear anywhere on the SourceBlue page. Its table covers cooling towers, chillers, AHUs, generators, switchgear, UPS and lighting.
- **Linbeck, *Q1 2026 Subcontractor/Supply Chain Pulse*** (PDF): its Mechanical section says HVAC lead times are "returning to normal" but gives no figure in weeks, and it does not mention pumps.
- **Weitz, *Spire Solutions' Lead Times & Escalations Report***: no pump mention on the HTML page.
- **Paid market reports on HVAC pumps** (Grand View Research, MarketResearch.com, GII and others) were not opened. Their listing pages are sales pages, not dated lead-time data.

## Unverified entries

None. All four sources cited in the plan doc loaded, and each recorded figure was found verbatim on its page.

## Refreshing

Re-fetch each `uri` and confirm that `excerpt` is still a substring of the page text. If it is, update `retrieved_at`. If it is not, set `verified: false`, `excerpt: ""`, `content_hash: null` and `range_weeks: null`, and add a note here explaining why. Then run:

```
cd packages/agent-workers && npx vitest run src/lead-time/market-reports.test.ts
```
