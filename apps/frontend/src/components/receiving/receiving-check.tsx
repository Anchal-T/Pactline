"use client";

import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { Camera, Plus, Trash } from "@phosphor-icons/react";
import { ApiError, apiPost } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ReceivingResult, type ReceivingEnvelope } from "./receiving-result";

/** The API caps each photo at 8,000,000 data-URL characters (about 6 MB of image bytes). Keep in step with apps/api/src/routes/receiving.ts. */
const MAX_PHOTO_BYTES = 5_900_000;
const MAX_PHOTOS_PER_UNIT = 6;
/** Whole-request cap, equal to RECEIVING_BODY_LIMIT_BYTES in apps/api/src/routes/receiving.ts. */
const API_BODY_LIMIT_BYTES = 24 * 1024 * 1024;
/** Room for the JSON around the photos: ids, hashes and timestamps. */
const REQUEST_OVERHEAD_BYTES = 64 * 1024;
const PHOTO_BUDGET_BYTES = API_BODY_LIMIT_BYTES - REQUEST_OVERHEAD_BYTES;
/** Verification reads every photo, so a check can take a while on a phone. */
const CHECK_TIMEOUT_MS = 120_000;

interface PhotoDraft {
  key: number;
  evidenceRef: string;
  previewUrl: string;
  imageUrl: string;
  contentHash: string;
  capturedAt: string;
}

interface UnitDraft {
  key: number;
  unitId: string;
  photos: PhotoDraft[];
}

let sequence = 0;
const nextKey = () => ++sequence;

const MB = 1024 * 1024;
const megabytes = (bytes: number) => `${(bytes / MB).toFixed(1)} MB`;

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error("The photo could not be read"));
    reader.readAsDataURL(file);
  });
}

async function sha256Of(file: File): Promise<string> {
  if (!globalThis.crypto?.subtle) throw new Error("This browser checks photos only on a secure connection (HTTPS or localhost).");
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return `sha256:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

async function toPhoto(file: File): Promise<PhotoDraft> {
  const [imageUrl, contentHash] = await Promise.all([readAsDataUrl(file), sha256Of(file)]);
  const key = nextKey();
  return {
    key,
    evidenceRef: `photo-${key}`,
    previewUrl: URL.createObjectURL(file),
    imageUrl,
    contentHash,
    capturedAt: new Date(file.lastModified || Date.now()).toISOString(),
  };
}

/** The API answers validation failures with { error, issues }; show the first issue in words, not the raw body. */
function apiMessage(err: unknown): string {
  if (!(err instanceof ApiError)) return "The check could not run. Try again.";
  try {
    const body = JSON.parse(err.message) as { error?: string; issues?: Array<{ path: unknown[]; message: string }> };
    const first = body.issues?.[0];
    if (first) return `${body.error ?? "Invalid input"}: ${first.path.join(".") || "input"} ${first.message}`;
    return body.error ?? err.message;
  } catch {
    return err.message || "The check could not run. Try again.";
  }
}

function validate(poLineId: string, units: UnitDraft[], photoBytes: number): string[] {
  const issues: string[] = [];
  if (!poLineId.trim()) issues.push("Enter the PO line ID.");
  const ids = units.map((unit) => unit.unitId.trim());
  if (ids.some((id) => !id)) issues.push("Every unit needs an ID.");
  else if (new Set(ids).size !== ids.length) issues.push("Unit IDs must be different.");
  if (units.some((unit) => unit.photos.length === 0)) issues.push("Each unit needs at least one nameplate photo.");
  if (photoBytes > PHOTO_BUDGET_BYTES) {
    issues.push(
      `The photos total ${megabytes(photoBytes)}, but one check accepts up to ${megabytes(PHOTO_BUDGET_BYTES)}. Remove about ${megabytes(photoBytes - PHOTO_BUDGET_BYTES)} of photos.`,
    );
  }
  return issues;
}

export function ReceivingCheck() {
  const [poLineId, setPoLineId] = useState("");
  const [units, setUnits] = useState<UnitDraft[]>(() => [{ key: nextKey(), unitId: "pump-1", photos: [] }]);
  const [loadingPhotos, setLoadingPhotos] = useState(0);
  const [notices, setNotices] = useState<string[]>([]);
  const [checking, setChecking] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [result, setResult] = useState<ReceivingEnvelope | null>(null);
  const resultRef = useRef<HTMLDivElement>(null);
  /** Every object URL this form created. Any that no longer belongs to a photo in state is revoked. */
  const createdUrls = useRef(new Set<string>());
  /** Bumped on every edit to the PO line or units, so a reply for older inputs is dropped instead of shown. */
  const inputsVersion = useRef(0);

  // A recommendation describes exactly the inputs it was asked about: any edit clears it.
  useEffect(() => {
    inputsVersion.current += 1;
    setResult(null);
    setFailure(null);
  }, [poLineId, units]);

  useEffect(() => {
    if (result) resultRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [result]);

  // Runs after every change to the units: frees previews of removed photos, removed units and photos that finished loading after their unit was removed.
  useEffect(() => {
    const live = new Set(units.flatMap((unit) => unit.photos.map((photo) => photo.previewUrl)));
    for (const url of createdUrls.current) {
      if (!live.has(url)) {
        URL.revokeObjectURL(url);
        createdUrls.current.delete(url);
      }
    }
  }, [units]);

  // Frees every remaining preview when the page is left.
  useEffect(() => {
    const urls = createdUrls.current;
    return () => {
      urls.forEach((url) => URL.revokeObjectURL(url));
      urls.clear();
    };
  }, []);

  const photoBytes = units.reduce((sum, unit) => sum + unit.photos.reduce((total, photo) => total + photo.imageUrl.length, 0), 0);

  const updateUnit = (unitKey: number, change: (unit: UnitDraft) => UnitDraft) =>
    setUnits((current) => current.map((unit) => (unit.key === unitKey ? change(unit) : unit)));

  async function addPhotos(unitKey: number, picked: File[]) {
    const unit = units.find((candidate) => candidate.key === unitKey);
    if (!unit || picked.length === 0) return;
    const room = Math.max(MAX_PHOTOS_PER_UNIT - unit.photos.length, 0);
    const oversized = picked.filter((file) => file.size > MAX_PHOTO_BYTES);
    const fitting = picked.filter((file) => file.size <= MAX_PHOTO_BYTES).slice(0, room);
    const next: string[] = [];
    if (oversized.length) next.push("A photo is over 6 MB and was not added. Retake it or lower the camera resolution.");
    if (picked.length - oversized.length > fitting.length) next.push(`A unit takes at most ${MAX_PHOTOS_PER_UNIT} photos.`);
    setNotices(next);

    setLoadingPhotos((count) => count + 1);
    try {
      const photos = await Promise.all(fitting.map(toPhoto));
      photos.forEach((photo) => createdUrls.current.add(photo.previewUrl));
      // Enforced against the state at the moment of append, so a late batch cannot exceed the cap. A unit
      // removed while photos were loading is simply not found; the reconcile effect then revokes these previews.
      setUnits((current) => current.map((candidate) => {
        if (candidate.key !== unitKey) return candidate;
        const left = Math.max(MAX_PHOTOS_PER_UNIT - candidate.photos.length, 0);
        return { ...candidate, photos: [...candidate.photos, ...photos.slice(0, left)] };
      }));
    } catch (err) {
      setNotices([err instanceof Error ? err.message : "The photo could not be added."]);
    } finally {
      setLoadingPhotos((count) => count - 1);
    }
  }

  function removePhoto(unitKey: number, photoKey: number) {
    updateUnit(unitKey, (unit) => ({ ...unit, photos: unit.photos.filter((candidate) => candidate.key !== photoKey) }));
  }

  function removeUnit(unitKey: number) {
    setUnits((current) => current.filter((unit) => unit.key !== unitKey));
  }

  function addUnit() {
    setUnits((current) => [...current, { key: nextKey(), unitId: `pump-${current.length + 1}`, photos: [] }]);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const issues = validate(poLineId, units, photoBytes);
    setNotices(issues);
    if (issues.length) return;

    setChecking(true);
    setFailure(null);
    setResult(null);
    const askedFor = inputsVersion.current;
    try {
      const envelope = await apiPost<ReceivingEnvelope>(
        "/api/receiving/verify",
        {
          po_line_id: poLineId.trim(),
          units: units.map((unit) => ({
            unit_id: unit.unitId.trim(),
            photos: unit.photos.map((photo) => ({
              evidence_ref: photo.evidenceRef,
              uri: `upload://${photo.evidenceRef}`,
              content_hash: photo.contentHash,
              captured_at: photo.capturedAt,
              image_url: photo.imageUrl,
            })),
          })),
        },
        { timeoutMs: CHECK_TIMEOUT_MS },
      );
      if (askedFor !== inputsVersion.current) {
        setNotices(["The delivery changed while it was being checked. Run the check again."]);
        return;
      }
      setResult(envelope);
    } catch (err) {
      if (askedFor === inputsVersion.current) setFailure(apiMessage(err));
    } finally {
      setChecking(false);
    }
  }

  const busy = checking || loadingPhotos > 0;

  return (
    <div className="grid gap-10">
      <form onSubmit={submit} noValidate className="grid gap-8" aria-describedby="receiving-scope">
        <p id="receiving-scope" className="t-body max-w-[38rem] text-[0.9375rem]">
          Photograph each nameplate. The check compares what is printed with the PO line and the approved configuration.
        </p>

        <div className="grid gap-2">
          <Label htmlFor="po-line-id">PO line ID</Label>
          <Input
            id="po-line-id"
            name="po_line_id"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            value={poLineId}
            onChange={(event: ChangeEvent<HTMLInputElement>) => setPoLineId(event.target.value)}
            className="t-mono"
          />
        </div>

        {units.map((unit, index) => (
          <fieldset key={unit.key} className="grid gap-4 rounded-[var(--radius-xl)] p-4 ring-1 ring-line sm:p-5">
            <legend className="sr-only">Unit {index + 1}</legend>
            <div className="flex items-end gap-3">
              <div className="grid min-w-0 flex-1 gap-2">
                <Label htmlFor={`unit-id-${unit.key}`}>Unit ID</Label>
                <Input
                  id={`unit-id-${unit.key}`}
                  autoComplete="off"
                  spellCheck={false}
                  value={unit.unitId}
                  onChange={(event) => {
                    const value = event.target.value;
                    updateUnit(unit.key, (current) => ({ ...current, unitId: value }));
                  }}
                  className="t-mono"
                />
              </div>
              {units.length > 1 && (
                <Button type="button" variant="ghost" size="icon" aria-label={`Remove unit ${unit.unitId || index + 1}`} onClick={() => removeUnit(unit.key)}>
                  <Trash size={18} />
                </Button>
              )}
            </div>

            <div className="grid gap-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="t-label">Nameplate photos ({unit.photos.length} of {MAX_PHOTOS_PER_UNIT})</span>
                <label
                  htmlFor={`photo-input-${unit.key}`}
                  className="inline-flex h-11 cursor-pointer items-center gap-2 rounded-full bg-transparent px-5 text-[0.9375rem] font-medium text-ink ring-1 ring-line-strong ring-inset transition-colors hover:bg-gold-soft hover:ring-gold-line focus-within:ring-2 focus-within:ring-ring has-[:disabled]:pointer-events-none has-[:disabled]:opacity-50"
                >
                  <Camera size={18} aria-hidden />
                  Take or choose photo
                  <input
                    id={`photo-input-${unit.key}`}
                    type="file"
                    accept="image/*"
                    capture="environment"
                    multiple
                    disabled={unit.photos.length >= MAX_PHOTOS_PER_UNIT || busy}
                    className="sr-only"
                    onChange={(event) => {
                      const picked = Array.from(event.target.files ?? []);
                      event.target.value = "";
                      void addPhotos(unit.key, picked);
                    }}
                  />
                </label>
              </div>

              {unit.photos.length > 0 && (
                <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                  {unit.photos.map((photo, photoIndex) => (
                    <li key={photo.key} className="grid gap-2">
                      {/* Object URLs from the user's own camera roll; next/image cannot optimise them. */}
                      <img
                        src={photo.previewUrl}
                        alt={`Nameplate photo ${photoIndex + 1} for unit ${unit.unitId || index + 1}`}
                        className="aspect-[4/3] w-full rounded-[var(--radius-md)] bg-surface-2 object-cover ring-1 ring-line"
                      />
                      <button
                        type="button"
                        onClick={() => removePhoto(unit.key, photo.key)}
                        className="t-label w-fit rounded-sm underline-offset-4 hover:text-ink hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        Remove photo {photoIndex + 1}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </fieldset>
        ))}

        <Button type="button" variant="secondary" size="md" onClick={addUnit} disabled={busy} className="w-fit">
          <Plus size={18} aria-hidden />
          Add another unit
        </Button>

        {notices.length > 0 && (
          <div role="alert" className="grid gap-1 rounded-[var(--radius-md)] bg-fail/10 p-4 text-[0.9375rem] text-fail">
            {notices.map((notice) => (
              <p key={notice}>{notice}</p>
            ))}
          </div>
        )}

        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <Button type="submit" size="lg" disabled={busy} className="w-full sm:w-auto">
            {checking ? "Checking nameplates" : "Check received pumps"}
          </Button>
          <p className="t-label" aria-live="polite">
            {loadingPhotos > 0
              ? "Reading the photo."
              : `Photos total ${megabytes(photoBytes)} of ${megabytes(PHOTO_BUDGET_BYTES)} allowed for one check.`}
          </p>
        </div>
        {checking && <p className="t-label" role="status">Reading the photos. This can take up to two minutes.</p>}

        {failure && (
          <p role="alert" className="text-[0.9375rem] text-fail">
            {failure}
          </p>
        )}
      </form>

      <div ref={resultRef}>{result && <ReceivingResult envelope={result} />}</div>
    </div>
  );
}
