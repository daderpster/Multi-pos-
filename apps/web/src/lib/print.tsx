import { Act, Button, Modal, dialog, toast } from '../ui';
import { mayPrint, printAgent } from './agent';
import { PrinterPick, usePrinters, type Role } from './printers';
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
/** Shows printer commands the way the paper will look: centred, bold and large text included. */
export function receiptHtml(text: string): string {
  let bold = false; let size = 0; let align = 'left'; let line = ''; let tall = false; const out: string[] = [];
  const end = () => { out.push(`<div style="text-align:${align};min-height:1.3em${tall ? ';line-height:2.3em' : ''}">${line}</div>`); line = ''; tall = false; };
  for (const m of text.matchAll(/\x1b@|\x1bE([\s\S])|\x1ba([\s\S])|\x1d!([\s\S])|\x1dV[\s\S]{2}|\x1bp[\s\S]{3}|\n|[^\x1b\x1d\n]+/g)) {
    if (m[1] !== undefined) bold = m[1] === '\x01'; else if (m[2] !== undefined) align = m[2] === '\x01' ? 'center' : 'left'; else if (m[3] !== undefined) size = m[3].charCodeAt(0); else if (m[0] === '\n') end();
    else if (!/^[\x1b\x1d]/.test(m[0])) { const wide = (size >> 4) + 1; const high = (size & 15) + 1; if (high > 1) tall = true; const t = esc(m[0]); const w = bold ? 'font-weight:700;' : ''; line += size ? (wide > 1 ? `<span style="${w}font-size:${wide}em;line-height:1.1">${t}</span>` : `<span style="${w}display:inline-block;transform:scaleY(${high})">${t}</span>`) : w ? `<span style="${w}">${t}</span>` : t; }
  } if (line) end(); return out.join('');
}
const longest = (text: string) => Math.max(24, ...text.split('\n').map((l) => l.replace(/[\x1b\x1d][\s\S]{0,2}/g, '').length));
export const ReceiptView = ({ text, className = '' }: { text: string; className?: string }) => <div data-testid="receipt" className={`mx-auto w-fit rounded bg-white p-4 text-xs leading-[1.3] text-black ${className}`}><div style={{ width: `${longest(text)}ch`, whiteSpace: 'pre', fontFamily: '"Courier New", monospace' }} dangerouslySetInnerHTML={{ __html: receiptHtml(text) }} /></div>;
/** Through the normal Windows print window, starting at the top left of the paper and as wide as the roll. */
function windowsReceipt(text: string) { const cols = longest(text); printHtml(`<div style="width:${cols}ch;white-space:pre;font:600 ${((cols <= 34 ? 48 : 70) / cols / 0.6).toFixed(3)}mm/1.3 'Courier New',monospace;color:#000">${receiptHtml(text)}</div>`, 'Receipt', '@page{margin:0}body{padding:2mm}'); }
function Receipt({ text, close }: { text: string; close: () => void }) {
  const p = usePrinters(); return <Modal title="Receipt" onClose={close} footer={<><Button onClick={close}>Close</Button><Button onClick={() => windowsReceipt(text)}>Windows print window</Button><Act kind="primary" disabled={!p.chosen('receipt')} run={() => sendRaw('receipt', text)} done="Receipt sent to the printer.">Print</Act></>}><div className="space-y-4"><PrinterPick p={p} role="receipt" label="Receipt printer" /><ReceiptView text={text} className="border border-line" /></div></Modal>;
}
export const showReceipt = (text: string) => dialog<void>((close) => <Receipt text={text} close={() => close()} />);
export const sendRaw = (role: Role, data: string) => printAgent('POST', '/print', { role, data }, 60_000);
/** Sends to this PC's printer. Returns false when there is none. */
export async function printRaw(role: Role, data: string): Promise<boolean> { if (!mayPrint()) return false; try { await sendRaw(role, data); return true; } catch (e) { const x = e as { code?: string; message: string }; if (x.code !== 'NO_PRINTER' && x.code !== 'NO_AGENT') toast(x.message, 'bad'); return false; } }
export async function printReceipt(text: string) { if (!(await printRaw('receipt', text))) await showReceipt(text); }
/** Prints a page on an ordinary printer. A hidden frame prints it, so the screen stays as it is. */
export function printHtml(html: string, title: string, css = '@page{margin:15mm}') {
  const f = document.createElement('iframe'); f.style.cssText = 'position:fixed;width:0;height:0;border:0'; document.body.append(f); const d = f.contentDocument!;
  d.open(); d.write(`<!doctype html><title>${esc(title)}</title><style>body{margin:0}${css}tr{break-inside:avoid}</style>${html}`); d.close(); setTimeout(() => { f.contentWindow!.focus(); f.contentWindow!.print(); setTimeout(() => f.remove(), 60_000); }, 150);
}
