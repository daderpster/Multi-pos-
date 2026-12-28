CREATE TABLE "product_images" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"mime" text NOT NULL,
	"data" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "image_id" uuid;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "is_open_price" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "product_images" ADD CONSTRAINT "product_images_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_images" ADD CONSTRAINT "product_images_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "product_images_tenant_id_product_id_index" ON "product_images" USING btree ("tenant_id","product_id");--> statement-breakpoint
-- The same isolation as every other tenant table. secure_tenant_tables() is not called again, because it would hand back rights that 0001 revoked.
ALTER TABLE product_images ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE product_images FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON product_images TO pos_app USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON product_images TO pos_app;--> statement-breakpoint
ALTER TABLE product_images ADD CONSTRAINT product_images_tenant_key UNIQUE (tenant_id, id);--> statement-breakpoint
ALTER TABLE product_images ADD CONSTRAINT product_images_product_tenant_fk FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id) ON DELETE CASCADE;--> statement-breakpoint
-- PINs are now something a store turns on. Before this the setup wizard saved "shared_pin" without asking.
UPDATE locations SET settings = settings - 'accountability' WHERE settings->>'accountability' = 'shared_pin';
