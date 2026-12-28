import { config } from 'dotenv';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

export const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
if (existsSync(`${ROOT}.env`)) config({ path: `${ROOT}.env`, quiet: true });
const opt = z.string().optional().transform((v) => v || undefined);
const parsed = z.object({
  NODE_ENV: z.string().default('development'), API_HOST: z.string().default('127.0.0.1'), API_PORT: z.coerce.number().default(4000), WEB_ORIGIN: z.string().default('http://localhost:5173'),
  DATABASE_ADMIN_URL: z.string().default('postgres://postgres:postgres@127.0.0.1:5432/pos'), APP_DB_PASSWORD: z.string().min(8), VENDOR_DB_PASSWORD: z.string().min(8), DB_MODE: z.enum(['embedded', 'external']).default('embedded'),
  REDIS_URL: opt, JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters. Run: pnpm setup'), LEASE_PRIVATE_KEY_B64: z.string().min(20, 'LEASE_PRIVATE_KEY_B64 is missing. Run: pnpm setup'),
  STRIPE_SECRET_KEY: opt, STRIPE_WEBHOOK_SECRET: opt, ANTHROPIC_API_KEY: opt, ASSISTANT_LOGIN: z.enum(['true', 'false', '']).default('false'), ASSISTANT_MODEL: z.string().default('claude-opus-5-6'),
}).safeParse(process.env);
if (!parsed.success) throw new Error(`Invalid environment:\n${parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')}`);
export const env = parsed.data;
export function roleUrl(role: 'pos_app' | 'pos_vendor'): string {
  const u = new URL(env.DATABASE_ADMIN_URL);
  u.username = role; u.password = encodeURIComponent(role === 'pos_app' ? env.APP_DB_PASSWORD : env.VENDOR_DB_PASSWORD);
  return u.toString();
}
/** The website itself, and the phone app: its pages live inside the phone, which calls that "localhost". It gets no cookies, only what its own key opens. */
export const ORIGINS = [env.WEB_ORIGIN, 'http://localhost', 'capacitor://localhost'];
