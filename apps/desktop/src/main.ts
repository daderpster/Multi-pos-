import { BrowserWindow, Menu, Tray, app, clipboard, dialog, nativeImage, safeStorage, session, shell, utilityProcess, type MenuItemConstructorOptions, type UtilityProcess } from 'electron';
import updaterPkg from 'electron-updater';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extraEnv, freePort, installedAs, isFree, readJson, writeSafe, type Config } from './data.js';
import { checkSource, installerFolder, serveFolder } from './updates.js';

const { autoUpdater } = updaterPkg; const NAME = app.isPackaged ? app.getName() : 'POS Platform'; /* a test build has its own name, so also its own data */ const here = dirname(fileURLToPath(import.meta.url));
app.setName(NAME); app.setAppUserModelId(NAME === 'POS Platform' ? 'local.posplatform.desktop' : 'local.posplatform.test'); app.setPath('userData', process.env.POS_DATA_DIR ?? join(app.getPath('appData'), NAME)); // the installer writes to this folder too
const dir = app.getPath('userData'); mkdirSync(dir, { recursive: true });
const file = (n: string) => join(dir, n); const web = app.isPackaged ? join(process.resourcesPath, 'web') : join(here, '../../web/dist'); const iconFile = app.isPackaged ? join(process.resourcesPath, 'icon.png') : join(here, '../build/icon.png');
const log = (m: string) => { const f = file('app.log'); try { if (existsSync(f) && statSync(f).size > 2e6) writeSafe(f, readFileSync(f).subarray(-5e5)); appendFileSync(f, `${new Date().toISOString()} ${m.trimEnd()}\n`); } catch { /* a full disk must not stop sales */ } };
interface Secrets { jwt: string; lease: string; app_pw: string; vendor_pw: string; pg_pw: string; agent: string; backup: string }
interface Agent { stop(): Promise<void> }

let config: Config; let secrets: Secrets; let win: BrowserWindow | null = null; let tray: Tray; let server: UtilityProcess | null = null; let agent: Agent | null = null; let quitting = false; let stopped = false; let ready = false; let paused = false; let updateReady = ''; let feed: { close: () => void } | null = null; let trayLine = 'Starting…';
const save = () => writeSafe(file('config.json'), JSON.stringify(config, null, 2)); const url = () => `http://localhost:${config.web_port}`;
const fail = (title: string, text: string) => { log(`${title}: ${text}`); if (process.env.POS_SMOKE) { console.log('POS_FAILED', text); app.exit(1); return; } dialog.showErrorBox(title, `${text}\n\nDetails: ${file('app.log')}`); };
const status = (t: string) => { log(t); if (win && !ready) void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`<title>${NAME}</title><body style="margin:0;height:100vh;display:grid;place-items:center;font:18px Segoe UI,sans-serif;background:#0b5f58;color:#fff"><div style="text-align:center"><h1>${NAME}</h1><p>${t}…</p></div>`)}`).catch(() => {}); };

/** Secrets are made on this PC and locked to this Windows account. */
function loadSecrets(): Secrets {
  const f = file('secrets.bin'); const hex = (n: number) => randomBytes(n).toString('hex'); if (existsSync(f)) { const x = JSON.parse(safeStorage.decryptString(readFileSync(f))) as Secrets; if (!x.backup) { x.backup = hex(32); keepSecrets(x); } return x; }
  if (existsSync(file('database/PG_VERSION'))) throw new Error('The key file secrets.bin is missing, so the database cannot be opened. Put it back from a backup.');
  const s: Secrets = { jwt: hex(32), lease: Buffer.from(generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64'), app_pw: hex(16), vendor_pw: hex(16), pg_pw: hex(16), agent: hex(32), backup: hex(32) };
  keepSecrets(s); return s;
}
const keepSecrets = (s: Secrets) => writeSafe(file('secrets.bin'), safeStorage.encryptString(JSON.stringify(s)));
/** What the server may ask of Windows. It asks only for requests that came from this PC. */
async function answer(ask: string, arg: any): Promise<unknown> {
  const choose = async (o: Electron.OpenDialogOptions) => { const r = win ? await dialog.showOpenDialog(win, o) : await dialog.showOpenDialog(o); return r.canceled ? null : (r.filePaths[0] ?? null); };
  if (ask === 'pickFolder') return choose({ title: 'Folder for a second copy of the backups', properties: ['openDirectory', 'createDirectory'] });
  if (ask === 'pickFile') return choose({ title: 'Choose a backup', defaultPath: existsSync(file('backups/daily')) ? file('backups/daily') : undefined, properties: ['openFile'], filters: [{ name: 'POS backup', extensions: ['posbackup'] }] });
  if (ask === 'openFolder') return shell.openPath(String(arg)); if (ask === 'info') { const { lanAddress } = await sync(); return { lan: config.lan, addresses: [...new Set([lanAddress(), hostname()])], port: config.web_port, version: app.getVersion() }; }
  if (ask === 'allowLan') { if (config.lan) return true; if (!(await askLan())) return false; config.lan = true; save(); setTimeout(() => void restart(), 800); return true; }
  if (ask === 'update') return updateState();
  if (ask === 'checkUpdate') { if (!app.isPackaged || !source()) throw new Error('Updates only work in the installed app.'); await Promise.race([check(), new Promise((r) => setTimeout(r, 8000))]); return updateState(); }
  if (ask === 'installUpdate') { if (!updateReady || quitting) return false; setTimeout(() => void install().catch((e: Error) => fail('The update could not be installed', e.message)), 700); return true; } // the page gets its answer first
  if (ask === 'restored') { secrets = { ...secrets, jwt: arg.jwt, lease: arg.lease, backup: arg.backup_key }; keepSecrets(secrets); log('A backup was put back. Starting again.'); setTimeout(() => void restart().then(() => win?.loadURL(url())), 1200); return true; }
  throw new Error(`Unknown request: ${ask}`);
}
function startServer() {
  return new Promise<void>((ok, no) => {
    const { NODE_OPTIONS: _n, ...base } = process.env;
    const env = { ...base, ...extraEnv(file('server.env')), NODE_ENV: 'desktop', API_HOST: config.lan ? '0.0.0.0' : '127.0.0.1', API_PORT: String(config.web_port), WEB_ORIGIN: url(), DB_MODE: 'embedded', DATABASE_ADMIN_URL: `postgres://postgres:${secrets.pg_pw}@127.0.0.1:${config.db_port}/pos`, APP_DB_PASSWORD: secrets.app_pw, VENDOR_DB_PASSWORD: secrets.vendor_pw, JWT_SECRET: secrets.jwt, LEASE_PRIVATE_KEY_B64: secrets.lease, REDIS_URL: '', PG_DIR: file('database'), POS_WEB_DIR: web, POS_SAMPLE: config.sample ? '1' : '0', POS_BACKUP_DIR: file('backups'), POS_BACKUP_KEY: secrets.backup, POS_EDITION: installedAs(file('edition.txt')), POS_BACKUP_FROM: config.last_version && config.last_version !== app.getVersion() ? config.last_version : '' } as Record<string, string>;
    const p = utilityProcess.fork(join(here, 'server.js'), [], { env, stdio: 'pipe', serviceName: 'POS server' }); server = p; let up = false;
    p.stdout?.on('data', (d) => log(String(d))); p.stderr?.on('data', (d) => log(String(d)));
    p.on('message', (m: { step: string; message?: string; ask?: string; id?: number; arg?: unknown }) => { if (m.ask) { void answer(m.ask, m.arg).then((value) => p.postMessage({ id: m.id, value }), (e: Error) => p.postMessage({ id: m.id, error: e.message })); return; } if (m.step === 'ready') { up = true; ok(); } else if (m.step === 'failed') no(new Error(m.message)); else if (m.step !== 'stopped') status(m.step); });
    p.on('exit', (code) => { if (server === p) server = null; if (!up) return no(new Error('The server stopped while starting.')); if (!quitting && !paused) { log(`Server ended with code ${code}. Starting it again.`); setTimeout(() => void startServer().then(refresh, (e: Error) => fail('The server stopped', e.message)), 2000); } });
  });
}
const stopServer = () => new Promise<void>((ok) => { const p = server; if (!p) return ok(); const t = setTimeout(() => { log('The server did not stop in time.'); p.kill(); ok(); }, 40_000); p.once('exit', () => { clearTimeout(t); ok(); }); p.postMessage('stop'); });
async function stopAll() { quitting = true; feed?.close(); await agent?.stop().catch(() => {}); agent = null; await stopServer(); stopped = true; }

/* ---- updates ---- */
const source = () => config.update_source ?? process.env.POS_UPDATE_SOURCE ?? readJson<{ update_url?: string }>(join(here, 'release.json'))?.update_url ?? installerFolder(file('update-source.txt'));
let checking = false; let percent: number | null = null; let lastCheck: { at: string; error: string } | null = null; let asked = false;
/** For the page: it shows an "Update ready" button, so nobody has to find the icon beside the clock. */
const updateState = () => ({ version: app.getVersion(), ready: updateReady, checking, percent, last: lastCheck });
/** Looks every 15 minutes. By itself it only downloads: a window in the middle of a sale would be in the way. */
async function check(manual = false) {
  if (checking || quitting) return; if (updateReady) { if (manual) await offer(); return; } asked = manual; const from = source(); const tell = (message: string, detail = '') => { if (manual) void dialog.showMessageBox({ type: 'info', title: NAME, message, detail }); };
  if (!app.isPackaged) return tell('Updates only work in the installed app.'); if (!from) return tell('No update source is set.', 'Choose Updates, Choose update folder.');
  if (!/^https?:/.test(from) && !existsSync(join(from, 'latest.yml'))) return tell('No updates found.', `There is no update file in:\n${from}`);
  checking = true; percent = null; let busy = false; let error = '';
  try {
    let address = from; feed?.close(); feed = null; if (!/^https?:/.test(from)) { const f = await serveFolder(from); feed = f; address = f.url; }
    autoUpdater.disableDifferentialDownload = !!feed; /* small downloads only matter over the internet */ autoUpdater.setFeedURL({ provider: 'generic', url: address }); const r = await autoUpdater.checkForUpdates(); busy = !!r?.isUpdateAvailable;
    if (!busy) tell('You have the latest version.', `Version ${app.getVersion()}`); else { tell(`Version ${r!.updateInfo.version} is downloading.`, 'You can keep working.'); await r!.downloadPromise; }
  } catch (e) { error = (e as Error).message.split('\n')[0].slice(0, 200); log(`Update check failed: ${(e as Error).message}`); tell('The update check did not work.', (e as Error).message); } finally { checking = false; percent = null; lastCheck = { at: new Date().toISOString(), error }; }
}
async function offer() { if (process.env.POS_AUTO_INSTALL) return install(); const r = await dialog.showMessageBox({ type: 'info', title: NAME, message: `Version ${updateReady} is ready to install.`, detail: 'The app closes for about a minute. Finish the sale you are working on first. Your data is copied before anything changes.', buttons: ['Restart and update', 'Later'], defaultId: 1, cancelId: 1 }); if (r.response === 0) await install(); }
/** Everything is closed first: Windows cannot replace files that the database still has open. */
async function install() { log(`Installing ${updateReady}`); await stopAll(); autoUpdater.quitAndInstall(true, true); }
autoUpdater.disableWebInstaller = true; autoUpdater.autoDownload = true; autoUpdater.autoInstallOnAppQuit = true; autoUpdater.logger = { info: (m: unknown) => log(String(m)), warn: (m: unknown) => log(String(m)), error: (m: unknown) => log(String(m)) };
autoUpdater.on('error', () => {}); autoUpdater.on('download-progress', (p) => { percent = Math.floor(p.percent); }); autoUpdater.on('update-downloaded', (i) => { updateReady = i.version; refresh(); if (asked || process.env.POS_AUTO_INSTALL) void offer(); });

/* ---- window and menu ---- */
function openWindow() {
  if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); return; }
  win = new BrowserWindow({ width: 1366, height: 860, minWidth: 380, minHeight: 600, title: NAME, icon: iconFile, backgroundColor: '#0b5f58', autoHideMenuBar: true, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
  const mine = (u: string) => { try { return new URL(u).origin === url(); } catch { return false; } };
  win.webContents.setWindowOpenHandler(({ url: u }) => { if (mine(u)) return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, icon: iconFile } }; if (/^https:/.test(u)) void shell.openExternal(u); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, u) => { if (!mine(u)) { e.preventDefault(); if (/^https:/.test(u)) void shell.openExternal(u); } }); win.on('closed', () => { win = null; }); if (ready) void win.loadURL(url()).catch((e: Error) => log(e.message));
}
/** Lets our own pages read the one scale that was chosen. Windows names each cable, so it is found again after a restart. */
function allowScale() {
  const s = session.defaultSession; const mine = (o: string) => { try { return new URL(o).origin === url(); } catch { return false; } }; const cable = (d: any): string => String(d?.deviceInstanceId ?? d?.device_instance_id ?? d?.portName ?? d?.name ?? '');
  s.setPermissionCheckHandler((_w, permission, origin) => (permission as string) !== 'serial' || mine(origin)); s.setDevicePermissionHandler((d) => d.deviceType === 'serial' && mine(d.origin) && !!config.scale && cable(d.device) === config.scale);
  s.on('select-serial-port', (e, ports, _w, done) => { e.preventDefault(); void (async () => { if (!ports.length) return done(''); const names = ports.slice(0, 8).map((p) => [p.displayName, p.portName].filter(Boolean).join(', ') || p.portId); const o = { type: 'question' as const, title: NAME, message: 'Which one is the scale?', buttons: [...names, 'Cancel'], cancelId: names.length, noLink: true }; const { response } = win ? await dialog.showMessageBox(win, o) : await dialog.showMessageBox(o); const p = ports[response]; if (!p || response >= names.length) return done(''); config.scale = cable(p); save(); done(p.portId); })().catch((x: Error) => { log(x.message); done(''); }); });
}
const askLan = async () => { const r = await dialog.showMessageBox({ type: 'warning', title: NAME, message: 'Let other devices on this network connect?', detail: 'This is needed for a kitchen screen, a tablet, table ordering or another store that sends its reports here. The connection is not encrypted, and anyone on the network can try to sign in, so change the sample passwords first and do not use it on public Wi-Fi. Windows may ask to allow it through the firewall.', buttons: ['Allow', 'Cancel'], defaultId: 1, cancelId: 1 }); return r.response === 0; };
async function setLan(on: boolean) {
  if (on && !(await askLan())) return refresh();
  config.lan = on; save(); await restart(); if (on) { const { lanAddress } = await sync(); const a = `http://${lanAddress()}:${config.web_port}`; clipboard.writeText(a); void dialog.showMessageBox({ title: NAME, message: `Other devices can now open ${a}`, detail: 'The address is copied.' }); }
}
const sync = (): Promise<any> => import(`@pos/tray-agent/dist/${'sync.js'}`); const restart = async () => { paused = true; await stopServer(); try { await startServer(); } catch (e) { fail('The server did not start', (e as Error).message); } paused = false; refresh(); };
async function setPaused(on: boolean) { if (on) { paused = true; await stopServer(); refresh(); void dialog.showMessageBox({ title: NAME, message: 'The server is stopped, as if the internet were down.', detail: 'A register paired in Settings, Printers and this PC keeps selling. Turn this off again to upload its sales.' }); } else await restart(); }
async function pickFolder() { const r = await dialog.showOpenDialog({ title: 'Folder with POS updates', properties: ['openDirectory'] }); if (r.canceled || !r.filePaths[0]) return; config.update_source = checkSource(r.filePaths[0]); save(); refresh(); await check(true); }
function refresh() {
  if (!tray) return; const from = source();
  const items: MenuItemConstructorOptions[] = [{ label: `${NAME} ${app.getVersion()}`, enabled: false }, { label: trayLine, enabled: false }, { type: 'separator' }, { label: 'Open', click: openWindow }, { label: 'Open in browser', enabled: ready && !paused, click: () => void shell.openExternal(url()) }, { type: 'separator' },
    { label: updateReady ? `Install version ${updateReady}` : 'Check for updates', click: () => void check(true) }, { label: 'Choose update folder…', click: () => void pickFolder() }, { label: from ? `Updates from: ${from}` : 'No update source set', enabled: false }, { type: 'separator' },
    { label: 'Test offline selling (stop the server)', type: 'checkbox', checked: paused, enabled: ready, click: (i) => void setPaused(i.checked) }, { label: 'Allow other devices on this network', type: 'checkbox', checked: config.lan, enabled: ready && !paused, click: (i) => void setLan(i.checked) }, { label: 'Start with Windows', type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin, click: (i) => app.setLoginItemSettings({ openAtLogin: i.checked }) }, { label: 'Open data folder', click: () => void shell.openPath(dir) }, { type: 'separator' }, { label: 'Quit', click: () => app.quit() }];
  tray.setToolTip(`${NAME}: ${trayLine}`); tray.setContextMenu(Menu.buildFromTemplate(items)); Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: 'App', submenu: items }, { role: 'editMenu' }, { label: 'View', submenu: [{ role: 'reload' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'togglefullscreen' }] }]));
}

async function start() {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows data protection is not available, so data cannot be stored safely.');
  const cfg = readJson<Config>(file('config.json')); config = cfg ?? { web_port: await freePort(Number(process.env.POS_WEB_PORT ?? 4780)), db_port: await freePort(Number(process.env.POS_DB_PORT ?? 55480)), lan: false, sample: true }; secrets = loadSecrets(); if (!cfg) save(); allowScale();
  tray = new Tray(nativeImage.createFromPath(iconFile).resize({ width: 16, height: 16 })); tray.on('double-click', openWindow); refresh(); openWindow(); status('Starting');
  for (const [n, p] of [['web', config.web_port], ['database', config.db_port]] as const) if (!(await isFree(p)) && !(n === 'database' && existsSync(file('database/postmaster.pid')))) throw new Error(`Another program is using port ${p}, which the ${n} server needs. Close it and start again.`);
  await startServer(); config.last_version = app.getVersion(); save(); ready = true;
  const { startAgent } = await import(`@pos/tray-agent/dist/${'server.js'}`); let last = '';
  agent = await startAgent({ file: file('agent.db'), key: secrets.agent, apiUrl: `http://127.0.0.1:${config.web_port}`, origins: [url()], port: Number(process.env.TRAY_PORT ?? 8443), hubPort: Number(process.env.TRAY_HUB_PORT ?? 8444), onStatus: (s: any) => { const t = !s.paired ? 'Running. Offline selling is not set up on this PC' : !s.lease.ok ? 'Offline licence ended' : `${s.online ? 'Online' : 'Offline, selling locally'}. ${s.outbox.pending} sale(s) waiting to upload`; if (t !== last) { last = t; trayLine = t; refresh(); } } }).catch((e: Error) => { trayLine = 'Running without offline selling'; fail('Offline selling and printing are off', /EADDRINUSE/.test(e.message) ? 'Port 8443 or 8444 is already used by another program.' : e.message); return null; });
  refresh(); if (win) { await win.loadURL(url()); } log(`Ready, version ${app.getVersion()}`); console.log('POS_READY', app.getVersion(), url());
  setTimeout(() => void check(), 15_000 * (process.env.POS_AUTO_INSTALL ? 0 : 1)); setInterval(() => void check(), 15 * 60_000);
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', openWindow); app.on('window-all-closed', () => {}); // keeps running beside the clock, so other registers stay connected
  app.on('before-quit', (e) => { if (stopped) return; e.preventDefault(); if (quitting) return; void stopAll().finally(() => app.quit()); });
  void app.whenReady().then(start).catch(async (e: Error) => { fail(`${NAME} could not start`, e.message); await stopAll(); app.exit(1); });
}
