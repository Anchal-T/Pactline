CREATE TABLE "app_users" (
  "id" text PRIMARY KEY NOT NULL,
  "name" text NOT NULL,
  "email" text NOT NULL,
  "company" text,
  "role" text DEFAULT 'PROCUREMENT_MANAGER' NOT NULL,
  "password_salt" text NOT NULL,
  "password_hash" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "app_users_email_normalized_chk" CHECK ("email" = lower(btrim("email"))),
  CONSTRAINT "app_users_role_chk" CHECK ("role" IN ('PROCUREMENT_MANAGER', 'ENGINEER_OF_RECORD', 'PROJECT_MANAGER', 'VIEWER'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "app_users_email_uidx" ON "app_users" USING btree ("email");
