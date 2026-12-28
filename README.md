# POS Platform

Multi-tenant point of sale for shops, restaurants and quick service. One API, one web app, and a Windows tray agent that keeps registers selling without internet.

## Install

Everything is on the [latest release](https://github.com/daderpster/Multi-pos-/releases/latest) page.

1. **Store PC (Windows 10 or 11):** download `POS-Platform-Setup-<version>.exe` and run it. It is not code-signed yet, so Windows may warn: choose *More info*, *Run anyway*. The installer asks whether the PC is for a shop or a restaurant.
2. **Android phone:** on the store PC open Setup, Phone app, *Get the app* and scan the code. Or download [POS-Phone.apk](https://github.com/daderpster/Multi-pos-/releases/latest/download/POS-Phone.apk) on the phone. Then connect it under Setup, Phone app. The phone must be on the same network as the PC.

New versions of the PC app are offered by the app itself.

## What is in here

| Folder | What it is |
|---|---|
| `apps/api` | Fastify API, PostgreSQL 16 with forced row-level security, Socket.IO |
| `apps/web` | React app: vendor portal, back office, register, kitchen display, customer display, table ordering |
| `apps/tray-agent` | Electron tray app: encrypted offline store, sale upload queue, LAN hub, receipt printing |
| `apps/desktop` | Windows app that bundles all of the above and updates itself |
| `packages/shared` | Money, tax, permissions, schemas, receipts and the assistant's rulebook, used by all three |

## Start

Needs Node 22 or newer and pnpm 9. Docker is not required.

```bash
pnpm install
pnpm setup        # creates .env with fresh secrets
pnpm build
pnpm dev          # PostgreSQL 16, migrations, demo data, API and web app
```

Open http://localhost:5173. To use Docker or a managed database, set `DB_MODE=external` and `DATABASE_ADMIN_URL` in `.env`, then `docker compose up -d`.

For offline selling, run `pnpm tray` on the register PC, then in the web app open Settings, Printers and this PC, Pair this PC. Printing works without pairing.

## Demo sign-ins

For local use only. Remove these accounts before going live.

| Who | Email | Password | PIN |
|---|---|---|---|
| Platform owner | vendor@posplatform.local | VendorAdmin123! | |
| Shop owner | admin@islanddutyfree.local | IslandAdmin123! | 9001 |
| Shop manager | manager@islanddutyfree.local | IslandManager123! | 2001 |
| Shop supervisor | supervisor@islanddutyfree.local | IslandSuper123! | 3001 |
| Shop cashier | cashier@islanddutyfree.local | IslandCashier123! | 1001 |
| Restaurant owner | admin@harborbistro.local | HarborAdmin123! | 9002 |
| Restaurant manager | manager@harborbistro.local | HarborManager123! | 2002 |
| Restaurant supervisor | supervisor@harborbistro.local | HarborSuper123! | 3002 |
| Waiter | waiter@harborbistro.local | HarborWaiter123! | 1002 |

## Finding your way

Signing in opens the **register**. The **menu column** on the left has every page, grouped into sections that fold open: Sell, Cash drawer, Reporting, Money, Products, Stock, Customers, Setup and Help. People see only the sections their role allows.

- The arrow at the top shrinks the column to icons. The two arrows at the bottom move it to the other side. Both are remembered.
- **+ Add product** and **Edit products**, above the items, are for people who may manage products.
- **Custom amount** sells something that is not in the product list: an amount, and a name for the receipt. Turn it off per location under Setup, Settings, Register rules.
- **Your own payment methods**: Setup, Settings, Payment methods. They show beside cash and card, on receipts and in reports.
- **Photos**: add one in the product form, on the register or under Products. **View photo** shows it large. It is made small in the browser and also shows offline.
- **Supplier invoices**, under Stock: upload the PDF, CSV or Excel file your supplier sent, or a scan or photo of the paper. Photos are read on this PC and sent nowhere. Lines are matched to your products, the rest become new products, and after counting everything goes into stock with a purchase order. Hand-made matches and column choices are remembered per supplier.
- **Supplier bills**, under Money: what you owe each supplier, what is due within 7 days and what is late. Receiving a supplier invoice adds its bill. Payments are written down here; no money is moved.
- **Expenses and profit**, under Money: enter rent, wages and electricity, once or repeating, and see what is left each month.
- **Expiry dates**, under Stock: give stock a date when it comes in. The list shows what goes bad soonest, and can discount it or write it off.
- **What to order**, under Stock: what runs out before a new delivery can arrive, from how fast it sells. One order per supplier, to print, email or send by WhatsApp.
- **Slow stock**, under Stock: what has not sold for 30 days or longer, the money tied up in it, and one discount for what you choose.
- **Recipes**, under Products, in the restaurant version: what each dish is made of. A sale takes the ingredients out of stock and records what the plate really cost.
- **Hours and pay**, under Money: hours from *Clock in or out*, corrections, and pay per person.
- **Reservations**, under Sell, in the restaurant version: bookings per day and a waiting list, shown on the floor plan.
- **Labels**, under Products: choose the printer, drag a label together on screen for each label size, with the price in every currency of the store, and print a test. The picture is exactly what is printed.
- **Receipts**, under Settings: receipts have a paper size, header and footer, with an example beside them.
- **Quotes**, under Sell: save what is on the register as a quote, print or send it, and sell it later at the quoted prices.
- **Count with a phone**, under Stock: scan the code on the screen with any phone on the same Wi-Fi and count with its camera. Differences are checked before they are used.
- **Daily summary**, under Setup, Settings, Email: one email each evening with sales, cash differences, low stock and bills.
- **PINs are off** until a store turns them on, in the setup wizard or under Setup, Settings, Register rules, *Who uses the register*. With PINs on, **Lock** hands the register to the next person, and the PIN screen also offers *Sign in with a password*. The sample stores' PINs are in the table above.

The first time the Windows app opens, it asks you to **create your store**. The sample businesses are one click away underneath. The *platform owner* login manages client businesses and has no register. In the Windows app it works only on that PC, not from the network.

## Windows app and updates

`releases/POS-Platform-Setup-<version>.exe` installs everything on one PC: database, server, web app and offline agent. It needs no admin rights and no other software.

```bash
pnpm release          # builds the next version into releases/
pnpm release 1.2.0    # or a version you choose
pnpm test:desktop     # uses the installed app like a cashier, with throwaway data
```

- **Where updates come from:** the latest GitHub release. `pnpm publish:github` puts the newest build there (it uses the sign-in git already has). Without internet, right-click the icon beside the clock and choose an update folder.
- **Another web address:** build with `POS_UPDATE_URL=https://...` and upload the contents of `releases/` there.
- **When:** at start and every 15 minutes. New versions download by themselves, then an **Update ready** button appears in the menu of the app on that PC. It asks before it restarts. Without pressing it, the update installs when you quit. Settings, Printers and this PC shows the version and can check right away.
- **Data:** `%APPDATA%\POS Platform`. It is backed up before each update and is not removed by uninstalling. The database opens only for the Windows account that created it.
- **Keys:** put `ANTHROPIC_API_KEY=...` or the Stripe keys in a `server.env` file in that folder, then restart the app.
- **Retail or restaurant:** the installer asks what the PC is for, and the app has only that version. For a silent install add `/S /EDITION=retail` or `/EDITION=restaurant`.
- **Several stores:** link the PCs under Reporting, All stores on the main PC and Setup, Settings, Link stores on the others.
- **Phone app** (Android), under Setup: count, look up products, receive invoices, see sales and approvals, on the store's own network. The screens are in `apps/web/src/phone`, the Android project in `apps/phone`.
- **Import:** Products, Import takes products (with sizes) and customers from a CSV or Excel file.
- **Start for real:** Setup, Settings, Backup and recovery clears the practice sales once and keeps products, staff and settings. A backup is made first.
- **Backups:** made daily in `backups\daily`. Choose a second folder under Setup, Settings, Backup and recovery. On a new PC, put one back from the first screen.
- The installer is not code-signed, so Windows shows a warning. Buy a certificate before giving it to customers.

## Assistant

It works without any account: answers come from the rulebook in `packages/shared`, limited to what the person asking may see. To have Claude answer in its own words, sign in on the API machine and restart the API:

```bash
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
```

With the sign-in, also set `ASSISTANT_LOGIN=true` in `.env`. The default model needs 30-day data retention on the Anthropic organization.

## Commands

| Command | Does |
|---|---|
| `pnpm test` | Unit and integration tests. The API tests start their own PostgreSQL |
| `pnpm test:e2e` | Drives the built app in installed Chrome. Run `pnpm build` first |
| `pnpm db:migrate`, `pnpm db:seed` | Both are safe to run again |
| `pnpm --filter @pos/tray-agent package` | Builds the Windows installer |

See [ARCHITECTURE.md](ARCHITECTURE.md) for the specification and [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md) for how it was built.

The phone app is built by `scripts/phone.mjs` as part of a release (needs Android Studio). It is signed with the key in `.keys`, which is not in git: keep a copy, because phones refuse an update signed with another key.
