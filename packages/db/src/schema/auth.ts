import { sql } from "drizzle-orm";
import {
  check,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

export type AuthUserRole =
  | "PROCUREMENT_MANAGER"
  | "ENGINEER_OF_RECORD"
  | "PROJECT_MANAGER"
  | "VIEWER";

export const appUsers = pgTable(
  "app_users",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    email: text("email").notNull(),
    company: text("company"),
    role: text("role").$type<AuthUserRole>().notNull().default("PROCUREMENT_MANAGER"),
    salt: text("password_salt").notNull(),
    passwordHash: text("password_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("app_users_email_uidx").on(t.email),
    check("app_users_email_normalized_chk", sql`${t.email} = lower(btrim(${t.email}))`),
    check(
      "app_users_role_chk",
      sql`${t.role} IN ('PROCUREMENT_MANAGER', 'ENGINEER_OF_RECORD', 'PROJECT_MANAGER', 'VIEWER')`,
    ),
  ],
);
