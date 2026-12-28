import { and, eq, isNull } from 'drizzle-orm';
import nodemailer from 'nodemailer';
import type { Tx } from '../db/client.js';
import * as s from '../db/schema.js';
import { AppError } from '../lib/errors.js';
import { mayReach, reveal } from '../lib/outside.js';

type Row = typeof s.integrations.$inferSelect;
/** The store's own email account, or undefined when none is set up. */
export const mailOf = async (c: { tx: Tx }): Promise<Row | undefined> => (await c.tx.select().from(s.integrations).where(and(eq(s.integrations.kind, 'email'), isNull(s.integrations.archived_at))))[0];
/** Talks to another company, so it is called outside any database transaction. */
export async function sendMail(row: Row, m: { to: string; subject: string; text: string; html: string }) {
  const c = row.config; await mayReach(c.host); const t = nodemailer.createTransport({ host: c.host, port: c.port, secure: c.port === 465, requireTLS: !!c.user && c.port !== 465, auth: c.user ? { user: c.user, pass: reveal(row.secret) } : undefined, connectionTimeout: 15_000, greetingTimeout: 10_000, socketTimeout: 20_000, disableFileAccess: true, disableUrlAccess: true });
  try { await t.sendMail({ from: { name: c.from_name || c.from, address: c.from }, ...m }); } catch (e) { const x = e as { code?: string; responseCode?: number }; throw new AppError(502, 'MAIL_FAILED', x.code === 'EAUTH' ? 'The mail server refused the user name or password. Many providers, such as Gmail, need an app password.' : x.responseCode && x.responseCode >= 500 && x.code === 'EENVELOPE' ? 'The mail server refused that address.' : 'The mail server could not be reached. Check its name, the port and the internet connection.'); } finally { t.close(); }
}
