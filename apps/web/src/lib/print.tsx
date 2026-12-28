import { Button, Modal, dialog, toast } from '../ui';
import { agent, agentToken } from './agent';
import { save } from './api';
/** Removes printer control codes so a receipt can be read on screen. */
export const plain = (s: string) => s.replace(/\x1b@|\x1b[Ea][\s\S]|\x1d![\s\S]|\x1dV[\s\S]{2}|\x1bp[\s\S]{3}/g, '');
export const showReceipt = (text: string) => dialog<void>((close) => <Modal title="Receipt" onClose={() => close()} footer={<><Button onClick={() => close()}>Close</Button><Button kind="primary" onClick={() => window.print()}>Print</Button></>}><pre className="print mx-auto w-fit rounded bg-white p-4 font-mono text-xs leading-5 text-black">{plain(text)}</pre></Modal>);
/** Sends to this PC's printer through the Tray Agent. Returns false when there is none. */
export async function printRaw(role: 'receipt' | 'kitchen' | 'bar' | 'label', data: string): Promise<boolean> { if (!agentToken()) return false; try { await agent('POST', '/print', { role, data }, 15_000); return true; } catch (e) { const x = e as { code?: string; message: string }; if (x.code !== 'NO_PRINTER' && x.code !== 'NO_AGENT') toast(x.message, 'bad'); return false; } }
export async function printReceipt(text: string) { if (!(await printRaw('receipt', text))) await showReceipt(text); }
export async function printLabels(labels: { zpl: string }[], name: string) { const all = labels.map((l) => l.zpl).join('\n'); if (await printRaw('label', all)) { toast(`${labels.length} label(s) sent to the Zebra printer.`); return; } save(all, `${name}.zpl`); toast('No label printer is set up on this PC, so the labels were saved as a .zpl file.', 'info'); }
/** Prints a page on an ordinary printer. A hidden frame prints it, so the screen stays as it is. */
export function printHtml(html: string, title: string) {
  const f = document.createElement('iframe'); f.style.cssText = 'position:fixed;width:0;height:0;border:0'; document.body.append(f); const d = f.contentDocument!; const esc = title.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  d.open(); d.write(`<!doctype html><title>${esc}</title><style>@page{margin:15mm}body{margin:0}tr{break-inside:avoid}</style>${html}`); d.close(); setTimeout(() => { f.contentWindow!.focus(); f.contentWindow!.print(); setTimeout(() => f.remove(), 60_000); }, 150);
}
