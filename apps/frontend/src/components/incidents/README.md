# Incident Dashboard Components

> **Built for**: Checklist 4B (Incident Dashboard) & 4C (Incident Detail & Timeline)  
> **Design System**: Apple Design principles + Pactline aesthetics (plain raised panels with a hairline, forest palette; gold only on what a named person signed or verified)

## Component Architecture

```
/dashboard
└── <IncidentList>
    ├── Containment Counter (computed from state)
    ├── <IncidentFiltersBar>
    │   ├── Filter toggles (status, severity)
    │   ├── Sort dropdown (urgency/severity/updated/created)
    │   └── Active filter count + clear button
    └── Grid of <IncidentCard>
        ├── Severity badge (CRITICAL/WARNING/FLOAT_ABSORBED/NONE)
        ├── Status badge (10 states)
        ├── Package name + ID
        ├── Days until need (with urgency coloring)
        ├── P(on-time) with confidence tier
        └── Owner + last updated timestamp

/incidents/[id]
└── <IncidentDetailView>
    ├── Back button (→ /dashboard)
    ├── Package name heading
    ├── 4 Metric cards (need date, P(on-time), status, owner)
    ├── Current Plan (version, steps, assignments)
    └── <IncidentTimeline>
        └── List of <TimelineEntry>
            ├── Type icon (event/delegation/finding/approval/receipt/plan_step)
            ├── Timestamp (date + time)
            ├── Summary text
            ├── Confidence tier badge (HIGH/MEDIUM/LOW/ABSTAINED)
            ├── Confidence reason (optional)
            └── Source link (optional, opens new tab)
```

## Data Flow

```
API Layer
  ↓
  GET /api/incidents → { incidents: IncidentSummary[] }
  GET /api/incidents/{id} → IncidentDetail
  ↓
React Components
  ↓
  IncidentList (10s polling)
    ├── Filter/sort in useMemo (client-side)
    └── IncidentCard (renders each)
  ↓
  IncidentDetailView (10s polling)
    └── IncidentTimeline (renders feed)
```

## Type System

```typescript
// src/types/incident.ts

IncidentSummary {
  id, package_id, package_name, status, severity,
  owner, need_date, days_until_need, p_on_time,
  confidence, created_at, updated_at
}

IncidentDetail extends IncidentSummary {
  timeline: IncidentTimelineEntry[]
  current_plan?: { plan_id, version, steps[] }
}

IncidentTimelineEntry {
  id, timestamp, type, summary,
  source_link?, confidence?, confidence_reason?
}
```

## Usage

```tsx
// In a page (e.g., app/(app)/dashboard/page.tsx)
import { IncidentList } from "@/components/incidents";

export default function DashboardPage() {
  return (
    <Screen route={APP_ROUTES[0]!}>
      <IncidentList />
    </Screen>
  );
}
```

```tsx
// In a dynamic route (e.g., app/(app)/incidents/[id]/page.tsx)
import { IncidentDetailView } from "@/components/incidents";

export default async function IncidentDetailPage({ params }: PageProps) {
  const { id } = await params;
  return <IncidentDetailView incidentId={id} />;
}
```

## Design Tokens

| Element | Class | Token |
|---------|-------|-------|
| Critical badge | `bg-fail/5 text-fail ring-fail/20` | `--fail` |
| Warning badge | `bg-unknown/5 text-unknown ring-unknown/20` | `--unknown` |
| Pass badge | `bg-pass/10 text-pass` | `--pass` |
| Brand hover | `hover:text-brand` | `--brand` |
| Card | `panel rounded-[var(--radius-lg)]` | `--surface`, `--line` |
| Display heading | `font-display text-[2.4rem] tracking-[-0.02em]` | Cormorant Garamond |
| Body text | `t-body` | Instrument Sans, 1rem, 1.65 leading |
| Mono ID | `t-mono` | IBM Plex Mono, tabular-nums |

## Animations

| Interaction | Duration | Easing | Property |
|-------------|----------|--------|----------|
| Card hover | 200ms | default | border colour, arrow colour |
| Button press | 200ms | `ease-out-strong` | `scale(0.97)` |
| Filter expand | 200ms | default | `fade-in`, `slide-in-from-top-2` |
| Timeline entry | - | - | Stagger on scroll (future GSAP integration) |

All respect `prefers-reduced-motion: reduce`.

## Accessibility

- **Keyboard**: All cards/buttons focusable, `Tab`/`Enter` navigation
- **ARIA**: `role="feed"` on timeline, `role="region"` on filters
- **Screen readers**: Confidence badges have `title` attribute, timestamps formatted
- **Focus ring**: 2px solid `--ring`, 3px offset

## Responsive Breakpoints

| Width | Columns (incidents) | Columns (metrics) | Filters |
|-------|---------------------|-------------------|---------|
| < 640px | 1 | 1 | Full-width panel |
| 640–1024px | 2 | 2 | Inline, narrower |
| > 1024px | 3 | 4 | Full inline bar |

Tailwind: `sm:` (640px), `lg:` (1024px)

## Polling Strategy

```typescript
// In IncidentList and IncidentDetailView
useEffect(() => {
  const fetchData = async () => { /* ... */ };
  fetchData(); // Initial load
  const interval = setInterval(fetchData, 10000); // Poll every 10s
  return () => clearInterval(interval); // Cleanup
}, [incidentId]);
```

**Future**: Replace with WebSocket (`WS /ws/incidents`) in Phase 5B.

## Error Handling

| State | UI |
|-------|-----|
| Loading (first) | Panel with muted text "Loading incidents…" (no pulse) |
| Error | Panel with fail text, error message, endpoint shown |
| Empty | Panel with honest message: "No incidents to show" |
| No filters match | Panel with "No incidents match the current filters" |

No spinner overlays (non-blocking).

## Performance

- **useMemo**: Filter/sort logic, date formatting, containment stats
- **Hardware acceleration**: `transform` and `opacity` transitions only
- **No layout thrash**: No width/height animations
- **Code splitting**: Next.js handles route-based splitting automatically

## Testing Checklist

- [ ] Light theme readable (all severities, all statuses)
- [ ] Dark theme readable (panels step up from the page, hairlines visible)
- [ ] Mobile 390px (1-column, no overflow)
- [ ] Tablet 768px (2-column, filters expand)
- [ ] Desktop 1280px (3-column, full filters bar)
- [ ] Keyboard nav (Tab through cards, Enter to open)
- [ ] Empty state (no incidents) shows honest message
- [ ] Error state (API down) shows endpoint + error
- [ ] Filters work (status + severity combinations)
- [ ] Sort works (urgency asc/desc, severity, updated, created)
- [ ] Polling updates (change data in DB → see update in 10s)
- [ ] Timeline entries render correctly (all 6 types)
- [ ] Confidence badges show (HIGH green, MEDIUM yellow, LOW red)
- [ ] Source links open in new tab
- [ ] Back button returns to dashboard

## Known Limitations (Pre-Backend)

- API endpoints not yet implemented → shows "Failed to load" or empty state
- `WS /ws/incidents` is subscribed but nothing on the API calls `wsManager.notify*`, so no pushes arrive. The dashboard polls `GET /api/incidents` every 15s while visible; the detail page polls every 10s.
- Filters don't persist to URL (not in Phase 4 scope)
- No optimistic updates (incident state changes wait for server roundtrip)

Wire in Phase 3G (after 12 scenarios pass).
