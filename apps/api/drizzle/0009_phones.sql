CREATE TABLE "phones" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"device" text,
	"codes" integer DEFAULT 1 NOT NULL,
	"code_at" timestamp with time zone DEFAULT now() NOT NULL,
	"paired_at" timestamp with time zone,
	"last_seen_at" timestamp with time zone,
	"removed_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "phones" ADD CONSTRAINT "phones_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "phones" ADD CONSTRAINT "phones_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "phones" ADD CONSTRAINT "phones_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "phones_tenant_id_user_id_index" ON "phones" USING btree ("tenant_id","user_id");--> statement-breakpoint
ALTER TABLE phones ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE phones FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON phones TO pos_app USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON phones TO pos_app;--> statement-breakpoint
CREATE POLICY vendor_access ON phones FOR SELECT TO pos_vendor USING (true);--> statement-breakpoint
GRANT SELECT (id, tenant_id) ON phones TO pos_vendor;--> statement-breakpoint
ALTER TABLE phones ADD CONSTRAINT phones_tenant_key UNIQUE (tenant_id, id);--> statement-breakpoint
ALTER TABLE phones ADD CONSTRAINT phones_user_id_tenant_fk FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id);
