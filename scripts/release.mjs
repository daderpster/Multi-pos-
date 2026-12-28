// Builds the Windows installer into releases/. Usage: pnpm release [version]   Without a version, the last number goes up by one.
// Installed copies look for updates in the newest GitHub release (put there by scripts/publish.mjs), or at POS_UPDATE_URL=https://... if that is set. A test build uses the folder its installer was run from.
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
if (process.platform !== 'win32') throw new Error('Build the Windows installer on Windows.');
const NAME = process.env.POS_TEST_NAME ?? 'POS Platform'; const TEST = NAME !== 'POS Platform'; if (TEST && !process.env.POS_RELEASE_DIR) throw new Error('A test build needs its own POS_RELEASE_DIR.'); // a test build installs beside the real one
const root = fileURLToPath(new URL('..', import.meta.url)); const desk = join(root, 'apps/desktop'); const stage = join(root, '.stage'); const out = join(root, process.env.POS_RELEASE_DIR ?? 'releases'); const pkgFile = join(desk, 'package.json'); const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
const latest = existsSync(join(out, 'latest.yml')) ? /^version: (.+)$/m.exec(readFileSync(join(out, 'latest.yml'), 'utf8'))?.[1] : null; const parts = (v) => v.split('.').map(Number); const newer = (a, b) => { const [x, y] = [parts(a), parts(b)]; for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };
const version = process.argv[2] ?? (latest ? parts(newer(pkg.version, latest) ? pkg.version : latest).map((n, i) => (i === 2 ? n + 1 : n)).join('.') : pkg.version);
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('A version looks like 1.2.3'); if (latest && !newer(version, latest)) throw new Error(`Version ${version} is not newer than ${latest}, so nobody would receive it.`);
const pnpm = (...a) => execFileSync('pnpm', a, { cwd: root, stdio: ['ignore', 'inherit', 'inherit'], shell: true }); // fixed arguments only
const url = process.env.POS_UPDATE_URL ?? (TEST ? undefined : 'https://github.com/daderpster/Multi-pos-/releases/latest/download'); if (url && !url.startsWith('https://')) throw new Error('POS_UPDATE_URL must start with https://');

console.log(`Building POS Platform ${version}`); pnpm('build');
rmSync(stage, { recursive: true, force: true }); pnpm('--filter', '@pos/desktop', 'deploy', '--prod', '--config.node-linker=hoisted', '.stage/app'); const app = join(stage, 'app');
cpSync(join(root, 'apps/web/dist'), join(stage, 'web'), { recursive: true }); execFileSync(process.execPath, [join(root, 'scripts/phone.mjs'), version, join(stage, 'web/pos-phone.apk')], { stdio: 'inherit' }); /* the store PC hands the phone app out itself */ writeFileSync(join(app, 'dist/release.json'), JSON.stringify(url ? { update_url: url } : {}));
const staged = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')); delete staged.devDependencies; delete staged.scripts; writeFileSync(join(app, 'package.json'), JSON.stringify({ ...staged, name: TEST ? 'pos-platform-test' : 'pos-platform', productName: NAME, version }, null, 2));
/* PostgreSQL needs Microsoft's C++ runtime, which a new PC may not have. Beside postgres.exe it is found without installing anything. */
const bin = join(app, 'node_modules/@embedded-postgres/windows-x64/native/bin'); for (const f of ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll']) copyFileSync(join(process.env.SystemRoot, 'System32', f), join(bin, f));

const req = createRequire(pkgFile); const { build, Platform, Arch } = req('electron-builder'); const work = join(stage, 'out');
await build({ projectDir: app, targets: Platform.WINDOWS.createTarget('nsis', Arch.x64), publish: 'never', config: {
  appId: TEST ? 'local.posplatform.test' : 'local.posplatform.desktop', productName: NAME, electronVersion: req('electron/package.json').version, npmRebuild: false, asar: false, directories: { output: work, buildResources: join(desk, 'build') }, compression: 'normal',
  files: ['**/*', '!**/*.{map,md,ts,mts,cts}', '!**/{test,tests,__tests__,example,examples,docs}/**', '!**/prebuilds/{darwin,linux}*', '!**/node_modules/@napi-rs/**', '!**/pdfjs-dist/{build,web,image_decoders,cmaps,iccs,wasm,standard_fonts,types}/**', '!**/pdfjs-dist/legacy/{web,image_decoders}/**', '!**/pdfjs-dist/legacy/build/*{.min,sandbox}.mjs'], extraResources: [{ from: join(stage, 'web'), to: 'web' }, { from: join(desk, 'build/icon.png'), to: 'icon.png' }],
  publish: { provider: 'generic', url: url ?? 'http://127.0.0.1/' }, artifactName: 'POS-Platform-Setup-${version}.${ext}', win: { icon: join(desk, 'build/icon.ico') }, nsis: { oneClick: false, perMachine: false, allowToChangeInstallationDirectory: false, include: join(desk, 'build/installer.nsh'), createDesktopShortcut: true, shortcutName: NAME, deleteAppDataOnUninstall: false, runAfterFinish: true } } });
console.log('Trying the packaged app before publishing it'); execFileSync(process.execPath, [join(root, 'scripts/desktop-check.mjs'), join(work, `win-unpacked/${NAME}.exe`)], { stdio: 'inherit' }); // stops here if anything fails, so nobody is offered a broken version
mkdirSync(out, { recursive: true }); for (const f of readdirSync(work)) if (/\.(exe|blockmap)$/.test(f)) renameSync(join(work, f), join(out, f));
copyFileSync(join(stage, 'web/pos-phone.apk'), join(out, `POS-Phone-${version}.apk`));
copyFileSync(join(work, 'latest.yml'), join(out, 'latest.yml.new')); renameSync(join(out, 'latest.yml.new'), join(out, 'latest.yml')); // last, so nobody is offered a file that is still being copied
if (!TEST) { pkg.version = version; writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`); } rmSync(stage, { recursive: true, force: true }); console.log(`\nReady: ${join(out, `POS-Platform-Setup-${version}.exe`)}`);
