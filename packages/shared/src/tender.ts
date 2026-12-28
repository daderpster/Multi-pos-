/** A store's own way to be paid, such as Zelle or a bank transfer. The name is kept in every payment (`own:Zelle`), so past receipts and reports stay right after it is removed. */
export interface OwnMethod { name: string; ask_reference: boolean }
const OWN = 'own:'; const BUILT_IN = ['cash', 'card', 'store credit', 'gift card', 'loyalty', 'house account', 'room charge', 'exchange'];
export const OWN_METHOD = /^own:[^\p{C}]{1,30}$/u;
export const isOwn = (method: string): boolean => method.startsWith(OWN);
export const ownKey = (name: string): string => OWN + name;
/** The name of a payment as people read it. */
export const methodName = (method: string): string => (isOwn(method) ? method.slice(OWN.length) : method.replace(/_/g, ' '));
export const findOwn = (list: OwnMethod[] | undefined, method: string): OwnMethod | undefined => list?.find((m) => ownKey(m.name) === method);
/** Why a list of own methods cannot be used, or nothing. */
export function ownProblem(list: OwnMethod[]): string | null { const seen = new Set(BUILT_IN); for (const m of list) { const k = m.name.trim().toLowerCase(); if (seen.has(k)) return `There is already a payment method called ${m.name}.`; seen.add(k); } return null; }
