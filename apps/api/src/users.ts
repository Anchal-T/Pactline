// File-backed user accounts for the API. Passwords are scrypt-hashed; the store is a single JSON file
// next to the API so accounts survive restarts without a database.
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { ApiRole } from "./auth.js";

const STORE_FILE = fileURLToPath(new URL("../data/users.json", import.meta.url));
const KEY_LENGTH = 64;

export interface StoredUser {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly company: string | null;
  readonly role: ApiRole;
  readonly salt: string;
  readonly passwordHash: string;
  readonly createdAt: string;
}

let cache: StoredUser[] | null = null;

function load(): StoredUser[] {
  if (cache) return cache;
  try {
    const parsed: unknown = JSON.parse(readFileSync(STORE_FILE, "utf8"));
    cache = Array.isArray(parsed) ? (parsed as StoredUser[]) : [];
  } catch {
    cache = [];
  }
  return cache;
}

function save(users: StoredUser[]): void {
  mkdirSync(dirname(STORE_FILE), { recursive: true });
  writeFileSync(STORE_FILE, JSON.stringify(users, null, 2));
}

export function findUserByEmail(email: string): StoredUser | null {
  const normalized = email.trim().toLowerCase();
  return load().find((u) => u.email === normalized) ?? null;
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

export function createUser(input: {
  name: string;
  email: string;
  password: string;
  company?: string;
  role?: ApiRole;
}): StoredUser {
  const users = load();
  const email = input.email.trim().toLowerCase();
  if (users.some((u) => u.email === email)) {
    throw new Error("EMAIL_TAKEN");
  }
  const { salt, passwordHash } = hashPassword(input.password);
  const user: StoredUser = {
    id: `usr-${randomBytes(8).toString("hex")}`,
    name: input.name.trim(),
    email,
    company: input.company?.trim() || null,
    role: input.role ?? "PROCUREMENT_MANAGER",
    salt,
    passwordHash,
    createdAt: new Date().toISOString(),
  };
  save([...users, user]);
  cache = [...users, user];
  return user;
}

export function storeFileExists(): boolean {
  return existsSync(STORE_FILE);
}
