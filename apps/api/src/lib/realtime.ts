import { createAdapter } from '@socket.io/redis-adapter';
import { Redis } from 'ioredis';
import type { Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import { env, ORIGINS } from './env.js';
import { authenticate } from '../services/auth.js';

let io: Server | null = null;
export const redis = env.REDIS_URL ? new Redis(env.REDIS_URL, { maxRetriesPerRequest: 2, lazyConnect: false }) : null;
redis?.on('error', (e) => console.error('redis', e.message));

export function startRealtime(server: HttpServer) {
  io = new Server(server, { path: '/ws', cors: { origin: ORIGINS }, maxHttpBufferSize: 64 * 1024 });
  if (redis) io.adapter(createAdapter(redis, redis.duplicate()));
  io.use(async (socket, next) => {
    try {
      const auth = await authenticate(String(socket.handshake.auth?.token ?? ''));
      await socket.join(auth.kind === 'vendor' ? 'vendor' : [`t:${auth.tenant.id}`, `u:${auth.user.id}`]);
      if (auth.kind === 'tenant') {
        if (auth.permissions.can_manage_settings || auth.permissions.can_approve_24h_recount || auth.permissions.can_void_ticket) await socket.join(`mgr:${auth.tenant.id}`);
        // The customer display mirrors one register. It is relayed by the server so it also works on a second device.
        socket.on('cfd', (m: { register_id?: string; cart?: unknown }) => { if (typeof m?.register_id === 'string') socket.to(`t:${auth.tenant.id}`).emit('cfd', m); });
      }
      next();
    } catch { next(new Error('unauthorized')); }
  });
  return io;
}
export const emitTenant = (tenantId: string, event: string, data: unknown) => { io?.to(`t:${tenantId}`).emit(event, data); };
export const emitManagers = (tenantId: string, event: string, data: unknown) => { io?.to(`mgr:${tenantId}`).emit(event, data); };
export const emitVendor = (event: string, data: unknown) => { io?.to('vendor').emit(event, data); };
export const kickTenant = (tenantId: string, reason: string) => { io?.to(`t:${tenantId}`).emit('account', { status: reason }); io?.in(`t:${tenantId}`).disconnectSockets(true); };
export const stopRealtime = async () => { await io?.close(); io = null; redis?.disconnect(); };
