import { useEffect, useRef } from 'react';
import { io, type Socket } from 'socket.io-client';
import { refresh, server, tokens } from './api';
let socket: Socket | null = null; const subs = new Map<string, Set<(d: any) => void>>();
/** True while this window starts the store for real, so it can finish its own message first. */
export const starting = { here: false };
export function connect() { disconnect(); socket = io(server.url || undefined, { path: '/ws', auth: (cb) => cb({ token: tokens.active() ?? '' }), transports: ['websocket', 'polling'] }); socket.onAny((e: string, d: unknown) => { for (const f of subs.get(e) ?? []) f(d); }); socket.on('fresh', () => { if (!starting.here) location.assign('/'); }); socket.on('connect_error', (e) => { if (e.message === 'unauthorized' && !tokens.active()) void refresh().catch(() => {}); }); }
export function disconnect() { socket?.removeAllListeners(); socket?.disconnect(); socket = null; }
export const send = (e: string, d: unknown) => { socket?.emit(e, d); };
export function useLive(events: string | string[], fn: (d: any) => void) {
  const ref = useRef(fn); ref.current = fn; const key = [events].flat().join();
  useEffect(() => { const f = (d: any) => ref.current(d); const es = key.split(','); for (const e of es) subs.set(e, (subs.get(e) ?? new Set()).add(f)); return () => { for (const e of es) subs.get(e)?.delete(f); }; }, [key]);
}
