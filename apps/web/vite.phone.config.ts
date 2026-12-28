import { renameSync } from 'node:fs';
import { defineConfig, mergeConfig } from 'vite';
import web from './vite.config';
/* The phone app: the same screens as the POS, built into dist-phone and packed into the app by apps/phone. */
export default mergeConfig(web, defineConfig({ publicDir: false, plugins: [{ name: 'phone-page', closeBundle() { renameSync('dist-phone/phone.html', 'dist-phone/index.html'); } }], build: { outDir: 'dist-phone', target: 'es2022', rollupOptions: { input: 'phone.html' } } }));
