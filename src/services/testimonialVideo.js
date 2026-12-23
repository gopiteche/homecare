/**
 * Customer testimonial videos: storage location, file-type sniffing and HTTP range streaming.
 * Files live outside public-media and are only streamed through routes that check the
 * testimonial is published (public) or that the caller is an admin (preview).
 */
import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import { env } from '../config/env.js';

export const VIDEO_DIR = () => path.resolve(env.UPLOAD_DIR, 'testimonial-videos');
export const videoPath = (filename) => path.join(VIDEO_DIR(), path.basename(filename));

/** Detect MP4/MOV (ISO base media) or WebM from the first bytes; never trust the client's type. */
export async function sniffVideo(file) {
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(16);
    const { bytesRead } = await fh.read(buf, 0, 16, 0);
    if (bytesRead < 12) return null;
    if (buf.subarray(4, 8).toString('latin1') === 'ftyp') {
      const brand = buf.subarray(8, 12).toString('latin1');
      // QuickTime (.mov from iPhones) plays as MP4 in browsers when the codecs are H.264/AAC
      return { type: 'video/mp4', ext: brand === 'qt  ' ? 'mov' : 'mp4' };
    }
    if (buf.readUInt32BE(0) === 0x1a45dfa3) return { type: 'video/webm', ext: 'webm' };
    return null;
  } finally {
    await fh.close();
  }
}

/** Stream a video with Range support so browsers can seek and start quickly. */
export async function streamVideo(req, res, v, { cacheSeconds = 3600, isPublic = true } = {}) {
  const file = videoPath(v.filename);
  const st = await stat(file).catch(() => null);
  if (!st) return false;
  const etag = `"${v.sha256 || st.mtimeMs}"`;
  res.set({
    'Content-Type': v.mimeType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': isPublic ? `public, max-age=${cacheSeconds}` : 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'",
    'Cross-Origin-Resource-Policy': 'cross-origin',
    ETag: etag,
  });
  const range = req.get('range');
  if (!range && req.get('if-none-match') === etag) {
    res.status(304).end();
    return true;
  }
  const m = range && /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (m && (m[1] || m[2])) {
    const start = m[1] ? Number(m[1]) : Math.max(0, st.size - Number(m[2]));
    const end = m[1] && m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
    if (start >= st.size || start > end) {
      res.status(416).set('Content-Range', `bytes */${st.size}`).end();
      return true;
    }
    res.status(206).set({ 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': String(end - start + 1) });
    if (req.method === 'HEAD') res.end();
    else createReadStream(file, { start, end }).pipe(res);
    return true;
  }
  res.set('Content-Length', String(st.size));
  if (req.method === 'HEAD') res.end();
  else createReadStream(file).pipe(res);
  return true;
}
