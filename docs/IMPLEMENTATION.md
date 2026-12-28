# How it works

## Rules the code depends on

- **Money** is integer cents. A currency's rate is its units per 1 unit of the location's main currency.
- **Tenant isolation** is enforced by PostgreSQL. The API connects as `pos_app`, which cannot bypass row-level security, and sets the tenant per transaction. Vendor routes use a separate role.
- **Every sale id is made on the register.** Sending the same sale twice, online or from the offline queue, records it once.
- **Prices come from the server.** The register names products and quantities; a changed price or a discount over the person's limit needs a supervisor.
- **Deleting** needs `can_permanent_delete`. Without it the API answers 403 `ZERO_DELETE`, whatever the screen shows.
- **Suspending a client** blocks its API at once (402 `TENANT_SUSPENDED`) and withdraws its offline lease.

## Offline selling

1. Pairing gives the PC a device token. The agent downloads prices, stock, tax and staff PIN hashes into an encrypted SQLite file; its key is protected by Windows for that user account.
2. When the API does not answer, the register hands the same sale to the agent at `127.0.0.1:8443`.
3. The agent checks its signed lease, the PIN (a store without PINs sells as the person last signed in on that PC), stock and limits, numbers the receipt `OFF-…`, and queues the sale.
4. On reconnect the queue uploads in order. An item sold below zero raises one recount alert.

Offline: cash, card and room charge. Not offline: returns, layaways, gift cards, customer and staff discounts, tables (sold as named counter orders), training mode.

One register per location can be the LAN hub, so the others share stock and held sales while the internet is down.

## Versions, backups and linked stores

- The installer writes `edition.txt` (`retail` or `restaurant`). It fixes which modes and pages a PC has. A store that already exists wins over the file.
- A backup is one encrypted file with every table. It opens with the PC's own key or the owner's recovery code, so it also works on a new PC. Restoring first makes a safety copy.
- A linked store pushes daily figures, encrypted with the key in the link code, to the owner's main PC. Selling never waits for it.

## Offers and weights

- `applyPromotions` in `packages/shared` is the one price engine, used by the register, the server and the offline agent. Each saving stays on its own lines, so returns refund what was paid.
- An offline sale carries the offers it was sold with, and the server keeps them.
- Quantities have five decimals, so a scale label that states a price gives back exactly that price.

## Card terminals

1. A row in `card_charges` is written before the terminal is asked. Sending the same id again never charges twice.
2. The register asks for the outcome until there is one. No answer means *not known*, never *declined*.
3. A sale accepts a charge only if it is approved, unused and for the same amount and currency.
4. What was charged without a sale is listed on the dashboard.

A provider is one object in `apps/api/src/services/terminal.ts`. For a local bank's terminal, *Another terminal* talks to a small connector instead. It must answer these, with `Authorization: Bearer <key>`:

| Request | Answer |
|---|---|
| `GET /status` | 200 when ready |
| `POST /charges` `{id, amount, currency}` | `{status, card?, message?, amount?}` |
| `GET /charges/:id` | the same |
| `POST /charges/:id/cancel` | 200 |
| `POST /charges/:id/refund` `{amount}` | 200 once refunded |

`status` is `pending`, `approved`, `declined` or `cancelled`. Amounts are in hundredths. The same `id` must never charge twice.

## Before going live

- Remove the demo accounts and set new secrets.
- Serve the web app over HTTPS. Browsers may ask each register once for permission to reach the agent on the local PC.
- Set `REDIS_URL` when running more than one API process.
- Set the Stripe keys and webhook secret for automatic billing. Manual invoices work without them.
- Try each card terminal with a real card and a small amount. Stripe, Square and SumUp were tested against stand-ins that answer as their documentation says, not against real devices.
- Sign the tray agent installer, or Windows will warn about it.
