import { defineConfig } from 'vitest/config';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
// Fixed for the run, shared by every worker. Nothing here touches the developer's own database or .env secrets.
const key = Buffer.from(generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64');
const env = { NODE_ENV: 'test', DATABASE_ADMIN_URL: 'postgres://postgres:postgres@127.0.0.1:55432/pos_test', APP_DB_PASSWORD: 'test-app-password', VENDOR_DB_PASSWORD: 'test-vendor-password', JWT_SECRET: randomBytes(32).toString('hex'), LEASE_PRIVATE_KEY_B64: key, REDIS_URL: '', ANTHROPIC_API_KEY: '', STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: 'whsec_test_secret' };
Object.assign(process.env, env);
export default defineConfig({ test: { env, globalSetup: './test/global.ts', include: ['test/**/*.test.ts'], testTimeout: 30_000, hookTimeout: 60_000, maxWorkers: 4 } });
