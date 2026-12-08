ALTER TABLE "users" ADD COLUMN "auth_api_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "users_auth_api_id_unique" ON "users" USING btree ("auth_api_id");
