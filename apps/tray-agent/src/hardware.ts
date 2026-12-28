import { execFile } from 'node:child_process';
import net from 'node:net';
import { AgentError } from './engine.js';
import { lanAddress } from './sync.js';

export type Target = { type: 'tcp'; host: string; port: number } | { type: 'windows'; name: string };
export interface Device { kind: 'printer' | 'scanner'; name: string; vendor?: string; suggested?: 'receipt' | 'label'; dpi?: number; target?: Target; ready: boolean }
/** Values reach PowerShell only through environment variables, never as part of the script text. */
function ps(script: string, env: Record<string, string> = {}, timeout = 20_000, input = ''): Promise<string> { return new Promise((ok, bad) => { const p = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(`$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';try{${script}
}catch{[Console]::Error.Write($_.Exception.GetBaseException().Message);exit 1}`, 'utf16le').toString('base64')], { env: { ...process.env, ...env }, timeout, windowsHide: true, maxBuffer: 8e6 }, (e, out, err) => (e ? bad(new Error((err || e.message).split('\n')[0].slice(0, 300))) : ok(out))); p.stdin?.on('error', () => {}); p.stdin?.end(input); }); }
const VENDORS: Record<string, { vendor: string; kind: Device['kind']; suggested?: Device['suggested'] }> = { '0A5F': { vendor: 'Zebra', kind: 'printer', suggested: 'label' }, '04B8': { vendor: 'Epson', kind: 'printer', suggested: 'receipt' }, '0519': { vendor: 'Star', kind: 'printer', suggested: 'receipt' }, '1504': { vendor: 'Bixolon', kind: 'printer', suggested: 'receipt' }, '1D90': { vendor: 'Citizen', kind: 'printer', suggested: 'receipt' }, '0C2E': { vendor: 'Honeywell', kind: 'scanner' }, '05F9': { vendor: 'Datalogic', kind: 'scanner' }, '05E0': { vendor: 'Zebra / Symbol', kind: 'scanner' }, '1EAB': { vendor: 'Newland', kind: 'scanner' }, '065A': { vendor: 'Opticon', kind: 'scanner' } };
const list = <T>(s: string): T[] => { if (!s.trim()) return []; const j = JSON.parse(s) as T | T[]; return Array.isArray(j) ? j : [j]; };

export async function detect(scanLan = true): Promise<Device[]> {
  const out: Device[] = [];
  if (process.platform === 'win32') {
    const [printers, usb] = await Promise.all([ps('Get-Printer | Select-Object Name,DriverName,PortName,@{n="Status";e={"$($_.PrinterStatus)"}} | ConvertTo-Json -Compress').then((x) => list<{ Name: string; DriverName: string; Status: string }>(x)).catch(() => []), ps('Get-PnpDevice -PresentOnly | Where-Object { $_.InstanceId -match "VID_" } | Select-Object FriendlyName,InstanceId | ConvertTo-Json -Compress').then((x) => list<{ FriendlyName: string; InstanceId: string }>(x)).catch(() => [])]);
    for (const p of printers) if (!/pdf|xps|onenote|fax/i.test(p.Name)) out.push({ kind: 'printer', name: p.Name, target: { type: 'windows', name: p.Name }, ready: !/offline|error/i.test(p.Status), suggested: /zebra|zdesigner|zpl|label|\bZ[DTQ]\d{3}|\bG[KXC]\d{3}/i.test(`${p.Name} ${p.DriverName}`) ? 'label' : /tm-|receipt|star|pos|thermal|generic/i.test(`${p.Name} ${p.DriverName}`) ? 'receipt' : undefined, dpi: Number(/(203|300|600)\s*dpi/i.exec(`${p.Name} ${p.DriverName}`)?.[1]) || undefined });
    const seen = new Set<string>(); for (const u of usb) { const vid = /VID_([0-9A-F]{4})/i.exec(u.InstanceId)?.[1].toUpperCase(); const v = vid && VENDORS[vid]; if (v && !seen.has(vid)) { seen.add(vid); out.push({ kind: v.kind, vendor: v.vendor, name: u.FriendlyName || v.vendor, suggested: v.suggested, ready: v.kind === 'scanner' || printers.some((p) => new RegExp(v.vendor.split(' ')[0], 'i').test(`${p.Name} ${p.DriverName}`)) }); } }
  }
  if (scanLan) { const me = lanAddress(); const base = me.split('.').slice(0, 3).join('.'); if (/^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(me)) { const hosts = Array.from({ length: 254 }, (_, i) => `${base}.${i + 1}`); for (let i = 0; i < hosts.length; i += 64) for (const h of (await Promise.all(hosts.slice(i, i + 64).map(async (x) => ((await probe(x, 9100)) ? x : null)))).filter(Boolean) as string[]) out.push({ kind: 'printer', name: `Network printer ${h}`, target: { type: 'tcp', host: h, port: 9100 }, ready: true }); } }
  return out;
}
const probe = (host: string, port: number) => new Promise<boolean>((ok) => { const s = net.connect({ host, port, timeout: 350 }); const end = (v: boolean) => { s.destroy(); ok(v); }; s.once('connect', () => end(true)).once('timeout', () => end(false)).once('error', () => end(false)); });
const RAW = `Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public class Raw {
 [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public class DI { public string n; public string o; public string t; }
 [DllImport("winspool.drv", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool OpenPrinterW(string n, out IntPtr h, IntPtr d);
 [DllImport("winspool.drv", CharSet=CharSet.Unicode, SetLastError=true)] static extern int StartDocPrinterW(IntPtr h, int l, [In] DI d);
 [DllImport("winspool.drv", SetLastError=true)] static extern bool StartPagePrinter(IntPtr h);
 [DllImport("winspool.drv", SetLastError=true)] static extern bool WritePrinter(IntPtr h, byte[] b, int n, out int w);
 [DllImport("winspool.drv")] static extern bool EndPagePrinter(IntPtr h); [DllImport("winspool.drv")] static extern bool EndDocPrinter(IntPtr h); [DllImport("winspool.drv")] static extern bool ClosePrinter(IntPtr h);
 static void F(string s) { throw new Exception(s + " failed: " + new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()).Message); }
 public static void Send(string p, byte[] b) { IntPtr h; if (!OpenPrinterW(p, out h, IntPtr.Zero)) F("OpenPrinter"); try { if (StartDocPrinterW(h, 1, new DI { n="POS", t="RAW" }) == 0) F("StartDoc"); StartPagePrinter(h); for (int i = 0; i < b.Length;) { int n = Math.Min(65536, b.Length - i), w; byte[] c = new byte[n]; Array.Copy(b, i, c, 0, n); if (!WritePrinter(h, c, n, out w) || w < 1) F("WritePrinter"); i += w; } EndPagePrinter(h); EndDocPrinter(h); } finally { ClosePrinter(h); } }
}
'@
[Raw]::Send($env:POS_PRINTER, [Convert]::FromBase64String([Console]::In.ReadToEnd()))`;
/** Sends printer commands untouched: over TCP 9100, or through the Windows spooler in RAW mode. */
export async function printRaw(t: Target, data: string): Promise<void> {
  const bytes = Buffer.from(data, data.includes('^XA') ? 'utf8' : 'latin1');
  try {
    if (t.type === 'tcp') await new Promise<void>((ok, bad) => { const s = net.connect({ host: t.host, port: t.port, timeout: 4000 }); s.once('timeout', () => { s.destroy(); bad(new Error('the printer did not answer')); }).once('error', bad).once('connect', () => s.end(bytes)).once('close', (err) => { if (!err) ok(); }); });
    else await ps(`\n${RAW}`, { POS_PRINTER: t.name }, 60_000, bytes.toString('base64')); /* one job, so nothing else can print in the middle of it */
  } catch (e) { throw new AgentError(502, 'PRINTER_ERROR', `Could not print: ${(e as Error).message}`); }
}
/** Whether the printer is there, and how many prints wait in Windows. A print that keeps waiting never reached the paper. */
export interface PrinterState { seen: boolean; ready: boolean; waiting: number; note: string }
export async function printerState(t: Target): Promise<PrinterState> {
  if (t.type === 'tcp') { const up = await new Promise<boolean>((ok) => { const s = net.connect({ host: t.host, port: t.port, timeout: 2000 }); const end = (v: boolean) => { s.destroy(); ok(v); }; s.once('connect', () => end(true)).once('timeout', () => end(false)).once('error', () => end(false)); }); return { seen: up, ready: up, waiting: 0, note: '' }; }
  const r = await ps(`$p = Get-CimInstance Win32_Printer | Where-Object { $_.Name -eq $env:N }; if ($p) { $q = Get-Printer -Name $env:N; @{ off = [bool]$p.WorkOffline; status = "$($q.PrinterStatus)"; waiting = @(Get-PrintJob -PrinterName $env:N -ErrorAction SilentlyContinue).Count } | ConvertTo-Json -Compress }`, { N: t.name }).catch((e: Error) => { throw new AgentError(502, 'PRINTER_ERROR', `Windows could not be asked about the printer: ${e.message}`); });
  if (!r.trim()) return { seen: false, ready: false, waiting: 0, note: '' }; const x = JSON.parse(r) as { off: boolean; status: string; waiting: number }; const bad = /offline|error|paused|paperout|paperjam|dooropen|notavailable|userintervention/i.test(x.status); return { seen: true, ready: !x.off && !bad, waiting: x.waiting, note: bad ? x.status : '' };
}
/** Adds a network printer to Windows with the built-in "Generic / Text Only" driver, which passes ESC/POS and ZPL through unchanged. */
export async function installPrinter(name: string, host: string): Promise<void> {
  if (!/^[\w .()-]{1,60}$/.test(name) || net.isIP(host) !== 4) throw new AgentError(400, 'BAD_PRINTER', 'Enter a simple name and an IPv4 address.');
  await ps(`if (-not (Get-PrinterDriver -Name 'Generic / Text Only' -ErrorAction SilentlyContinue)) { Add-PrinterDriver -Name 'Generic / Text Only' }; $port = "POS_$($env:H)"; if (-not (Get-PrinterPort -Name $port -ErrorAction SilentlyContinue)) { Add-PrinterPort -Name $port -PrinterHostAddress $env:H }; if (-not (Get-Printer -Name $env:N -ErrorAction SilentlyContinue)) { Add-Printer -Name $env:N -DriverName 'Generic / Text Only' -PortName $port }`, { N: name, H: host }, 60_000).catch((e: Error) => { throw new AgentError(502, 'DRIVER_FAILED', /denied/i.test(e.message) ? 'Windows refused. Run the Tray Agent as administrator to add printers.' : e.message); });
}
