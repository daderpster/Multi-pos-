CREATE TABLE "app_settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "linked_days" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"store_id" uuid NOT NULL,
	"location" text NOT NULL,
	"location_name" text NOT NULL,
	"currency" text NOT NULL,
	"day" text NOT NULL,
	"data" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "linked_stores" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"key" text NOT NULL,
	"last_seen_at" timestamp with time zone,
	"last_sent" bigint DEFAULT 0 NOT NULL,
	"info" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "store_uplinks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"urls" jsonb NOT NULL,
	"target" text NOT NULL,
	"key" text NOT NULL,
	"owner" text DEFAULT '' NOT NULL,
	"last_ok_at" timestamp with time zone,
	"last_full_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tenant_recovery" (
	"tenant_id" uuid PRIMARY KEY NOT NULL,
	"code_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "linked_days" ADD CONSTRAINT "linked_days_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "linked_days" ADD CONSTRAINT "linked_days_store_id_linked_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."linked_stores"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "linked_stores" ADD CONSTRAINT "linked_stores_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "store_uplinks" ADD CONSTRAINT "store_uplinks_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_recovery" ADD CONSTRAINT "tenant_recovery_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "linked_days_tenant_id_store_id_location_day_index" ON "linked_days" USING btree ("tenant_id","store_id","location","day");--> statement-breakpoint
CREATE INDEX "linked_stores_tenant_id_index" ON "linked_stores" USING btree ("tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "store_uplinks_tenant_id_index" ON "store_uplinks" USING btree ("tenant_id");--> statement-breakpoint
-- This installation's own settings and recovery codes are for the login side only; business code has no access at all.
GRANT SELECT, INSERT, UPDATE, DELETE ON app_settings, tenant_recovery TO pos_vendor;--> statement-breakpoint
ALTER TABLE tenant_recovery ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE tenant_recovery FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY vendor_access ON tenant_recovery TO pos_vendor USING (true) WITH CHECK (true);--> statement-breakpoint
ALTER TABLE linked_stores ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE linked_stores FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON linked_stores TO pos_app USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON linked_stores TO pos_app;--> statement-breakpoint
ALTER TABLE linked_stores ADD CONSTRAINT linked_stores_tenant_key UNIQUE (tenant_id, id);--> statement-breakpoint
ALTER TABLE linked_days ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE linked_days FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON linked_days TO pos_app USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON linked_days TO pos_app;--> statement-breakpoint
ALTER TABLE linked_days ADD CONSTRAINT linked_days_store_tenant_fk FOREIGN KEY (tenant_id, store_id) REFERENCES linked_stores (tenant_id, id) ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE store_uplinks ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE store_uplinks FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON store_uplinks TO pos_app USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON store_uplinks TO pos_app;--> statement-breakpoint
-- The sender looks for businesses that have a link before it opens each one as that business.
CREATE POLICY vendor_access ON store_uplinks FOR SELECT TO pos_vendor USING (true);--> statement-breakpoint
GRANT SELECT (id, tenant_id) ON store_uplinks TO pos_vendor;
