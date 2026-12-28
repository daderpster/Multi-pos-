-- Tenant isolation. The API connects as pos_app, which owns nothing and cannot bypass RLS.
-- pos_vendor serves login and the vendor portal and is only granted control-plane tables.
GRANT USAGE ON SCHEMA public TO pos_app, pos_vendor;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app_tenant() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION secure_tenant_tables() RETURNS void LANGUAGE plpgsql AS $fn$
DECLARE t record; fk record; cname text;
BEGIN
  FOR t IN SELECT c.table_name FROM information_schema.columns c JOIN information_schema.tables b USING (table_schema, table_name)
           WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id' AND b.table_type = 'BASE TABLE' LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t.table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t.table_name);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t.table_name);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I TO pos_app USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t.table_name);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO pos_app', t.table_name);
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = left(t.table_name || '_tenant_key', 63)) THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I UNIQUE (tenant_id, id)', t.table_name, left(t.table_name || '_tenant_key', 63));
    END IF;
  END LOOP;
  -- Foreign-key checks ignore RLS, so a plain FK would accept another tenant's id. Pair every one with a (tenant_id, id) key.
  FOR fk IN SELECT con.conrelid::regclass::text AS src, att.attname AS col, con.confrelid::regclass::text AS dst, con.confdeltype AS del
            FROM pg_constraint con JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = con.conkey[1]
            WHERE con.contype = 'f' AND array_length(con.conkey, 1) = 1
              AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = con.conrelid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
              AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = con.confrelid AND a.attname = 'tenant_id' AND NOT a.attisdropped) LOOP
    cname := left('tfk_' || md5(fk.src || fk.col) , 63);
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = cname) THEN
      EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I FOREIGN KEY (tenant_id, %I) REFERENCES %s (tenant_id, id)%s', fk.src, cname, fk.col, fk.dst, CASE WHEN fk.del = 'c' THEN ' ON DELETE CASCADE' ELSE '' END);
    END IF;
  END LOOP;
END $fn$;
--> statement-breakpoint
SELECT secure_tenant_tables();
--> statement-breakpoint
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_self ON tenants TO pos_app USING (id = app_tenant()) WITH CHECK (id = app_tenant());
--> statement-breakpoint
GRANT SELECT ON tenants, saas_plans TO pos_app;
--> statement-breakpoint
GRANT UPDATE (loyalty, onboarded_at, modules) ON tenants TO pos_app;
--> statement-breakpoint
REVOKE INSERT, UPDATE, DELETE ON saas_invoices FROM pos_app;
--> statement-breakpoint
-- The audit trail and stock ledger are append-only, for everyone.
REVOKE UPDATE, DELETE ON security_audit_logs, inventory_adjustments FROM pos_app;
--> statement-breakpoint
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['tenants','saas_invoices','support_tickets','locations','registers','roles','users','security_audit_logs'] LOOP
    EXECUTE format('CREATE POLICY vendor_access ON %I TO pos_vendor USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON tenants, saas_plans, saas_invoices, support_tickets, locations, registers, roles, users TO pos_vendor;
--> statement-breakpoint
GRANT DELETE ON saas_plans TO pos_vendor;
--> statement-breakpoint
GRANT SELECT, INSERT ON security_audit_logs TO pos_vendor;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON refresh_tokens TO pos_vendor;
