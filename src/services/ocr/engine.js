/**
 * OCR with Tesseract (tesseract.js, Apache-2.0), English + Tamil, run on our own server.
 * Language files are read from data/tessdata (npm run ocr:languages); nothing is downloaded
 * while a document is read, and the image is never stored or sent anywhere: it stays in memory
 * for the read and is dropped.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError } from '../../utils/errors.js';

const LANG_PATH = process.env.OCR_LANG_PATH || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../data/tessdata');
let workerPromise = null;
let override = null;

/** Tests can swap the engine: fn(buffer) → { text, confidence }. */
export function setOcrEngine(fn) {
  override = fn;
}

export function ocrReady() {
  return !!override || ['eng', 'tam'].every((l) => fs.existsSync(path.join(LANG_PATH, `${l}.traineddata.gz`)));
}

async function worker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      const { createWorker, OEM } = await import('tesseract.js');
      return createWorker(['eng', 'tam'], OEM.LSTM_ONLY, { langPath: LANG_PATH, gzip: true, cacheMethod: 'none' });
    })().catch((err) => {
      workerPromise = null;
      throw err;
    });
  }
  return workerPromise;
}

/** Read text from an image buffer (JPEG/PNG). */
export async function readImage(buffer) {
  if (override) return override(buffer);
  if (!ocrReady()) throw new AppError(503, 'OCR_NOT_READY', 'Reading documents is not set up on the server yet (npm run ocr:languages).');
  const w = await worker();
  const { data } = await w.recognize(buffer);
  return { text: data.text || '', confidence: Math.round(data.confidence || 0) };
}

export async function stopOcr() {
  if (workerPromise) {
    const w = await workerPromise.catch(() => null);
    workerPromise = null;
    await w?.terminate();
  }
}
