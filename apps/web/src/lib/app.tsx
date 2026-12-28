import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { isOwn, methodName } from '@pos/shared';
import type { Edition, Lang, ModuleKey, PermissionKey, PermissionSet } from '@pos/shared';
import { ApiError, get } from './api';
import { useLive } from './live';

export interface Profile { kind: 'vendor' | 'tenant'; edition?: Edition | null; user: { id: string; name: string; email: string; language: Lang; location_ids: string[] }; role?: { id: string; name: string; is_super_admin: boolean }; permissions?: PermissionSet; tenant?: { id: string; name: string; account_status: string; modules: Partial<Record<ModuleKey, boolean>>; branding: { logo_url?: string; primary_color?: string } | null; onboarded: boolean; loyalty: any; subscription_ends_at: string } }
export interface AppState { profile: Profile; setProfile: (p: Profile) => void; locations: any[]; loc: any; setLoc: (id: string) => void; reloadLocations: () => Promise<void>; signOut: () => void; has: (p: PermissionKey) => boolean; on: (m: ModuleKey) => boolean }
/** Who may open the back office. */
export const isOffice = (has: AppState['has']) => (['can_view_reports', 'can_manage_inventory', 'can_manage_warehouse', 'can_manage_users', 'can_manage_catalog', 'can_manage_hours', 'can_manage_money'] as const).some(has);
const AppContext = createContext<{ app: AppState; depth: number } | null>(null); const live = new Map<number, AppState>();
/** Dialogs are drawn at the root, outside every provider, so they fall back to the innermost state on screen (at a register: the PIN user, not the device user). */
export const useApp = (): AppState => useContext(AppContext)?.app ?? live.get(Math.max(...live.keys()))!;
export function AppProvider({ value, children }: { value: AppState; children: ReactNode }) {
  const depth = (useContext(AppContext)?.depth ?? 0) + 1; live.set(depth, value); useEffect(() => { live.set(depth, value); return () => { live.delete(depth); }; }, [depth, value]);
  return <AppContext.Provider value={{ app: value, depth }}>{children}</AppContext.Provider>;
}

/** Loads a path, reloads on demand and on the named live events. Old answers never overwrite newer ones. */
export function useData<T = any>(path: string | null, events: string[] = []) {
  const [s, set] = useState<{ data?: T; error?: ApiError; loading: boolean }>({ loading: !!path }); const n = useRef(0);
  const reload = useCallback(async () => { if (!path) return; const id = ++n.current; set((x) => ({ ...x, loading: true })); try { const data = await get<T>(path); if (id === n.current) set({ data, loading: false }); } catch (e) { if (id === n.current) set((x) => ({ ...x, error: e as ApiError, loading: false })); } }, [path]);
  useEffect(() => { void reload(); }, [reload]); useLive(events.length ? events : 'none', () => void reload()); return { ...s, reload };
}
export const money = (c: number | null | undefined, code = '') => (c === null || c === undefined ? '' : `${c < 0 ? '-' : ''}${code ? `${code} ` : ''}${(Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
export const when = (d?: string | Date | null) => (d ? new Date(d).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');
export const day = (d?: string | Date | null) => (d ? new Date(d).toLocaleDateString(undefined, { dateStyle: 'medium' }) : '');
export const words = (s = '') => { if (isOwn(s)) return methodName(s); const x = s.replace(/_/g, ' '); return x.charAt(0).toUpperCase() + x.slice(1); };
