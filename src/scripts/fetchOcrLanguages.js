/**
 * One-time download of the OCR language files (English and Tamil, Tesseract "best int" models,
 * Apache-2.0) into data/tessdata, so the server never fetches them while reading a document and
 * no document leaves the server. Safe to run again: existing files are kept.
 *
 *   npm run ocr:languages
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = process.env.OCR_LANG_PATH || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data/tessdata');
const LANGS = ['eng', 'tam'];
await fs.mkdir(dir, { recursive: true });
for (const lang of LANGS) {
  const file = path.join(dir, `${lang}.traineddata.gz`);
  try {
    await fs.access(file);
    console.log(`${lang}: already there`);
    continue;
  } catch { /* download */ }
  const url = `https://cdn.jsdelivr.net/npm/@tesseract.js-data/${lang}/4.0.0_best_int/${lang}.traineddata.gz`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${lang}: download failed (${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  await fs.writeFile(file, buf);
  console.log(`${lang}: ${(buf.length / 1e6).toFixed(1)} MB saved`);
}
console.log(`OCR languages ready in ${dir}`);
