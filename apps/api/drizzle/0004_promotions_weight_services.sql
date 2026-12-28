CREATE TABLE "card_charges" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"location_id" uuid NOT NULL,
	"register_id" uuid NOT NULL,
	"terminal_id" uuid NOT NULL,
	"sale_id" uuid NOT NULL,
	"payment_id" uuid,
	"user_id" uuid NOT NULL,
	"amount" bigint DEFAULT 0 NOT NULL,
	"currency" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"provider_ref" text,
	"card" text,
	"message" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "integrations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"provider" text NOT NULL,
	"name" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secret" text,
	"register_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "promotions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"value" numeric(14, 2) NOT NULL,
	"buy_qty" integer DEFAULT 1 NOT NULL,
	"get_qty" integer DEFAULT 1 NOT NULL,
	"applies_to" text DEFAULT 'all' NOT NULL,
	"target_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"code" text,
	"starts_on" date,
	"ends_on" date,
	"days" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"time_from" text,
	"time_to" text,
	"min_spend" bigint DEFAULT 0 NOT NULL,
	"max_uses" integer,
	"uses" integer DEFAULT 0 NOT NULL,
	"location_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sale_line_items" ALTER COLUMN "qty" SET DATA TYPE numeric(16, 5);--> statement-breakpoint
ALTER TABLE "sale_line_items" ALTER COLUMN "returned_qty" SET DATA TYPE numeric(16, 5);--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "unit" text DEFAULT 'each' NOT NULL;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "plu" text;--> statement-breakpoint
ALTER TABLE "sale_line_items" ADD COLUMN "unit" text DEFAULT 'each' NOT NULL;--> statement-breakpoint
ALTER TABLE "sales_transactions" ADD COLUMN "coupons" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "sales_transactions" ADD COLUMN "offers" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "card_charges" ADD CONSTRAINT "card_charges_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_charges" ADD CONSTRAINT "card_charges_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_charges" ADD CONSTRAINT "card_charges_register_id_registers_id_fk" FOREIGN KEY ("register_id") REFERENCES "public"."registers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_charges" ADD CONSTRAINT "card_charges_terminal_id_integrations_id_fk" FOREIGN KEY ("terminal_id") REFERENCES "public"."integrations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_charges" ADD CONSTRAINT "card_charges_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integrations" ADD CONSTRAINT "integrations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "promotions" ADD CONSTRAINT "promotions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "card_charges_tenant_id_status_created_at_index" ON "card_charges" USING btree ("tenant_id","status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "card_charges_payment_id_index" ON "card_charges" USING btree ("payment_id");--> statement-breakpoint
CREATE INDEX "integrations_tenant_id_kind_index" ON "integrations" USING btree ("tenant_id","kind");--> statement-breakpoint
CREATE INDEX "promotions_tenant_id_index" ON "promotions" USING btree ("tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "one_live_coupon" ON "promotions" USING btree ("tenant_id","code") WHERE code is not null and archived_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "products_tenant_id_plu_index" ON "products" USING btree ("tenant_id","plu");--> statement-breakpoint
ALTER TABLE promotions ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE promotions FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON promotions TO pos_app USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON promotions TO pos_app;--> statement-breakpoint
ALTER TABLE integrations ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE integrations FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON integrations TO pos_app USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON integrations TO pos_app;--> statement-breakpoint
ALTER TABLE integrations ADD CONSTRAINT integrations_tenant_key UNIQUE (tenant_id, id);--> statement-breakpoint
ALTER TABLE card_charges ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE card_charges FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON card_charges TO pos_app USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON card_charges TO pos_app;--> statement-breakpoint
ALTER TABLE card_charges ADD CONSTRAINT card_charges_terminal_tenant_fk FOREIGN KEY (tenant_id, terminal_id) REFERENCES integrations (tenant_id, id);
