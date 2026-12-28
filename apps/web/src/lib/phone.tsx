import { useCallback } from 'react';
import { Note, attempt } from '../ui';
import { post, server } from './api';
import { useApp, useData } from './app';
/** The address a phone can open. A phone cannot open "localhost", so on a store PC this is its address on the network. */
export function usePhoneAddress(want = true) {
  const { has } = useApp(); const pc = useData<{ pc: { lan: boolean; addresses: string[]; port: number } | null }>(want ? '/pc' : null); const net = pc.data?.pc; const reload = pc.reload; const closed = !!net && !net.lan; const may = has('can_manage_settings');
  const Reach = useCallback(() => (closed ? <Note>Phones cannot reach this PC yet, so the code will not open. {may ? <button className="font-medium underline" onClick={() => void attempt(async () => { if ((await post<{ lan: boolean }>('/pc/allow-lan', {}, { timeout: 300_000 })).lan) setTimeout(() => void reload(), 9000); })}>Allow other devices</button> : 'Ask the owner to allow other devices.'}</Note> : null), [closed, may, reload]);
  return { net, /** false until the address is known, so a code that cannot work is never shown */ known: !want || !pc.loading || !!pc.data, base: net ? `http://${net.addresses[0]}:${net.port}` : server.url || location.origin, /** every address that may work, best first */ all: net ? net.addresses.map((a) => `http://${a}:${net.port}`) : [server.url || location.origin], Reach };
}
