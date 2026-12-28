# ARCHITECTURE — Unified Specification

> Sections 2, 3 and 4 below are the verbatim master specification. Implementation notes and deviations live in `docs/IMPLEMENTATION.md`.

## 2. MASTER SYSTEM ARCHITECTURE (SAVE TO `ARCHITECTURE.md`)

### A. Production Tech Stack & Monorepo Structure
Use a `pnpm` workspaces monorepo:
- `apps/api`: **Node.js + TypeScript + Fastify + Socket.IO + Drizzle ORM** connected to **PostgreSQL 16** + **Redis**.
- `apps/web`: **React + TypeScript + Vite + Tailwind CSS + IndexedDB** (hosts the Master Vendor SaaS Portal, Guided Onboarding Wizard, Back-Office/Warehouse Admin, POS Register UI, Kitchen Display System [KDS], and Customer-Facing Display [CFD]).
- `apps/tray-agent`: **Electron + Node.js Worker + SQLite (SQLCipher)** running locally on Windows (`127.0.0.1:8443`), providing encrypted offline database replication, Local Store LAN Hub peer-to-peer sync across registers when outside internet drops, USB/Network printer & scanner auto-detection/driver installation, and native ESC/POS + Zebra ZPL raw print spooling.
- `packages/shared`: Shared TypeScript types, Zod validation schemas, UUIDv7 generators, multi-currency/tax calculation engines, and RBAC permission constants.

### B. Multi-Tenant & Hybrid Offline Sync Rules
1. **Strict Tenant Isolation:** Every business table MUST include `tenant_id` (UUIDv7) enforced at the API middleware and PostgreSQL Row-Level Security (RLS) level.
2. **UUIDv7 Primary Keys:** All entities and transactions use time-ordered `UUIDv7` generated locally so offline registers merge into PostgreSQL with zero ID collisions.
3. **Hybrid Cloud + Windows Tray LAN Failover:**
   - **Online:** Browser talks to Cloud API (`apps/api`) over HTTPS/WSS while streaming shadow mutations to `127.0.0.1:8443` (`apps/tray-agent`). All printing routes locally through the Tray Agent.
   - **Offline:** If cloud ping fails for >3s, browser fails over to `127.0.0.1:8443`. One designated register's Tray Agent acts as the **Local Store LAN Hub** over the store's local network so all registers in that building keep live stock counts, 0-stock freezes, and table tabs synced.
   - **Reconnect:** Tray Agent flushes its append-only Mutation Outbox chronologically. Offline oversells (e.g., two offline registers selling the last item) are financially accepted (stock goes `-1`) and trigger an immediate **Offline Oversell Recount Alert** on the Manager Dashboard.
   - **License Heartbeat:** Tray Agent enforces an encrypted `offline_lease_expires_at` timestamp; if a SaaS client's subscription expires past grace period, checkout locks until renewed.

### C. Core Commercial Modules & Business Logic (Admin-Configurable Switches)
1. **Master Vendor Super-Admin Portal (SaaS Control Plane):**
   - Create/manage Subscription Plans (`base_price`, `price_per_location`, `price_per_register`, monthly/yearly cycles, tier feature flags).
   - Manage Client Tenants (`active`, `grace_period`, `suspended`), remote account suspension, white-label branding (logo/theme colors), module switches per tenant, dual billing (Stripe auto-billing + manual invoice "Mark Paid" extending license lease), and incoming Support Tickets with screen snapshots & hardware diagnostics.
2. **Guided First-Time Onboarding Wizard & Operating Modes:**
   - Client selects location operating type during setup:
     - **Retail Store:** Barcode/SKU checkout, Speed Key grids, variant matrix, case-breaking, Zebra label printing.
     - **Full-Service Restaurant:** Visual drag-and-drop Floor Plan Builder (tables + bar seats), mandatory table/tab assignment before firing to kitchen, seat numbers, course hold/fire/rush, Kitchen Allergy banners, KDS bump screen with wait timers, dual front/kitchen thermal printers, auto-gratuity rules, tip management, table transfer/merge, and **4-Way Bill Splitting** (by Seat, Drag-and-Drop Item, Shared Item Fractions `1/2, 1/3, 1/4`, or Evenly `1/N`).
     - **Quick-Service Restaurant (QSR):** Pay-at-counter workflow printing bold Order Call Numbers (`#001–#999`), combo meal auto-detection, takeout bag checklists, and optional self-service kiosk / QR table ordering add-on.
   - **Optional Toggleable Modules per Tenant/Location:** Layaways/Deposits, B2B House Accounts (Net-15/30), Employee Sales Commissions, Delivery Driver Dispatch, Hotel Room-Charge / Excursion Vouchers, Multi-Language UI per user (`en`, `es`, `fr`, `nl`), and 1-Click Competitor CSV Migration Importer (Lightspeed, Korona, Square, Excel).
3. **Granular RBAC Security & Super-Admin "Zero-Delete" Lock:**
   - Custom Role Builder with granular checkboxes (`can_void_line`, `can_void_ticket`, `can_no_sale_drawer`, `max_discount_pct`, `can_override_price`, `can_cash_refund`, `can_approve_24h_recount`, `can_write_off_damage`, `can_activate_price_batch`, `can_close_z_report`, `can_view_cost_margin`, `can_permanent_delete`).
   - **Zero-Delete Rule:** Nobody (including Store Managers) can permanently delete records—only archive/deactivate. Only the Tenant Super Admin has `can_permanent_delete` and can explicitly grant/revoke that checkbox for specific users.
   - **Cashier Accountability Modes (Per Location/Register):** `shared_pin` (one open drawer all day, fast PIN per ticket), `shift_based` (drawer count per cashier swap), or `single_station`.
   - **Dual Supervisor Approval:** Locked actions (24h recount flag, void lock, fat-finger cash warning) can be approved via local Supervisor PIN at the register OR remotely via live WebSocket popup in the Admin Dashboard.
4. **Multi-Store Zone Pricing, Multi-Currency & Dual Accounting Valuation:**
   - Per-location Primary Currency + up to 2 Secondary Currencies with live/manual exchange rates, historical rate locking on receipts, and currency denomination rounding rules (`.00`, `.05`, `.25`).
   - Per-location Zone Price Overrides, Tax Rules (`inclusive`, `exclusive`, `exempt`, compound/multi-tax), and configurable Return Policy Window (`return_window_days`).
   - **Pending Price Batches + Zebra ZPL Sync:** Price updates sit in a `pending_label_print` batch per store until staff click *"Print Zebra Labels & Activate Prices"*. Tracks **both** Vendor Cost (FIFO & Moving Average layers for QuickBooks COGS) AND Retail Markup/Markdown valuation deltas simultaneously.
   - Clean Zebra label templates (Item Name, Barcode, SKU, Dual Currencies—no hidden vendor/date codes).
5. **Anti-Cheat Inventory & Warehouse Operations:**
   - **Zero-Stock Hard Freeze:** When `qty_on_hand <= 0`, register blocks further sales of that item until recounted.
   - **24-Hour Anti-Cheat Recount Guard:** If an item's count is manually adjusted more than once within 24 hours (e.g., entering `1` then `8`), the register hard-locks and requires Supervisor PIN or Remote Admin approval + audit reason.
   - **Warehouse Portal:** Manages Purchase Orders (with partial receiving & backorders), Min/Max par-level restock picking lists, Vendor RTV & Credit Memos, Scan-to-Create rapid catalog onboarding, unlimited barcode aliases + multi-pack links (`1x`, `6x`, `24x`), and custom Serial Number enforcement (required at receive, transfer, sale, and return).
   - **Store Transfers & Write-Offs:** Stores count only incoming transfer boxes (`+X` added to live stock). Damaged/spoiled items are written off in-store via dedicated Damage/Spoilage workflow without triggering fake recount locks. Printable blind count sheets for periodic audits.
6. **Checkout Safeguards, Split Tenders & Loyalty:**
   - **Unlimited Multi-Tender & Multi-Currency Split Checkout:** Combine USD cash, local cash, bank card terminal, barcoded Store Credit, Gift Cards, and Loyalty rewards on one ticket with live remaining balance in all active currencies and change currency selector.
   - **Safeguards:** Parked/Held sales, 3-way returns (Exchange, Barcoded Store Credit, Cash), Final-Sale / Scratch-and-Dent locks, Age-Gate ID verification prompts, Safe Price-Check mode, 300ms Barcode Double-Scan debounce, Instant Power-Outage Cart Recovery (IndexedDB), "Wrong Tender" post-sale Cash↔Card swap tool, Idle Screen Auto-Lock, and Register Training/Sandbox Mode watermark.
   - **3-in-1 Customer Loyalty Engine:** Configurable per tenant/tier (`points`, `vip_discount`, or `punch_card`), plus Admin-configured Employee Discounts (blocking self-checkout).
7. **Z-Reports, QuickBooks & Lightspeed-Style Pivot Reporting Engine:**
   - **Denomination Bill Counter & Fat-Finger Guard:** End-of-day drawer closing counts bills/coins by denomination per currency (with optional Blind Drop toggle), flags unrealistic discrepancies with a Fat-Finger Warning, supports post-close Manager Audit Corrections (immutable original vs. corrected log), and exports 1-click **QuickBooks CSVs**.
   - **Full Reporting Suite:** Interactive pivot query bar (`Report type / Group By`, `Measure`, `Date range`, `Comparison`, `More filters`, `Format results`, `Save report`, `Export CSV/XLSX/PDF`) covering: *Dashboard KPIs, Sales (Individual Performance, Summary, Sales by Hour), Inventory (Summary, Recently Out of Stock, Performance, Valuation by GA, Turns, Replenishment), Variant Matrix Grid (with 1-click Create PO bar), Adjustments (with Include/Exclude keyword filter), Cash Movements, Payments, Register Closures, Gift Cards, Store Credit, Taxes, Users (with CCTV timestamps & Suspicious Activity Risk Score), and Shared Custom Reports*.

---

## 3. COMPLETE POSTGRESQL SCHEMA (SAVE TO `ARCHITECTURE.md` & IMPLEMENT IN PHASE 1)

Create migrations in `apps/api` implementing all core multi-tenant tables with `UUIDv7` PKs, foreign keys, indexes on `(tenant_id, ...)`, and PostgreSQL Row-Level Security (RLS) policies:
1. **SaaS Control Plane:** `saas_plans`, `tenants`, `saas_invoices`, `support_tickets`
2. **Locations, Hardware & RBAC:** `locations`, `registers`, `roles`, `users`, `timeclock_logs`
3. **Catalog & Zone Pricing:** `categories`, `suppliers`, `tax_rules`, `products`, `product_barcodes`, `location_product_settings`, `pending_price_batches`, `pending_price_items`
4. **Inventory & Warehouse:** `inventory_balances`, `inventory_cost_layers`, `serialized_units`, `inventory_adjustments`, `purchase_orders`, `po_items`, `stock_transfers`, `transfer_items`, `vendor_rtv_returns`
5. **Customers & Vouchers:** `customers`, `vouchers_and_credits`
6. **POS Sales, Restaurant & Audit:** `restaurant_floor_tables`, `sales_transactions`, `sale_line_items`, `sale_payments`, `security_audit_logs`, `register_closures`, `cash_movements`

---

## 4. PHASED EXECUTION ROADMAP (SAVE TO `ARCHITECTURE.md`)
- **Phase 1 (Execute Now):** Monorepo setup, PostgreSQL 16 + RLS schema, UUIDv7, Auth/RBAC (with Super-Admin Zero-Delete lock), and Master Vendor SaaS Portal.
- **Phase 2:** First-Time Guided Onboarding Wizard (Retail, Full-Service Restaurant, QSR), Location currency/tax/policy settings, Scan-to-Create catalog onboarding, multi-barcode aliases, serialized items, and Pending Price Batches + ZPL Zebra Label Queue.
- **Phase 3:** Windows System Tray Agent (`apps/tray-agent` with Electron + SQLCipher on `127.0.0.1:8443`), USB/LAN hardware & driver auto-detector, ESC/POS + Zebra ZPL raw spooler, offline lease lock, and Local Store LAN Hub peer-to-peer sync.
- **Phase 4:** Core POS Checkout UI, unlimited multi-tender & multi-currency split payments, Parked Sales, 3-way Returns/Store Credit, 0-Stock Sale Freeze + 24-Hour Recount Supervisor Override (local PIN + remote WebSocket Admin popup), Wrong-Tender post-sale swap, and 3-in-1 Loyalty Engine.
- **Phase 5:** Restaurant drag-and-drop Floor Plan Builder, QSR order call numbers (`#001–#999`), forced/nested modifiers, Allergy banners, 4-Way Bill Splitting (Seat, Drag-Item, Shared Fraction, Evenly), KDS bump screen, and dual front/kitchen printer routing.
- **Phase 6:** Warehouse Portal (POs with backorders, box-only store transfer verification, Min/Max picking lists, Vendor RTV), printable blind count sheets, Denomination Z-Report with Fat-Finger guard, QuickBooks CSV export, and the full Lightspeed-style interactive Pivot Reporting Engine.
