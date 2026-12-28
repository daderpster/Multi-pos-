// Creates .env with fresh secrets. Safe to run again: existing values are never replaced.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
const file = new URL('../.env', import.meta.url);
let text = readFileSync(existsSync(file) ? file : new URL('../.env.example', import.meta.url), 'utf8');
const fill = (key, value, placeholders) => { text = text.replace(new RegExp(`^${key}=(.*)$`, 'm'), (l, v) => (placeholders.includes(v.trim()) ? `${key}=${value}` : l)); };
const hex = (n) => randomBytes(n).toString('hex');
fill('JWT_SECRET', hex(32), ['', 'change-me']);
fill('APP_DB_PASSWORD', hex(16), ['', 'change-me-app']);
fill('VENDOR_DB_PASSWORD', hex(16), ['', 'change-me-vendor']);
fill('LEASE_PRIVATE_KEY_B64', Buffer.from(generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64'), ['']);
writeFileSync(file, text);
console.log('.env is ready.\nNext: pnpm dev   (starts PostgreSQL 16, migrates, seeds, then runs the API and web app)');
