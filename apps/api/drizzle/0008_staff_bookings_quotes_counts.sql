CREATE TABLE "daily_summaries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"location_id" uuid NOT NULL,
	"day" date NOT NULL,
	"status" text DEFAULT 'sending' NOT NULL,
	"tries" integer DEFAULT 1 NOT NULL,
	"error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "quotes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"location_id" uuid NOT NULL,
	"sale_id" uuid NOT NULL,
	"number" text NOT NULL,
	"customer_id" uuid,
	"name" text NOT NULL,
	"email" text DEFAULT '' NOT NULL,
	"valid_until" date NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"sold_sale_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reservations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"location_id" uuid NOT NULL,
	"waiting" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'booked' NOT NULL,
	"name" text NOT NULL,
	"phone" text DEFAULT '' NOT NULL,
	"guests" integer NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"minutes" integer DEFAULT 90 NOT NULL,
	"table_id" uuid,
	"notes" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "stock_count_entries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"count_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"qty" numeric(14, 3) DEFAULT 0 NOT NULL,
	"by" text DEFAULT '' NOT NULL,
	"seq" bigserial NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stock_counts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"location_id" uuid NOT NULL,
	"name" text NOT NULL,
	"token" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"result" jsonb,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_by" uuid,
	"closed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "timeclock_logs" ADD COLUMN "break_minutes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "timeclock_logs" ADD COLUMN "rate" bigint;--> statement-breakpoint
ALTER TABLE "timeclock_logs" ADD COLUMN "note" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "timeclock_logs" ADD COLUMN "edited_by" uuid;--> statement-breakpoint
ALTER TABLE "timeclock_logs" ADD COLUMN "edited_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "timeclock_logs" ADD COLUMN "removed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "hourly_rate" bigint;--> statement-breakpoint
ALTER TABLE "daily_summaries" ADD CONSTRAINT "daily_summaries_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "daily_summaries" ADD CONSTRAINT "daily_summaries_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_sale_id_sales_transactions_id_fk" FOREIGN KEY ("sale_id") REFERENCES "public"."sales_transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_sold_sale_id_sales_transactions_id_fk" FOREIGN KEY ("sold_sale_id") REFERENCES "public"."sales_transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_table_id_restaurant_floor_tables_id_fk" FOREIGN KEY ("table_id") REFERENCES "public"."restaurant_floor_tables"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_count_entries" ADD CONSTRAINT "stock_count_entries_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_count_entries" ADD CONSTRAINT "stock_count_entries_count_id_stock_counts_id_fk" FOREIGN KEY ("count_id") REFERENCES "public"."stock_counts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_count_entries" ADD CONSTRAINT "stock_count_entries_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_counts" ADD CONSTRAINT "stock_counts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_counts" ADD CONSTRAINT "stock_counts_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_counts" ADD CONSTRAINT "stock_counts_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_counts" ADD CONSTRAINT "stock_counts_closed_by_users_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "daily_summaries_tenant_id_location_id_day_index" ON "daily_summaries" USING btree ("tenant_id","location_id","day");--> statement-breakpoint
CREATE UNIQUE INDEX "quotes_tenant_id_number_index" ON "quotes" USING btree ("tenant_id","number");--> statement-breakpoint
CREATE INDEX "quotes_tenant_id_location_id_created_at_index" ON "quotes" USING btree ("tenant_id","location_id","created_at");--> statement-breakpoint
CREATE INDEX "reservations_tenant_id_location_id_starts_at_index" ON "reservations" USING btree ("tenant_id","location_id","starts_at");--> statement-breakpoint
CREATE INDEX "reservations_table_id_index" ON "reservations" USING btree ("table_id");--> statement-breakpoint
CREATE INDEX "stock_count_entries_tenant_id_count_id_product_id_seq_index" ON "stock_count_entries" USING btree ("tenant_id","count_id","product_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "stock_counts_token_index" ON "stock_counts" USING btree ("token");--> statement-breakpoint
CREATE INDEX "stock_counts_tenant_id_location_id_created_at_index" ON "stock_counts" USING btree ("tenant_id","location_id","created_at");--> statement-breakpoint
ALTER TABLE "timeclock_logs" ADD CONSTRAINT "timeclock_logs_edited_by_users_id_fk" FOREIGN KEY ("edited_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE reservations ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE reservations FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON reservations TO pos_app USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON reservations TO pos_app;--> statement-breakpoint
ALTER TABLE reservations ADD CONSTRAINT reservations_tenant_key UNIQUE (tenant_id, id);--> statement-breakpoint
ALTER TABLE quotes ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE quotes FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON quotes TO pos_app USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON quotes TO pos_app;--> statement-breakpoint
ALTER TABLE quotes ADD CONSTRAINT quotes_tenant_key UNIQUE (tenant_id, id);--> statement-breakpoint
ALTER TABLE stock_counts ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE stock_counts FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON stock_counts TO pos_app USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON stock_counts TO pos_app;--> statement-breakpoint
ALTER TABLE stock_counts ADD CONSTRAINT stock_counts_tenant_key UNIQUE (tenant_id, id);--> statement-breakpoint
ALTER TABLE stock_count_entries ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE stock_count_entries FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON stock_count_entries TO pos_app USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON stock_count_entries TO pos_app;--> statement-breakpoint
ALTER TABLE stock_count_entries ADD CONSTRAINT stock_count_entries_tenant_key UNIQUE (tenant_id, id);--> statement-breakpoint
ALTER TABLE daily_summaries ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE daily_summaries FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON daily_summaries TO pos_app USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON daily_summaries TO pos_app;--> statement-breakpoint
ALTER TABLE daily_summaries ADD CONSTRAINT daily_summaries_tenant_key UNIQUE (tenant_id, id);--> statement-breakpoint
GRANT USAGE ON SEQUENCE stock_count_entries_seq_seq TO pos_app;--> statement-breakpoint
ALTER TABLE reservations ADD CONSTRAINT reservations_location_id_tenant_fk FOREIGN KEY (tenant_id, location_id) REFERENCES locations (tenant_id, id);--> statement-breakpoint
ALTER TABLE reservations ADD CONSTRAINT reservations_table_id_tenant_fk FOREIGN KEY (tenant_id, table_id) REFERENCES restaurant_floor_tables (tenant_id, id);--> statement-breakpoint
ALTER TABLE quotes ADD CONSTRAINT quotes_location_id_tenant_fk FOREIGN KEY (tenant_id, location_id) REFERENCES locations (tenant_id, id);--> statement-breakpoint
ALTER TABLE quotes ADD CONSTRAINT quotes_sale_id_tenant_fk FOREIGN KEY (tenant_id, sale_id) REFERENCES sales_transactions (tenant_id, id);--> statement-breakpoint
ALTER TABLE quotes ADD CONSTRAINT quotes_customer_id_tenant_fk FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id);--> statement-breakpoint
ALTER TABLE stock_counts ADD CONSTRAINT stock_counts_location_id_tenant_fk FOREIGN KEY (tenant_id, location_id) REFERENCES locations (tenant_id, id);--> statement-breakpoint
ALTER TABLE stock_count_entries ADD CONSTRAINT stock_count_entries_count_id_tenant_fk FOREIGN KEY (tenant_id, count_id) REFERENCES stock_counts (tenant_id, id);--> statement-breakpoint
ALTER TABLE stock_count_entries ADD CONSTRAINT stock_count_entries_product_id_tenant_fk FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id) ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE daily_summaries ADD CONSTRAINT daily_summaries_location_id_tenant_fk FOREIGN KEY (tenant_id, location_id) REFERENCES locations (tenant_id, id);--> statement-breakpoint
-- Whoever manages people may see and correct their hours.
UPDATE roles SET permissions = permissions || '{"can_manage_hours": true}'::jsonb WHERE (permissions->>'can_manage_users')::boolean;
