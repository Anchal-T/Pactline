import { spawnSync } from "node:child_process";
import { closeSync, cpSync, mkdtempSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const runner = fileURLToPath(new URL("../../../scripts/run-demo.ts", import.meta.url));
const sourceFixtures = new URL("../../../data/fixtures/demo-events/", import.meta.url);
const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

describe("demo replay CLI", () => {
  let root: string;
  let fixtures: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pactline-demo-replay-"));
    fixtures = join(root, "data", "fixtures", "demo-events");
    cpSync(sourceFixtures, fixtures, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function replay(path: string) {
    const log = join(root, "replay.log");
    const logFd = openSync(log, "w");
    try {
      const { status, error } = spawnSync(process.execPath, ["--import", tsx, runner, path], {
        cwd: root,
        stdio: ["ignore", logFd, logFd],
        timeout: 10_000,
      });
      if (error) throw error;
      return { status, output: readFileSync(log, "utf8") };
    } finally {
      closeSync(logFd);
    }
  }

  it("replays all six sandbox paths", () => {
    const result = replay("all");

    expect(result.status, result.output).toBe(0);
    expect(result.output.split(/\r?\n/).filter((line) => /^[a-z-]+$/.test(line))).toEqual([
      "recovery",
      "acceptance",
      "reopen",
      "out-of-order",
      "untrusted-text",
      "float-absorbed",
    ]);
    expect(result.output).toMatch(/11-out-of-order\.json.*out_of_order/);
  });

  it.each(["07-inspection-completed.json", "verified-recovery.json"])(
    "rejects a missing %s fixture",
    (file) => {
      unlinkSync(join(fixtures, file));

      const result = replay("acceptance");

      expect(result.status).toBe(1);
      expect(result.output).toContain(`${file}:`);
      expect(result.output).toContain("ENOENT");
    },
  );

  it("rejects a recovery seed for a different PO line", () => {
    const file = join(fixtures, "verified-recovery.json");
    const seed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    seed.po_line_id = "pol-wrong-demo-line";
    writeFileSync(file, JSON.stringify(seed));

    const result = replay("acceptance");

    expect(result.status).toBe(1);
    expect(result.output).toContain("06-shipment-received.json: expected a verified recovery seed matching");
  });

  it("rejects an offer with no quoted arrival date", () => {
    const file = join(fixtures, "03a-offer-a.json");
    const offer = JSON.parse(readFileSync(file, "utf8")) as { payload: Record<string, unknown> };
    delete offer.payload.quoted_arrival_date;
    writeFileSync(file, JSON.stringify(offer));

    const result = replay("recovery");

    expect(result.status).toBe(1);
    expect(result.output).toContain("03a-offer-a.json: expected payload.quoted_arrival_date to be tainted");
  });
});
