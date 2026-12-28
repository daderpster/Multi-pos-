import { Menu, Tray, app, dialog, nativeImage, safeStorage, shell } from 'electron';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startAgent, type AgentStatus } from '../server.js';

interface Config { api_url: string; web_url: string }
if (!app.requestSingleInstanceLock()) app.quit();
else void app.whenReady().then(async () => {
  const dir = app.getPath('userData'); mkdirSync(dir, { recursive: true }); const cf = join(dir, 'config.json'); if (!existsSync(cf)) writeFileSync(cf, JSON.stringify({ api_url: process.env.POS_API_URL ?? 'http://127.0.0.1:4000', web_url: process.env.POS_WEB_URL ?? 'http://localhost:5173' } satisfies Config, null, 2)); const config = JSON.parse(readFileSync(cf, 'utf8')) as Config;
  if (!safeStorage.isEncryptionAvailable()) { dialog.showErrorBox('POS Tray Agent', 'Windows data protection is not available, so sales cannot be stored safely.'); app.quit(); return; }
  /* DPAPI ties the key to this Windows account: a copied database cannot be opened on another PC. */
  const kf = join(dir, 'store.key'); if (!existsSync(kf)) writeFileSync(kf, safeStorage.encryptString(randomBytes(32).toString('hex'))); const key = safeStorage.decryptString(readFileSync(kf));
  const icon = (color: [number, number, number]) => { const n = 16; const b = Buffer.alloc(n * n * 4); for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if ((x - 7.5) ** 2 + (y - 7.5) ** 2 < 49) b.set([color[2], color[1], color[0], 255], (y * n + x) * 4); return nativeImage.createFromBitmap(b, { width: n, height: n }); };
  const tray = new Tray(icon([120, 120, 120])); let last = '';
  const draw = (s: AgentStatus) => {
    const mode = !s.paired ? 'Not paired' : !s.lease.ok ? 'Locked' : s.online ? 'Online' : 'Offline, selling locally'; const k = JSON.stringify([mode, s.outbox, s.hub, s.register]); if (k === last) return; last = k; tray.setImage(icon(!s.paired ? [120, 120, 120] : !s.lease.ok ? [200, 40, 40] : s.online ? [22, 140, 90] : [217, 140, 20])); tray.setToolTip(`POS Tray Agent: ${mode}`);
    tray.setContextMenu(Menu.buildFromTemplate([{ label: s.register ? `${s.business} · ${s.register.name}` : 'Not paired yet', enabled: false }, { label: mode, enabled: false }, { label: `${s.outbox.pending} sale(s) waiting to upload`, enabled: false }, ...(s.hub.is_hub ? [{ label: `LAN hub at ${s.hub.address}`, enabled: false }] : []), { type: 'separator' }, { label: 'Open register', click: () => void shell.openExternal(config.web_url) }, { label: 'Sync now', click: () => void agent.sync.run() }, { label: 'Start with Windows', type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin, click: (i) => app.setLoginItemSettings({ openAtLogin: i.checked }) }, { type: 'separator' }, { label: 'Quit', click: () => app.quit() }]));
  };
  const agent = await startAgent({ file: join(dir, 'agent.db'), key, apiUrl: config.api_url, origins: [new URL(config.web_url).origin], port: Number(process.env.TRAY_PORT ?? 8443), hubPort: Number(process.env.TRAY_HUB_PORT ?? 8444), onStatus: draw }).catch((e: Error) => { dialog.showErrorBox('POS Tray Agent', /EADDRINUSE/.test(e.message) ? 'Port 8443 is already in use by another program.' : e.message); app.exit(1); throw e; });
  draw(agent.status()); console.log('TRAY_READY', JSON.stringify({ paired: agent.status().paired })); if (process.env.TRAY_SMOKE) setTimeout(() => app.quit(), 500);
  let done = false; app.on('before-quit', (e) => { if (done) return; e.preventDefault(); done = true; void agent.stop().finally(() => app.quit()); }); app.on('window-all-closed', () => {});
});
