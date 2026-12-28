import { renderSVG } from 'uqr';
const svg = (text: string) => renderSVG(text, { ecc: 'M', border: 2 });
export const Qr = ({ text, label }: { text: string; label: string }) => <div role="img" aria-label={label} className="mx-auto size-56 rounded-lg bg-white p-2 [&>svg]:size-full" dangerouslySetInnerHTML={{ __html: svg(text) }} />;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
/** Cards to cut out and put on the tables. A hidden frame prints them, so the page itself stays as it is. */
export function printCards(business: string, cards: { name: string; url: string }[]) {
  const f = document.createElement('iframe'); f.style.cssText = 'position:fixed;width:0;height:0;border:0'; document.body.append(f); const d = f.contentDocument!;
  d.open(); d.write(`<!doctype html><title>Table cards</title><style>@page{margin:10mm}body{font-family:system-ui,sans-serif;margin:0;display:grid;grid-template-columns:repeat(3,1fr);gap:6mm}div{border:1px dashed #999;border-radius:4mm;padding:5mm;text-align:center;break-inside:avoid}svg{width:42mm;height:42mm}b{display:block;font-size:16pt}small{color:#444}</style>${cards.map((c) => `<div><small>${esc(business)}</small><b>${esc(c.name)}</b>${svg(c.url)}<br><small>Scan to see the menu and order</small></div>`).join('')}`); d.close();
  setTimeout(() => { f.contentWindow!.focus(); f.contentWindow!.print(); setTimeout(() => f.remove(), 60_000); }, 150);
}
