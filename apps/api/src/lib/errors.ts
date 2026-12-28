export class AppError extends Error {
  constructor(public status: number, public code: string, message: string, public extra: Record<string, unknown> = {}) { super(message); }
}
export const badRequest = (code: string, m: string, x?: Record<string, unknown>) => new AppError(400, code, m, x);
export const conflict = (code: string, m: string, x?: Record<string, unknown>) => new AppError(409, code, m, x);
export const forbidden = (code: string, m: string, x?: Record<string, unknown>) => new AppError(403, code, m, x);
export const notFound = (what: string) => new AppError(404, 'NOT_FOUND', `${what} was not found.`);

/** Drizzle wraps driver errors, so the SQLSTATE sits on the cause. */
export function pgError(e: unknown): { code: string; constraint?: string } | null { for (let x: any = e; x; x = x.cause) if (typeof x.code === 'string' && /^[0-9A-Z]{5}$/.test(x.code)) return x; return null; }
