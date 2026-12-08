import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { appUsers, applyMigrations, createDb, type DB, type PgPool } from "@pactline/db";
import { createUser, findUserByEmail, hashPassword, normalizeEmail, verifyUserPassword, type StoredUser } from "./users.js";

const TEST_URL = process.env.TEST_DATABASE_URL;
const describeIfDb = TEST_URL ? describe : describe.skip;

function sameDatabase(left: string, right: string): boolean {
  const a = new URL(left);
  const b = new URL(right);
  const host = (value: URL) => value.hostname.toLowerCase().replace(/-pooler(?=\.)/, "").replace(/\.$/, "");
  return host(a) === host(b) && (a.port || "5432") === (b.port || "5432") && a.pathname === b.pathname;
}

describe("user credential helpers", () => {
  it("normalizes emails consistently", () => {
    expect(normalizeEmail("  Buyer@Example.COM ")).toBe("buyer@example.com");
  });

  it("stores a scrypt hash that verifies only the submitted password", () => {
    const { salt, passwordHash } = hashPassword("Correct Horse Battery!42");
    const user: StoredUser = {
      id: "usr-test",
      name: "Test Buyer",
      email: "buyer@example.com",
      company: "Example",
      role: "PROCUREMENT_MANAGER",
      salt,
      passwordHash,
      createdAt: new Date("2026-12-08T00:00:00Z"),
    };

    expect(passwordHash).not.toBe("Correct Horse Battery!42");
    expect(verifyUserPassword(user, "Correct Horse Battery!42")).toBe(true);
    expect(verifyUserPassword(user, "wrong password")).toBe(false);
  });
});

describeIfDb("Postgres user accounts", () => {
  let pool: PgPool;
  let db: DB;
  const testEmails: string[] = [];

  const testEmail = () => {
    const email = `auth-test-${randomUUID()}@example.com`;
    testEmails.push(email);
    return email;
  };

  beforeAll(async () => {
    for (const appUrl of [process.env.DATABASE_URL, process.env.DATABASE_URL_UNPOOLED]) {
      if (appUrl && sameDatabase(appUrl, TEST_URL!)) {
        throw new Error("TEST_DATABASE_URL must target a dedicated test database");
      }
    }
    const connection = createDb(TEST_URL!);
    pool = connection.pool;
    db = connection.db;
    await applyMigrations(pool);
  }, 180_000);

  afterEach(async () => {
    if (testEmails.length > 0) {
      await db.delete(appUsers).where(inArray(appUsers.email, testEmails));
      testEmails.length = 0;
    }
  });

  afterAll(async () => {
    if (!pool) return;
    await pool.end();
  }, 180_000);

  it("persists an account and finds it by a normalized email", async () => {
    const email = testEmail();
    const user = await createUser({
      name: "Test Buyer",
      email: ` ${email.toUpperCase()} `,
      company: "Example",
      password: "Correct Horse Battery!42",
    }, db);

    expect(user.email).toBe(email);
    expect(user.company).toBe("Example");
    expect(verifyUserPassword(user, "Correct Horse Battery!42")).toBe(true);
    await expect(findUserByEmail(email.toUpperCase(), db)).resolves.toEqual(user);
  });

  it("rejects duplicate emails even when their casing differs", async () => {
    const email = testEmail();
    await createUser({
      name: "Test Buyer",
      email,
      password: "Correct Horse Battery!42",
    }, db);

    await expect(createUser({
      name: "Second Buyer",
      email: email.toUpperCase(),
      password: "Another Correct Password!43",
    }, db)).rejects.toThrow("EMAIL_TAKEN");
  });
});
