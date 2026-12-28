CREATE TABLE "expense_schedules" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"location_id" uuid NOT NULL,
	"category" text NOT NULL,
	"name" text NOT NULL,
	"amount" bigint DEFAULT 0 NOT NULL,
	"method" text DEFAULT 'bank' NOT NULL,
	"every" text DEFAULT 'month' NOT NULL,
	"starts_on" date NOT NULL,
	"next_on" date NOT NULL,
	"stopped_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "expenses" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"location_id" uuid NOT NULL,
	"schedule_id" uuid,
	"category" text NOT NULL,
	"name" text NOT NULL,
	"amount" bigint DEFAULT 0 NOT NULL,
	"method" text DEFAULT 'bank' NOT NULL,
	"spent_on" date NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"user_id" uuid,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "recipe_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"ingredient_id" uuid NOT NULL,
	"qty" numeric(14, 6) NOT NULL,
	"amount" numeric(14, 4) NOT NULL,
	"unit" text NOT NULL,
	"option" text,
	"sort" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "supplier_bill_payments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"bill_id" uuid NOT NULL,
	"amount" bigint DEFAULT 0 NOT NULL,
	"method" text NOT NULL,
	"paid_on" date NOT NULL,
	"reference" text DEFAULT '' NOT NULL,
	"user_id" uuid,
	"undone_at" timestamp with time zone,
	"undone_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "supplier_bills" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"location_id" uuid NOT NULL,
	"supplier_id" uuid NOT NULL,
	"invoice_id" uuid,
	"number" text DEFAULT '' NOT NULL,
	"bill_date" date NOT NULL,
	"due_on" date,
	"currency" text NOT NULL,
	"amount" bigint DEFAULT 0 NOT NULL,
	"paid" bigint DEFAULT 0 NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"cancelled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "inventory_cost_layers" ADD COLUMN "expires_on" date;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "is_ingredient" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "tracks_expiry" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "sale_line_items" ADD COLUMN "ingredients" jsonb;--> statement-breakpoint
ALTER TABLE "suppliers" ADD COLUMN "terms_days" integer;--> statement-breakpoint
ALTER TABLE "transfer_items" ADD COLUMN "batches" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "expense_schedules" ADD CONSTRAINT "expense_schedules_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense_schedules" ADD CONSTRAINT "expense_schedules_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense_schedules" ADD CONSTRAINT "expense_schedules_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_schedule_id_expense_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."expense_schedules"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recipe_items" ADD CONSTRAINT "recipe_items_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recipe_items" ADD CONSTRAINT "recipe_items_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recipe_items" ADD CONSTRAINT "recipe_items_ingredient_id_products_id_fk" FOREIGN KEY ("ingredient_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_bill_payments" ADD CONSTRAINT "supplier_bill_payments_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_bill_payments" ADD CONSTRAINT "supplier_bill_payments_bill_id_supplier_bills_id_fk" FOREIGN KEY ("bill_id") REFERENCES "public"."supplier_bills"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_bill_payments" ADD CONSTRAINT "supplier_bill_payments_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_bill_payments" ADD CONSTRAINT "supplier_bill_payments_undone_by_users_id_fk" FOREIGN KEY ("undone_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_bills" ADD CONSTRAINT "supplier_bills_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_bills" ADD CONSTRAINT "supplier_bills_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_bills" ADD CONSTRAINT "supplier_bills_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_bills" ADD CONSTRAINT "supplier_bills_invoice_id_supplier_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."supplier_invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_bills" ADD CONSTRAINT "supplier_bills_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "expense_schedules_tenant_id_location_id_index" ON "expense_schedules" USING btree ("tenant_id","location_id");--> statement-breakpoint
CREATE INDEX "expenses_tenant_id_location_id_spent_on_index" ON "expenses" USING btree ("tenant_id","location_id","spent_on");--> statement-breakpoint
CREATE UNIQUE INDEX "one_expense_per_due_day" ON "expenses" USING btree ("schedule_id","spent_on");--> statement-breakpoint
CREATE INDEX "recipe_items_tenant_id_product_id_index" ON "recipe_items" USING btree ("tenant_id","product_id");--> statement-breakpoint
CREATE INDEX "recipe_items_tenant_id_ingredient_id_index" ON "recipe_items" USING btree ("tenant_id","ingredient_id");--> statement-breakpoint
CREATE INDEX "supplier_bill_payments_tenant_id_bill_id_index" ON "supplier_bill_payments" USING btree ("tenant_id","bill_id");--> statement-breakpoint
CREATE INDEX "supplier_bills_tenant_id_location_id_due_on_index" ON "supplier_bills" USING btree ("tenant_id","location_id","due_on");--> statement-breakpoint
CREATE UNIQUE INDEX "one_bill_per_number" ON "supplier_bills" USING btree ("tenant_id","supplier_id",lower("number")) WHERE number <> '' and cancelled_at is null;--> statement-breakpoint
-- Security: every new table is closed to other businesses, and links can only point inside the same business.--> statement-breakpoint
ALTER TABLE recipe_items ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE recipe_items FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON recipe_items TO pos_app USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON recipe_items TO pos_app;--> statement-breakpoint
ALTER TABLE recipe_items ADD CONSTRAINT recipe_items_tenant_key UNIQUE (tenant_id, id);--> statement-breakpoint
ALTER TABLE supplier_bills ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE supplier_bills FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON supplier_bills TO pos_app USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON supplier_bills TO pos_app;--> statement-breakpoint
ALTER TABLE supplier_bills ADD CONSTRAINT supplier_bills_tenant_key UNIQUE (tenant_id, id);--> statement-breakpoint
ALTER TABLE supplier_bill_payments ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE supplier_bill_payments FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON supplier_bill_payments TO pos_app USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON supplier_bill_payments TO pos_app;--> statement-breakpoint
ALTER TABLE supplier_bill_payments ADD CONSTRAINT supplier_bill_payments_tenant_key UNIQUE (tenant_id, id);--> statement-breakpoint
ALTER TABLE expense_schedules ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE expense_schedules FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON expense_schedules TO pos_app USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON expense_schedules TO pos_app;--> statement-breakpoint
ALTER TABLE expense_schedules ADD CONSTRAINT expense_schedules_tenant_key UNIQUE (tenant_id, id);--> statement-breakpoint
ALTER TABLE expenses ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE expenses FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON expenses TO pos_app USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON expenses TO pos_app;--> statement-breakpoint
ALTER TABLE expenses ADD CONSTRAINT expenses_tenant_key UNIQUE (tenant_id, id);--> statement-breakpoint
ALTER TABLE recipe_items ADD CONSTRAINT recipe_items_product_tenant_fk FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id) ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE recipe_items ADD CONSTRAINT recipe_items_ingredient_tenant_fk FOREIGN KEY (tenant_id, ingredient_id) REFERENCES products (tenant_id, id);--> statement-breakpoint
ALTER TABLE supplier_bills ADD CONSTRAINT supplier_bills_location_tenant_fk FOREIGN KEY (tenant_id, location_id) REFERENCES locations (tenant_id, id);--> statement-breakpoint
ALTER TABLE supplier_bills ADD CONSTRAINT supplier_bills_supplier_tenant_fk FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers (tenant_id, id);--> statement-breakpoint
ALTER TABLE supplier_bills ADD CONSTRAINT supplier_bills_invoice_tenant_fk FOREIGN KEY (tenant_id, invoice_id) REFERENCES supplier_invoices (tenant_id, id);--> statement-breakpoint
ALTER TABLE supplier_bill_payments ADD CONSTRAINT supplier_bill_payments_bill_tenant_fk FOREIGN KEY (tenant_id, bill_id) REFERENCES supplier_bills (tenant_id, id);--> statement-breakpoint
ALTER TABLE expense_schedules ADD CONSTRAINT expense_schedules_location_tenant_fk FOREIGN KEY (tenant_id, location_id) REFERENCES locations (tenant_id, id);--> statement-breakpoint
ALTER TABLE expenses ADD CONSTRAINT expenses_location_tenant_fk FOREIGN KEY (tenant_id, location_id) REFERENCES locations (tenant_id, id);--> statement-breakpoint
ALTER TABLE expenses ADD CONSTRAINT expenses_schedule_tenant_fk FOREIGN KEY (tenant_id, schedule_id) REFERENCES expense_schedules (tenant_id, id);--> statement-breakpoint
CREATE INDEX cost_layers_expiring ON inventory_cost_layers (tenant_id, location_id, expires_on) WHERE expires_on IS NOT NULL AND qty_remaining > 0;--> statement-breakpoint
-- Whoever already saw cost and reports may keep the books. Everyone else gets it from the owner.
UPDATE roles SET permissions = permissions || '{"can_manage_money": true}'::jsonb WHERE (permissions->>'can_view_cost_margin')::boolean AND (permissions->>'can_view_reports')::boolean AND (permissions->>'can_manage_settings')::boolean;
