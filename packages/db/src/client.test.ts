import { EventEmitter } from "node:events";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { survivePoolErrors } from "./client.js";

describe("survivePoolErrors", () => {
  it("reports a reset on an idle or checked-out connection instead of throwing", async () => {
    const logged: string[] = [];
    const pool = survivePoolErrors(new pg.Pool({ connectionString: "postgresql://unused@127.0.0.1:1/none" }), (m) => logged.push(m));
    const client = new EventEmitter();

    pool.emit("connect", client);
    expect(() => client.emit("error", new Error("read ECONNRESET"))).not.toThrow();
    expect(() => pool.emit("error", new Error("idle client terminated"))).not.toThrow();

    expect(logged).toEqual(["[db] connection error: read ECONNRESET", "[db] connection error: idle client terminated"]);
    await pool.end();
  });
});
