import { useEffect, useMemo, useRef, useState } from 'react';
import { DPI, labelLayouts, labelProblems, type LabelData, type LabelLayout } from '@pos/shared';
import { Act, Button, Modal, Note, dialog, toast } from '../ui';
import { save } from './api';
import { drawLabel, labelZpl } from './label';
import { printHtml, sendRaw } from './print';
import { PrinterPick, labelPrinter, saveLabelPrinter, usePrinters, type LabelPrinter } from './printers';

/** The label as the printer will print it, dot for dot. */
export function LabelPreview({ layout, data, dpi, width }: { layout: LabelLayout; data: LabelData; dpi: number; width: number }) {
  const box = useRef<HTMLDivElement>(null); useEffect(() => { const c = drawLabel(layout, data, { dpi }); c.style.cssText = 'display:block;width:100%;height:auto'; c.setAttribute('role', 'img'); c.setAttribute('aria-label', `Label for ${data.name}`); box.current?.replaceChildren(c); }, [layout, data, dpi]);
  return <div ref={box} className="mx-auto overflow-hidden rounded-md border border-line bg-white shadow" style={{ width, maxWidth: '100%' }} />;
}
export const inches = (l: { w: number; h: number }) => { const f = (n: number) => (n / 25.4).toFixed(2).replace(/\.?0+$/, ''); return `${l.w} × ${l.h} mm (${f(l.w)} × ${f(l.h)} in)`; };
/** Sends in parts, so a very long roll does not have to fit in one message. */
export async function sendLabels(layout: LabelLayout, labels: LabelData[], p: LabelPrinter) { for (let i = 0; i < labels.length; i += 50) await sendRaw('label', labels.slice(i, i + 50).map((d) => labelZpl(layout, d, p)).join('\n')); }
function windowsLabels(layout: LabelLayout, labels: LabelData[], dpi: number) {
  const n = labels.reduce((a, d) => a + d.qty, 0); if (n > 300) throw new Error('The Windows print window can take 300 labels at a time. Choose the label printer above for more.');
  printHtml(labels.map((d) => `<img src="${drawLabel(layout, d, { dpi }).toDataURL()}">`.repeat(d.qty)).join(''), 'Labels', `@page{size:${layout.w}mm ${layout.h}mm;margin:0}img{display:block;width:${layout.w}mm;height:${layout.h}mm;break-after:page;image-rendering:pixelated}img:last-child{break-after:auto}`);
}
export function DpiSelect({ value, onChange }: { value: number; onChange: (n: number) => void }) { return <label className="block text-sm font-medium">Printer sharpness<select className="input mt-1" value={value} onChange={(e) => onChange(Number(e.target.value))}>{DPI.map((d) => <option key={d} value={d}>{d} dpi{d === 203 ? ' (most Zebra printers)' : ''}</option>)}</select></label>; }
function Print({ labels, layouts, name, close }: { labels: LabelData[]; layouts: LabelLayout[]; name: string; close: (v?: boolean) => void }) {
  const p = usePrinters(); const [at, setAt] = useState(0); const [n, setN] = useState(0); const [dpi, setDpi] = useState(labelPrinter().dpi); useEffect(() => setDpi(labelPrinter().dpi), [p.state]); const l = layouts[n]; const d = labels[at]; const total = labels.reduce((a, x) => a + x.qty, 0);
  const bad = useMemo(() => [...new Set(labels.flatMap((x) => labelProblems(l, x, dpi)))], [labels, l, dpi]); const all = `${total} label${total === 1 ? '' : 's'}`;
  return <Modal wide title={`Print ${all}`} onClose={() => close()} footer={<><Button onClick={() => { save(labels.map((x) => labelZpl(l, x, labelPrinter())).join('\n'), `${name.replace(/[\\/:*?"<>|]/g, '-')}.zpl`); toast('Labels saved as a file.'); close(true); }}>Save as file</Button><Act run={async () => windowsLabels(l, labels, dpi)}>Windows print window</Act><Act kind="primary" disabled={!p.chosen('label')} run={async () => { await sendLabels(l, labels, labelPrinter()); toast(`${all} sent to the printer.`); close(true); }}>Print</Act></>}>
    <div className="grid gap-5 md:grid-cols-2"><div className="space-y-3"><LabelPreview layout={l} data={d} dpi={dpi} width={340} /><div className="flex items-center justify-center gap-3 text-sm">{labels.length > 1 && <Button aria-label="Previous label" disabled={!at} onClick={() => setAt(at - 1)}>‹</Button>}<span>{labels.length > 1 && `${at + 1} of ${labels.length}, `}{d.qty} to print</span>{labels.length > 1 && <Button aria-label="Next label" disabled={at === labels.length - 1} onClick={() => setAt(at + 1)}>›</Button>}</div><p className="text-center text-xs text-muted">{inches(l)}. This is exactly what the printer gets.</p></div>
      <div className="space-y-3">{layouts.length > 1 ? <label className="block text-sm font-medium">Label<select className="input mt-1" value={n} onChange={(e) => setN(Number(e.target.value))}>{layouts.map((x, i) => <option key={x.id} value={i}>{x.name}</option>)}</select></label> : null}<PrinterPick p={p} role="label" label="Label printer" /><DpiSelect value={dpi} onChange={(x) => { saveLabelPrinter({ dpi: x }); setDpi(x); }} />{bad.slice(0, 4).map((x) => <Note key={x}>{x}</Note>)}{bad.length > 4 && <p className="text-sm text-warn">And {bad.length - 4} more like this.</p>}<p className="text-sm text-muted">Change the size or what is on it under Products, Labels.</p></div></div></Modal>;
}
/** Shows the labels first. True when they were printed or saved, undefined when the window was closed. */
export function printLabels(r: { labels: LabelData[]; layouts: LabelLayout[] }, name: string): Promise<boolean | undefined> {
  if (!r.labels.length) { toast('There are no labels to print.', 'info'); return Promise.resolve(undefined); } return dialog<boolean>((close) => <Print labels={r.labels} layouts={labelLayouts(r.layouts, r.labels[0].prices.length)} name={name} close={close} />);
}
