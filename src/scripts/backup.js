/**
 * Backups from the command line (the server also runs them when BACKUP_ENABLED=true).
 *
 *   npm run backup                      make an encrypted backup now
 *   npm run backup -- restore-test      restore the newest backup into "<db>_restore_test", compare, drop
 *   npm run backup -- decrypt <file.hcb> <out.archive.gz>
 *       Turns a backup back into a mongodump archive for a real restore:
 *       mongorestore --uri "<new server>" --archive=out.archive.gz --gzip
 *   npm run backup -- new-key           prints a new BACKUP_ENCRYPTION_KEY (keep a copy off the server)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';

const [cmd = 'backup', ...args] = process.argv.slice(2);
if (cmd === 'new-key') {
  console.log(crypto.randomBytes(32).toString('base64'));
  process.exit(0);
}
const { decryptStream, runBackup, runRestoreTest } = await import('../services/backupService.js');
if (cmd === 'decrypt') {
  const [src, out] = args;
  if (!src || !out) { console.error('Usage: npm run backup -- decrypt <file.hcb> <out.archive.gz>'); process.exit(1); }
  await pipeline(decryptStream(src), fs.createWriteStream(out, { mode: 0o600 }));
  console.log(`Written ${out}. Restore with: mongorestore --uri "<server>" --archive=${out} --gzip`);
  process.exit(0);
}
const { connectDb, disconnectDb } = await import('../config/db.js');
const { env } = await import('../config/env.js');
await connectDb(env.MONGODB_URI);
const log = cmd === 'restore-test' ? await runRestoreTest() : await runBackup();
console.log(JSON.stringify({ kind: log.kind, status: log.status, file: log.file, size: log.size, collections: log.collections?.length, error: log.error }, null, 2));
await disconnectDb();
process.exit(log.status === 'OK' ? 0 : 1);
