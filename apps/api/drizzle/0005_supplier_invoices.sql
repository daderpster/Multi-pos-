CREATE TABLE "supplier_invoices" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"location_id" uuid NOT NULL,
	"supplier_id" uuid,
	"number" text DEFAULT '' NOT NULL,
	"invoice_date" text DEFAULT '' NOT NULL,
	"file_name" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"currency" text NOT NULL,
	"rate" numeric(18, 8) DEFAULT 1 NOT NULL,
	"subtotal" numeric(18, 4),
	"lines" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"note_back" text DEFAULT '' NOT NULL,
	"count_note" text DEFAULT '' NOT NULL,
	"po_id" uuid,
	"price_batch_id" uuid,
	"created_by" uuid,
	"counted_by" uuid,
	"received_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"counted_at" timestamp with time zone,
	"received_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "supplier_item_codes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"supplier_id" uuid NOT NULL,
	"code" text NOT NULL,
	"product_id" uuid,
	"variant_group" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "suppliers" ADD COLUMN "invoice_columns" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "supplier_invoices" ADD CONSTRAINT "supplier_invoices_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_invoices" ADD CONSTRAINT "supplier_invoices_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_invoices" ADD CONSTRAINT "supplier_invoices_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_invoices" ADD CONSTRAINT "supplier_invoices_po_id_purchase_orders_id_fk" FOREIGN KEY ("po_id") REFERENCES "public"."purchase_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_invoices" ADD CONSTRAINT "supplier_invoices_price_batch_id_pending_price_batches_id_fk" FOREIGN KEY ("price_batch_id") REFERENCES "public"."pending_price_batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_invoices" ADD CONSTRAINT "supplier_invoices_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_invoices" ADD CONSTRAINT "supplier_invoices_counted_by_users_id_fk" FOREIGN KEY ("counted_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_invoices" ADD CONSTRAINT "supplier_invoices_received_by_users_id_fk" FOREIGN KEY ("received_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_item_codes" ADD CONSTRAINT "supplier_item_codes_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_item_codes" ADD CONSTRAINT "supplier_item_codes_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_item_codes" ADD CONSTRAINT "supplier_item_codes_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "supplier_invoices_tenant_id_location_id_created_at_index" ON "supplier_invoices" USING btree ("tenant_id","location_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "one_received_invoice" ON "supplier_invoices" USING btree ("tenant_id","supplier_id",lower("number")) WHERE status = 'received';--> statement-breakpoint
CREATE UNIQUE INDEX "supplier_item_codes_tenant_id_supplier_id_code_index" ON "supplier_item_codes" USING btree ("tenant_id","supplier_id","code");--> statement-breakpoint
ALTER TABLE supplier_invoices ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE supplier_invoices FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON supplier_invoices TO pos_app USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON supplier_invoices TO pos_app;--> statement-breakpoint
ALTER TABLE supplier_invoices ADD CONSTRAINT supplier_invoices_tenant_key UNIQUE (tenant_id, id);--> statement-breakpoint
ALTER TABLE supplier_item_codes ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE supplier_item_codes FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON supplier_item_codes TO pos_app USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON supplier_item_codes TO pos_app;--> statement-breakpoint
ALTER TABLE supplier_item_codes ADD CONSTRAINT supplier_item_codes_tenant_key UNIQUE (tenant_id, id);--> statement-breakpoint
ALTER TABLE supplier_invoices ADD CONSTRAINT supplier_invoices_location_id_tenant_fk FOREIGN KEY (tenant_id, location_id) REFERENCES locations (tenant_id, id);--> statement-breakpoint
ALTER TABLE supplier_invoices ADD CONSTRAINT supplier_invoices_supplier_id_tenant_fk FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers (tenant_id, id);--> statement-breakpoint
ALTER TABLE supplier_invoices ADD CONSTRAINT supplier_invoices_po_id_tenant_fk FOREIGN KEY (tenant_id, po_id) REFERENCES purchase_orders (tenant_id, id);--> statement-breakpoint
ALTER TABLE supplier_invoices ADD CONSTRAINT supplier_invoices_price_batch_id_tenant_fk FOREIGN KEY (tenant_id, price_batch_id) REFERENCES pending_price_batches (tenant_id, id);--> statement-breakpoint
ALTER TABLE supplier_invoices ADD CONSTRAINT supplier_invoices_created_by_tenant_fk FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id);--> statement-breakpoint
ALTER TABLE supplier_invoices ADD CONSTRAINT supplier_invoices_counted_by_tenant_fk FOREIGN KEY (tenant_id, counted_by) REFERENCES users (tenant_id, id);--> statement-breakpoint
ALTER TABLE supplier_invoices ADD CONSTRAINT supplier_invoices_received_by_tenant_fk FOREIGN KEY (tenant_id, received_by) REFERENCES users (tenant_id, id);--> statement-breakpoint
ALTER TABLE supplier_item_codes ADD CONSTRAINT supplier_item_codes_supplier_id_tenant_fk FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers (tenant_id, id);--> statement-breakpoint
ALTER TABLE supplier_item_codes ADD CONSTRAINT supplier_item_codes_product_id_tenant_fk FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id) ON DELETE CASCADE;
