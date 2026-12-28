/** RFC 9562 UUIDv7 with a monotonic counter so ids minted in the same millisecond still sort in creation order. */
let lastMs = 0;
let seq = 0;
export function uuidv7(now: number = Date.now()): string {
  const r = new Uint8Array(16);
  globalThis.crypto.getRandomValues(r);
  if (now > lastMs) { lastMs = now; seq = ((r[6] & 0x07) << 8) | r[7]; }
  else if (++seq > 0xfff) { lastMs++; seq = 0; }
  const t = lastMs;
  r[0] = (t / 2 ** 40) & 0xff; r[1] = (t / 2 ** 32) & 0xff; r[2] = (t / 2 ** 24) & 0xff;
  r[3] = (t / 2 ** 16) & 0xff; r[4] = (t / 2 ** 8) & 0xff; r[5] = t & 0xff;
  r[6] = 0x70 | ((seq >> 8) & 0x0f); r[7] = seq & 0xff; r[8] = (r[8] & 0x3f) | 0x80;
  const h = Array.from(r, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
export const uuidv7Time = (id: string): number => parseInt(id.replace(/-/g, '').slice(0, 12), 16);
