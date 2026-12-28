import { readScaleLine } from '@pos/shared';
/* A scale on a USB or serial cable, read straight from the browser. Set up per PC, because the cable is. */
export interface ScaleSetup { baud: number; bits: 7 | 8; parity: 'none' | 'even' | 'odd'; ask: '' | 'W' | 'ENQ' }
export const SCALE_DEFAULT: ScaleSetup = { baud: 9600, bits: 8, parity: 'none', ask: '' };
export const scaleSetup = (): ScaleSetup | null => { try { return JSON.parse(localStorage.getItem('scale') ?? 'null'); } catch { return null; } };
export const saveScale = (s: ScaleSetup | null) => (s ? localStorage.setItem('scale', JSON.stringify(s)) : localStorage.removeItem('scale'));
const serial = () => (navigator as any).serial; export const canScale = () => !!serial();
export const chooseScale = async () => { if (!canScale()) throw new Error('This browser cannot read a scale. Use the Windows app, Chrome or Edge.'); try { await serial().requestPort(); } catch (e) { if ((e as Error).name === 'NotFoundError') throw new Error('No scale was chosen. Check that its cable is plugged in and it is switched on.'); throw e; } };
/** Calls back with every weight until stopped. The port is always closed again, because only one program can hold it. */
export function watchScale(unit: string, on: (r: { weight: number; steady: boolean }) => void, fail: (m: string) => void, set = scaleSetup()): () => Promise<void> {
  let stop = false; let port: any; let reader: any; let timer = 0;
  const run = (async () => {
    try {
      if (!set || !canScale()) return; port = (await serial().getPorts())[0]; if (!port) throw new Error('The scale is not connected. Choose it again in Settings, Printers and this PC.'); if (stop) return;
      await port.open({ baudRate: set.baud, dataBits: set.bits, parity: set.parity, stopBits: 1 }); reader = port.readable.getReader(); const text = new TextDecoder(); let buf = '';
      if (set.ask) { const ask = async () => { const w = port.writable.getWriter(); try { await w.write(new TextEncoder().encode(set.ask === 'W' ? 'W\r' : '\x05')); } finally { w.releaseLock(); } }; await ask(); timer = window.setInterval(() => void ask().catch(() => {}), 400); }
      while (!stop) { const { value, done } = await reader.read(); if (done) break; buf = (buf + text.decode(value, { stream: true })).slice(-400); const parts = buf.split(/[\r\n\x02\x03]+/); buf = parts.pop() ?? ''; for (const p of parts) { const r = p.trim() && readScaleLine(p, unit); if (r) on(r); } }
    } catch (e) { if (!stop) fail((e as Error).name === 'NetworkError' || (e as Error).name === 'InvalidStateError' ? 'The scale is in use by another program or was unplugged.' : (e as Error).message); }
    finally { clearInterval(timer); try { reader?.releaseLock(); } catch { /* already gone */ } await port?.close().catch(() => {}); }
  })();
  return async () => { stop = true; await reader?.cancel().catch(() => {}); await run; };
}
