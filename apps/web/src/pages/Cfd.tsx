import { useEffect, useState } from 'react';
import { useParams } from 'react-router';
import { t } from '@pos/shared';
import { money, useApp } from '../lib/app';
import { useLive } from '../lib/live';
/** The screen that faces the customer. It only mirrors one register and accepts no input. */
export default function Cfd() {
  const { register } = useParams(); const { profile } = useApp(); const [c, set] = useState<any>(null); const take = (m: any) => { if (m?.register_id === register) set(m.cart); }; useLive('cfd', take);
  useEffect(() => { const b = new BroadcastChannel('cfd'); b.onmessage = (e) => take(e.data); return () => b.close(); }, [register]);
  const lang = c?.lang ?? 'en'; const logo = profile.tenant!.branding?.logo_url;
  if (!c || (c.status === 'sale' && !c.lines.length)) return <main className="grid h-full place-items-center bg-brand text-on-brand"><div className="text-center">{logo && <img src={logo} alt="" className="mx-auto mb-6 max-h-40" />}<h1 className="text-5xl font-semibold">{profile.tenant!.name}</h1></div></main>;
  if (c.status === 'done') return <main className="grid h-full place-items-center p-8 text-center"><div className="space-y-6"><h1 className="text-5xl font-semibold">{t('thank_you', lang)}</h1>{c.order_no && <div className="text-8xl font-semibold">#{String(c.order_no).padStart(3, '0')}</div>}{c.change && <div className="num text-3xl">{t('change', lang)} {money(c.change.amount, c.change.currency)}</div>}</div></main>;
  if (c.status === 'pay') return <main className="grid h-full place-items-center p-8 text-center"><div><div className="text-2xl text-muted">{t(c.remaining > 0 ? 'remaining' : 'total', lang)}</div><div className="num text-7xl font-semibold">{money(c.remaining > 0 ? c.remaining : c.total, c.currency)}</div></div></main>;
  return <main className="flex h-full flex-col p-8"><ul className="min-h-0 flex-1 divide-y divide-line overflow-hidden text-2xl">{c.lines.slice(-9).map((l: any, i: number) => <li key={i} className="flex justify-between gap-6 py-3"><span>{l.qty} × {l.name}</span><span className="num">{money(l.total)}</span></li>)}</ul><div className="num space-y-1 border-t-2 border-line pt-4 text-xl">{c.discount > 0 && <div className="flex justify-between text-ok"><span>{t('discount', lang)}</span><span>-{money(c.discount)}</span></div>}<div className="flex justify-between text-muted"><span>{t('tax', lang)}</span><span>{money(c.tax)}</span></div><div className="flex items-baseline justify-between"><span className="text-3xl font-semibold">{t('total', lang)}</span><span className="text-6xl font-semibold">{money(c.total, c.currency)}</span></div></div></main>;
}
