import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { appUsers, getDb, type DB } from "@pactline/db";
import type { ApiRole } from "./auth.js";

const KEY_LENGTH = 64;

export type StoredUser = typeof appUsers.$inferSelect;

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function findUserByEmail(email: string, db: DB = getDb()): Promise<StoredUser | null> {
  const [user] = await db
    .select()
    .from(appUsers)
    .where(eq(appUsers.email, normalizeEmail(email)))
    .limit(1);
  return user ?? null;
}

export function verifyUserPassword(user: StoredUser, password: string): boolean {
  const candidate = scryptSync(password, user.salt, KEY_LENGTH);
  const expected = Buffer.from(user.passwordHash, "hex");
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

export function hashPassword(password: string): { salt: string; passwordHash: string } {
  const salt = randomBytes(16).toString("hex");
  return { salt, passwordHash: scryptSync(password, salt, KEY_LENGTH).toString("hex") };
}

export async function createUser(input: {
  name: string;
  email: string;
  password: string;
  company?: string;
  role?: ApiRole;
}, db: DB = getDb()): Promise<StoredUser> {
  const email = normalizeEmail(input.email);
  const { salt, passwordHash } = hashPassword(input.password);
  const [user] = await db
    .insert(appUsers)
    .values({
      id: `usr-${randomBytes(8).toString("hex")}`,
      name: input.name.trim(),
      email,
      company: input.company?.trim() || null,
      role: input.role ?? "PROCUREMENT_MANAGER",
      salt,
      passwordHash,
    })
    .onConflictDoNothing({ target: appUsers.email })
    .returning();

  if (!user) throw new Error("EMAIL_TAKEN");
  return user;
}
