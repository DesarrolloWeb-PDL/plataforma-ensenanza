DROP INDEX IF EXISTS "users_auth_api_id_unique";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN IF EXISTS "auth_api_id";
