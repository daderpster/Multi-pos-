import { useState } from 'react';
import { Link, Route, Routes } from 'react-router';
import { useApp, useData } from '../../lib/app';
import { ApprovalCard, ApprovalPopup, useApprovals } from '../../lib/approval';
import { Button, Page } from '../../ui';
import { Assistant } from '../../ui/Assistant';
import { Frame } from '../../ui/Frame';
import { storeSections } from '../sections';
import { Dashboard } from './Dashboard';
import { Products } from './Products';
import { Categories, Suppliers } from './Lists';
import { PriceBatches, Combos } from './Pricing';
import { Import } from './Import';
import { LabelsPage } from './Labels';
import { Phones } from './Phones';
import { Stock, PurchaseOrders, Transfers, Restock, Rtv } from './Warehouse';
import { InvoicePage, Invoices } from './Invoices';
import { Bills, Expenses } from './Money';
import { Expiry } from './Expiry';
import { Reorder, SlowStock } from './Reorder';
import { Recipes } from './Recipes';
import { Hours } from './Hours';
import { CountPage, Counts } from './Counts';
import { Customers, Vouchers } from './Customers';
import { Promotions } from './Promotions';
import { Reports } from './Reports';
import { Stores } from './Stores';
import { Closures } from './Closures';
import { Roles, Users, AuditLog } from './People';
import { Settings } from './Settings';
import { Floor } from './Floor';
import { Support, Billing } from './Support';

function Approvals() { const { list, load } = useApprovals(); return <Page title="Approvals" sub="Requests from registers appear here the moment they are made, and expire after 10 minutes.">{list.length ? <div className="grid gap-3 md:grid-cols-2">{list.map((a) => <ApprovalCard key={a.id} a={a} onDone={load} />)}</div> : <div className="card p-8 text-center text-muted">Nothing is waiting for you.</div>}</Page>; }
export default function Admin() {
  const app = useApp(); const { profile, loc, locations, setLoc, signOut, has } = app; const alerts = useData<any[]>(has('can_view_reports') || has('can_manage_inventory') ? '/alerts' : null, ['alert', 'sale']); const [ask, setAsk] = useState(false);
  return <Frame brand={<div className="flex items-center gap-2.5">{profile.tenant!.branding?.logo_url && <img src={profile.tenant!.branding.logo_url} alt="" className="max-h-8 max-w-20 object-contain" />}<b className="line-clamp-2 leading-tight">{profile.tenant!.name}</b></div>}
    sections={storeSections(app, { assistant: () => setAsk(true) })} onSignOut={signOut}
    foot={<><div className="px-2 pt-1 text-sm">{profile.user.name}<span className="block text-xs text-muted">{profile.role!.name}</span></div>{locations.length > 1 && <select className="input" aria-label="Location" value={loc.id} onChange={(e) => setLoc(e.target.value)}>{locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select>}</>}>
    <Routes><Route path="dashboard" element={has('can_view_reports') ? <Dashboard key={loc.id} alerts={alerts} /> : <Products key={loc.id} />} /><Route path="approvals" element={<Approvals />} /><Route path="hours" element={<Hours key={loc.id} />} /><Route path="stock-counts" element={<Counts key={loc.id} />} /><Route path="stock-counts/:id" element={<CountPage />} /><Route path="products" element={<Products key={loc.id} />} /><Route path="categories" element={<Categories />} /><Route path="suppliers" element={<Suppliers />} /><Route path="prices" element={<PriceBatches key={loc.id} />} /><Route path="labels" element={<LabelsPage key={loc.id} />} /><Route path="promotions" element={<Promotions />} /><Route path="combos" element={<Combos />} /><Route path="import" element={<Import />} /><Route path="phones" element={<Phones />} /><Route path="stock" element={<Stock key={loc.id} />} /><Route path="reorder" element={<Reorder key={loc.id} />} /><Route path="slow-stock" element={<SlowStock key={loc.id} />} /><Route path="restock" element={<Restock key={loc.id} />} /><Route path="purchase-orders" element={<PurchaseOrders key={loc.id} />} /><Route path="supplier-invoices" element={<Invoices key={loc.id} />} /><Route path="supplier-invoices/:id" element={<InvoicePage />} /><Route path="transfers" element={<Transfers key={loc.id} />} /><Route path="rtv" element={<Rtv key={loc.id} />} /><Route path="supplier-bills" element={<Bills key={loc.id} />} /><Route path="expenses" element={<Expenses key={loc.id} />} /><Route path="expiry" element={<Expiry key={loc.id} />} /><Route path="recipes" element={<Recipes key={loc.id} />} /><Route path="customers" element={<Customers />} /><Route path="vouchers" element={<Vouchers />} /><Route path="reports" element={<Reports key={loc.id} />} /><Route path="stores" element={<Stores />} /><Route path="closures" element={<Closures key={loc.id} />} /><Route path="users" element={<Users />} /><Route path="roles" element={<Roles />} /><Route path="audit" element={<AuditLog />} /><Route path="floor" element={<Floor key={loc.id} />} /><Route path="settings" element={<Settings key={loc.id} />} /><Route path="billing" element={<Billing />} /><Route path="support" element={<Support />} /><Route path="*" element={<Page title="Page not found"><Link className="underline" to="/dashboard">Go to the dashboard</Link></Page>} /></Routes>
    {has('can_view_reports') && <ApprovalPopup />}<Assistant open={ask} onOpen={setAsk} /></Frame>;
}
