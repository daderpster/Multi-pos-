import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';
import wasm from 'zxing-wasm/reader/zxing_reader.wasm?url';
prepareZXingModule({ overrides: { locateFile: (path: string, prefix: string) => (path.endsWith('.wasm') ? wasm : prefix + path) } });
const FORMATS = ['EAN13', 'EAN8', 'UPCA', 'UPCE', 'Code128', 'Code39', 'ITF', 'Codabar'] as const;
const pixels = (src: CanvasImageSource, w: number, h: number, most: number): ImageData => { const k = Math.min(1, most / Math.max(w, h)); const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k)); const x = c.getContext('2d', { willReadFrequently: true })!; x.drawImage(src, 0, 0, c.width, c.height); return x.getImageData(0, 0, c.width, c.height); };
const read = async (im: ImageData, qr = false): Promise<string | null> => (await readBarcodes(im, { formats: qr ? ['QRCode'] : [...FORMATS], maxNumberOfSymbols: 1, tryHarder: true })).find((r) => r.isValid)?.text || null;
/** The barcode on a photo, or null when none is found. */
export async function readPhoto(file: File): Promise<string | null> { const b = await createImageBitmap(file).catch(() => { throw new Error('This picture could not be opened.'); }); try { for (const most of [1400, 3000]) { const t = await read(pixels(b, b.width, b.height, most)); if (t) return t; } return null; } finally { b.close(); } }
export const readFrame = (v: HTMLVideoElement, qr = false): Promise<string | null> => (v.videoWidth ? read(pixels(v, v.videoWidth, v.videoHeight, 1280), qr) : Promise.resolve(null));
/** The same code with and without the zero in front: scanners do not agree on that. */
export const sameCodes = (code: string): string[] => [code, `0${code}`, ...(code.startsWith('0') ? [code.slice(1)] : [])];
