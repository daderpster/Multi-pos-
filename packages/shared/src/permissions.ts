export const PERMISSIONS = {
  can_sell: 'Ring up sales',
  can_void_line: 'Void a line on an open ticket',
  can_void_ticket: 'Void an entire ticket',
  can_no_sale_drawer: 'Open the cash drawer without a sale',
  can_override_price: 'Override an item price',
  can_cash_refund: 'Refund in cash',
  can_approve_24h_recount: 'Approve a second stock recount within 24 hours',
  can_write_off_damage: 'Write off damaged or spoiled stock',
  can_activate_price_batch: 'Print labels and activate price batches',
  can_close_z_report: 'Close the drawer / Z-report',
  can_correct_closure: 'Post audit corrections to a closed Z-report',
  can_view_cost_margin: 'See vendor cost and margin',
  can_view_reports: 'View reports',
  can_manage_money: 'Supplier bills, expenses and profit',
  can_manage_hours: 'See and correct hours worked, and set pay',
  can_manage_catalog: 'Create and edit products, prices and suppliers',
  can_manage_inventory: 'Count and adjust stock',
  can_manage_warehouse: 'Purchase orders, transfers and vendor returns',
  can_manage_customers: 'Create and edit customers',
  can_manage_floor: 'Edit the restaurant floor plan',
  can_manage_settings: 'Change location and tax settings',
  can_manage_users: 'Manage roles and users',
  can_permanent_delete: 'Permanently delete records',
} as const;
export type PermissionKey = keyof typeof PERMISSIONS;
export const PERMISSION_KEYS = Object.keys(PERMISSIONS) as PermissionKey[];
export type PermissionSet = Partial<Record<PermissionKey, boolean>> & { max_discount_pct?: number };

const allow = (keys: PermissionKey[], max_discount_pct: number): PermissionSet =>
  ({ ...Object.fromEntries(keys.map((k) => [k, true])), max_discount_pct });

export const DEFAULT_ROLES: { name: string; is_super_admin: boolean; permissions: PermissionSet }[] = [
  { name: 'Tenant Super Admin', is_super_admin: true, permissions: allow(PERMISSION_KEYS, 100) },
  { name: 'Store Manager', is_super_admin: false, permissions: allow(PERMISSION_KEYS.filter((k) => k !== 'can_permanent_delete'), 50) },
  { name: 'Supervisor', is_super_admin: false, permissions: allow(['can_sell', 'can_void_line', 'can_void_ticket', 'can_no_sale_drawer', 'can_override_price', 'can_cash_refund', 'can_approve_24h_recount', 'can_write_off_damage', 'can_close_z_report', 'can_manage_inventory', 'can_manage_customers', 'can_view_reports'], 25) },
  { name: 'Warehouse Clerk', is_super_admin: false, permissions: allow(['can_manage_inventory', 'can_manage_warehouse', 'can_manage_catalog'], 0) },
  { name: 'Cashier', is_super_admin: false, permissions: allow(['can_sell', 'can_manage_customers'], 5) },
];

/** Super admins hold everything. `can_permanent_delete` counts only as an explicit per-user grant, never through an ordinary role. */
export function effectivePermissions(role: { is_super_admin: boolean; permissions: PermissionSet }, userGrantDelete: boolean): PermissionSet {
  if (role.is_super_admin) return allow(PERMISSION_KEYS, 100);
  return { ...role.permissions, can_permanent_delete: userGrantDelete === true };
}
export const can = (p: PermissionSet | undefined, k: PermissionKey): boolean => p?.[k] === true;

/** Which permission a supervisor needs to approve each locked action. */
export const APPROVAL_ACTIONS = {
  void_line: 'can_void_line',
  void_ticket: 'can_void_ticket',
  no_sale: 'can_no_sale_drawer',
  price_override: 'can_override_price',
  discount_over_limit: 'can_override_price',
  cash_refund: 'can_cash_refund',
  recount_24h: 'can_approve_24h_recount',
  fat_finger: 'can_close_z_report',
  write_off: 'can_write_off_damage',
} as const satisfies Record<string, PermissionKey>;
export type ApprovalAction = keyof typeof APPROVAL_ACTIONS;

export const MODULES = {
  layaway: 'Layaways / deposits', house_accounts: 'B2B house accounts (Net-15/30)', commissions: 'Employee sales commissions',
  delivery: 'Delivery driver dispatch', room_charge: 'Hotel room charge / excursion vouchers', multi_language: 'Multi-language UI',
  csv_import: 'Competitor CSV migration importer', kiosk_qr: 'Self-service kiosk / QR table ordering', loyalty: 'Customer loyalty engine',
  warehouse: 'Warehouse portal', restaurant: 'Restaurant floor plan & KDS', gift_cards: 'Gift cards', assistant: 'AI assistant',
} as const;
export type ModuleKey = keyof typeof MODULES;
export const MODULE_KEYS = Object.keys(MODULES) as ModuleKey[];
