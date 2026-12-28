import type { FastifyRequest } from 'fastify';
import { forbidden } from './errors.js';

export interface PcInfo { lan: boolean; addresses: string[]; port: number; version: string }
/** `ready` is the version that is downloaded and waits to be installed. */
export interface UpdateState { version: string; ready: string; checking: boolean; percent: number | null; last: { at: string; error: string } | null }
/** What only the Windows app can do. The hosted service has none of it. */
export interface Desktop {
  pickFolder(): Promise<string | null>; pickFile(): Promise<string | null>; openFolder(path: string): Promise<void>; info(): Promise<PcInfo>; allowLan(): Promise<boolean>;
  update(): Promise<UpdateState>; checkUpdate(): Promise<UpdateState>; installUpdate(): Promise<boolean>;
  /** After a restore: keep the secrets that belong to the restored data, then start again. */
  restored(s: { jwt: string; lease: string; backup_key: string }): Promise<void>;
}
let bridge: Desktop | null = null;
export const setDesktop = (d: Desktop | null) => { bridge = d; };
export const desktop = () => bridge;
export const isThisPc = (req: FastifyRequest) => /^(::1|(::ffff:)?127\.)/.test(req.ip) && /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? '');
/** For anything that opens a window or reads a file here. Never open to other devices or websites. */
export function onThisPc(req: FastifyRequest): Desktop {
  if (!bridge) throw forbidden('DESKTOP_ONLY', 'This works only in the Windows app.');
  if (!isThisPc(req)) throw forbidden('THIS_PC_ONLY', 'Do this on the PC where the app is installed.'); return bridge;
}
