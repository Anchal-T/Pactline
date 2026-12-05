// POST /api/receiving/verify — S9 Receiving Verification for delivered pumps (ANC-78).
// READ-ONLY: returns S9's recommendation (the specialist envelope) and records nothing. No receipts, inspections or
// acceptances are written; a person records the disposition elsewhere.
// Photos arrive as base64 data URLs inside the JSON body and are passed to the vision reader as untrusted data.
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getDb, EngineeringRepo, ProcurementRepo } from "@pactline/db";
import {
  ReceivingInputSchema,
  chatNameplateReader,
  createWorldStoreReceivingLoader,
  postgresConfigApprovalReader,
  verifyReceipt,
  type NameplateReader,
  type ReceivingDeps,
} from "@pactline/agent-workers";
import type { ApiRole } from "../auth.js";

export const receivingRoute = new Hono();

/** Roles that receive goods. VIEWER is read-only elsewhere and may not run a receipt check. */
const RECEIVING_ROLES: readonly ApiRole[] = ["PROCUREMENT_MANAGER", "ENGINEER_OF_RECORD", "PROJECT_MANAGER"];

/** Each photo is at most ~6 MB of image bytes; base64 inflates that by 4/3, and the schema caps the data URL at 8,000,000 characters. */
const MAX_PHOTO_DATA_URL_CHARS = 8_000_000;

/**
 * Whole-request cap, counted on the bytes actually read (chunked bodies included), so it holds without a Content-Length.
 * About three full-size photos. Sized for the API container's 160 MB memory limit, since the JSON body is buffered.
 * The frontend (receiving-check.tsx) reads this value and blocks submit when the photos exceed it.
 */
export const RECEIVING_BODY_LIMIT_BYTES = 24 * 1024 * 1024;

/** Works on untyped input: it runs before validation, so any shape that is not a photo list is left for the schema. */
function hasOversizedPhoto(body: unknown): boolean {
  const units = (body as { units?: unknown } | null)?.units;
  if (!Array.isArray(units)) return false;
  return units.some((unit: unknown) => {
    const photos = (unit as { photos?: unknown } | null)?.photos;
    return Array.isArray(photos) && photos.some((photo: unknown) => {
      const url = (photo as { image_url?: unknown } | null)?.image_url;
      return typeof url === "string" && url.length > MAX_PHOTO_DATA_URL_CHARS;
    });
  });
}

function hasDatabaseConfigured(): boolean {
  return Boolean(process.env.DATABASE_URL);
}

/** The vision reader when an API key is configured; otherwise photos are reported unread, never guessed. */
function optionalReader(): NameplateReader | undefined {
  return process.env.OPENAI_API_KEY ? chatNameplateReader() : undefined;
}

function receivingDeps(): ReceivingDeps {
  return {
    load: createWorldStoreReceivingLoader(
      () => new ProcurementRepo(getDb()),
      () => new EngineeringRepo(getDb()),
      () => postgresConfigApprovalReader(getDb()),
    ),
    reader: optionalReader(),
  };
}

receivingRoute.post(
  "/verify",
  bodyLimit({
    maxSize: RECEIVING_BODY_LIMIT_BYTES,
    onError: (c) => c.json({ error: "Upload is too large. Send fewer or smaller photos." }, 413),
  }),
  async (c) => {
    const principal = c.get("principal");
    if (!RECEIVING_ROLES.includes(principal.role)) {
      return c.json({ error: "Role cannot verify received goods", role: principal.role }, 403);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Request body must be valid JSON" }, 400);
    }

    // Checked on the raw body: the schema's own length cap would otherwise report an oversized photo as a 400.
    if (hasOversizedPhoto(body)) return c.json({ error: "Each photo must be 6 MB or smaller" }, 413);

    const parsed = ReceivingInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "Invalid receiving input", issues: parsed.error.issues }, 400);
    }

    if (!hasDatabaseConfigured()) {
      return c.json({ error: "Receiving verification needs the database" }, 503);
    }

    const envelope = await verifyReceipt(parsed.data, receivingDeps());
    return c.json(envelope);
  },
);
