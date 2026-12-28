/** RFC 4180 parser: quoted fields, escaped quotes, CRLF, and either comma, semicolon or tab as separator. */
export function parseCsv(text: string, separator?: string): string[][] {
  const src = text.replace(/^\uFEFF/, ''); const head = src.slice(0, src.search(/[\r\n]|$/));
  const sep = separator ?? [',', ';', '\t'].map((x) => ({ x, n: head.split(x).length })).sort((a, b) => b.n - a.n)[0].x;
  const out: string[][] = []; let row: string[] = []; let cell = ''; let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) { if (ch === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += ch; }
    else if (ch === '"') quoted = true; else if (ch === sep) { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); out.push(row); row = []; cell = ''; } else if (ch !== '\r') cell += ch;
  }
  if (cell || row.length) { row.push(cell); out.push(row); }
  return out.filter((r) => r.some((x) => x.trim()));
}
/** Cells starting with = + - @ run as formulas in Excel, so text cells get a leading apostrophe. */
export const csvCell = (v: unknown): string => { if (v === null || v === undefined) return ''; const x = v instanceof Date ? v.toISOString() : String(v); const safe = typeof v === 'string' && /^[=+\-@\t\r]/.test(x) ? `'${x}` : x; return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe; };
export const toCsv = (rows: unknown[][]): string => rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
/** "1.234,50", "$1,234.50" and "1234.5" all read as 123450 cents. */
export function parseMoney(v: string): number | null {
  let x = v.replace(/[^\d.,-]/g, ''); if (!x) return null;
  const c = x.lastIndexOf(','); const d = x.lastIndexOf('.');
  if (c > d) x = d === -1 && x.length - c === 4 ? x.replaceAll(',', '') : x.replaceAll('.', '').replace(',', '.'); else x = x.replaceAll(',', '');
  const n = Number(x); return Number.isFinite(n) ? Math.round(n * 100) : null;
}
