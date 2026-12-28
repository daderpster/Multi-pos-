ALTER TABLE "supplier_item_codes" ADD COLUMN "pack" integer;--> statement-breakpoint
-- Unit letters used to be ignored, and that was remembered with a supplier's columns. Forget only that.
UPDATE suppliers SET invoice_columns = (SELECT coalesce(jsonb_object_agg(k, v), '{}'::jsonb) FROM jsonb_each(invoice_columns) AS e(k, v) WHERE NOT (v = '"ignore"'::jsonb AND k IN ('uom','u m','u/m','um','unit','eenheid','unidad','unite'))) WHERE invoice_columns <> '{}'::jsonb;
