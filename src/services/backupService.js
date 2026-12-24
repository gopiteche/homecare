/**
 * Encrypted database backups and restore tests (mongodump / mongorestore, MongoDB Database Tools,
 * Apache-2.0, free).
 *
 * Backup: mongodump --archive --gzip → AES-256-GCM as it streams → BACKUP_DIR/<db>-<time>.hcb
 *   File: "HCB1" | 12-byte IV | encrypted archive | 16-byte tag. Nothing unencrypted touches disk.
 *   The connection string goes to mongodump in a private temporary config file, never on the
 *   command line (other users of the server can see command lines).
 * Restore test (monthly): decrypt the newest good backup into "<db>_restore_test", check every
 *   collection has the same number of documents mongodump reported, then drop the test database.
 * Old backups beyond BACKUP_KEEP_DAYS are removed; the newest good one is always kept.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { BackupLog } from '../models/index.js';
import { badRequest, conflict } from '../utils/errors.js';

const MAGIC = Buffer.from('HCB1');
const STALE_MS = 3 * 3600_000;

export function backupKey() {
  const key = Buffer.from(env.BACKUP_ENCRYPTION_KEY || '', 'base64');
  if (key.length !== 32) throw badRequest('Backups are not set up: BACKUP_ENCRYPTION_KEY must be 32 bytes, base64 encoded');
  return key;
}
export const backupsConfigured = () => {
  try { backupKey(); return true; } catch { return false; }
};
const dir = () => path.resolve(env.BACKUP_DIR);

/** Runs a tool with the URI in a private config file. Resolves { code, stderr }. */
function runTool(bin, args, { uri, stdin, stdout }) {
  return new Promise((resolve, reject) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hcb-'));
    const conf = path.join(tmp, 'conf.yaml');
    fs.writeFileSync(conf, `uri: ${JSON.stringify(uri)}\n`, { mode: 0o600 });
    const child = spawn(bin, [`--config=${conf}`, ...args], { stdio: [stdin ? 'pipe' : 'ignore', stdout ? 'pipe' : 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; if (stderr.length > 200_000) stderr = stderr.slice(-100_000); });
    const done = (fn) => (v) => { fs.rmSync(tmp, { recursive: true, force: true }); fn(v); };
    child.on('error', done(reject));
    child.on('close', done((code) => resolve({ code, stderr })));
    if (stdin) pipeline(stdin, child.stdin).catch(() => {});
    if (stdout) stdout(child.stdout);
  });
}

async function startLog(kind, by) {
  await BackupLog.updateMany({ kind, status: 'RUNNING', startedAt: { $lt: new Date(Date.now() - STALE_MS) } }, { $set: { status: 'FAILED', error: 'Stopped (server restarted?)', finishedAt: new Date() } });
  try {
    return await BackupLog.create({ kind, status: 'RUNNING', by });
  } catch (e) {
    if (e.code === 11000) throw conflict(kind === 'BACKUP' ? 'A backup is already running' : 'A restore test is already running');
    throw e;
  }
}

/** Counts mongodump reports: "done dumping db.coll (12 documents)". */
export function dumpCounts(stderr, db) {
  const out = [];
  for (const m of stderr.matchAll(/done dumping `?([^\s`]+)`? \((\d+) documents?\)/g)) {
    const ns = m[1];
    if (ns.startsWith(`${db}.`)) out.push({ name: ns.slice(db.length + 1), count: Number(m[2]) });
  }
  return out;
}

export async function runBackup({ by } = {}) {
  const key = backupKey();
  const log = await startLog('BACKUP', by);
  const db = mongoose.connection.name;
  const name = `${db}-${new Date().toISOString().replace(/[:.]/g, '-')}.hcb`;
  const file = path.join(dir(), name);
  try {
    fs.mkdirSync(dir(), { recursive: true, mode: 0o700 });
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const hash = crypto.createHash('sha256');
    const out = fs.createWriteStream(`${file}.part`, { mode: 0o600 });
    const header = Buffer.concat([MAGIC, iv]);
    out.write(header);
    hash.update(header);
    let piping;
    const { code, stderr } = await runTool(env.MONGODUMP_PATH, ['--archive', '--gzip', `--db=${db}`], {
      uri: env.MONGODB_URI,
      stdout: (s) => {
        piping = (async () => {
          for await (const c of s.pipe(cipher)) {
            hash.update(c);
            if (!out.write(c)) await once(out, 'drain');
          }
        })();
      },
    });
    await piping;
    if (code !== 0) throw new Error(`mongodump failed (${code}): ${stderr.split('\n').filter(Boolean).slice(-2).join(' ')}`);
    const tag = cipher.getAuthTag();
    hash.update(tag);
    await new Promise((r, j) => out.end(tag, (e) => (e ? j(e) : r())));
    fs.renameSync(`${file}.part`, file);
    const size = fs.statSync(file).size;
    await BackupLog.updateOne({ _id: log._id }, { $set: { status: 'OK', finishedAt: new Date(), file: name, size, sha256: hash.digest('hex'), collections: dumpCounts(stderr, db) } });
    await pruneBackups();
    return BackupLog.findById(log._id).lean();
  } catch (err) {
    fs.rmSync(`${file}.part`, { force: true });
    logger.error({ err: err.message }, 'Backup failed');
    await BackupLog.updateOne({ _id: log._id }, { $set: { status: 'FAILED', finishedAt: new Date(), error: String(err.message).slice(0, 1000) } });
    return BackupLog.findById(log._id).lean();
  }
}

/** Decrypting stream for a backup file (the tag is read from the end first). */
export function decryptStream(file, key = backupKey()) {
  const size = fs.statSync(file).size;
  if (size < 32) throw new Error('Not a backup file');
  const fd = fs.openSync(file, 'r');
  const head = Buffer.alloc(16);
  const tag = Buffer.alloc(16);
  fs.readSync(fd, head, 0, 16, 0);
  fs.readSync(fd, tag, 0, 16, size - 16);
  fs.closeSync(fd);
  if (!head.subarray(0, 4).equals(MAGIC)) throw new Error('Not a backup file');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, head.subarray(4, 16));
  decipher.setAuthTag(tag);
  return fs.createReadStream(file, { start: 16, end: size - 17 }).pipe(decipher);
}

export async function runRestoreTest({ by } = {}) {
  backupKey();
  const last = await BackupLog.findOne({ kind: 'BACKUP', status: 'OK' }).sort({ startedAt: -1 }).lean();
  if (!last) throw badRequest('There is no good backup to test yet');
  const log = await startLog('RESTORE_TEST', by);
  const db = mongoose.connection.name;
  const testDb = `${db}_restore_test`;
  const uri = env.RESTORE_TEST_URI || env.MONGODB_URI;
  let conn;
  try {
    const file = path.join(dir(), last.file);
    if (!fs.existsSync(file)) throw new Error(`Backup file ${last.file} is missing from ${env.BACKUP_DIR}`);
    const { code, stderr } = await runTool(env.MONGORESTORE_PATH, ['--archive', '--gzip', '--drop', `--nsFrom=${db}.*`, `--nsTo=${testDb}.*`, `--nsInclude=${db}.*`], { uri, stdin: decryptStream(file) });
    if (code !== 0) throw new Error(`mongorestore failed (${code}): ${stderr.split('\n').filter(Boolean).slice(-2).join(' ')}`);
    conn = env.RESTORE_TEST_URI ? await mongoose.createConnection(uri).asPromise() : mongoose.connection;
    const target = conn.useDb(testDb, { useCache: false });
    const collections = [];
    const wrong = [];
    for (const c of last.collections) {
      const restored = await target.db.collection(c.name).countDocuments();
      collections.push({ name: c.name, count: c.count, restored });
      if (restored !== c.count) wrong.push(`${c.name} ${restored}/${c.count}`);
    }
    await target.db.dropDatabase();
    if (!last.collections.length) throw new Error('The backup lists no collections');
    if (wrong.length) throw new Error(`Counts differ: ${wrong.join(', ')}`);
    await BackupLog.updateOne({ _id: log._id }, { $set: { status: 'OK', finishedAt: new Date(), file: last.file, collections } });
  } catch (err) {
    logger.error({ err: err.message }, 'Restore test failed');
    try { if (conn) await conn.useDb(testDb, { useCache: false }).db.dropDatabase(); } catch { /* ignore */ }
    await BackupLog.updateOne({ _id: log._id }, { $set: { status: 'FAILED', finishedAt: new Date(), file: last.file, error: String(err.message).slice(0, 1000) } });
  } finally {
    if (conn && conn !== mongoose.connection) await conn.close();
  }
  return BackupLog.findById(log._id).lean();
}

/** Removes backups older than BACKUP_KEEP_DAYS, always keeping the newest good one. */
export async function pruneBackups(now = new Date()) {
  if (!fs.existsSync(dir())) return { removed: 0 };
  const newest = await BackupLog.findOne({ kind: 'BACKUP', status: 'OK' }).sort({ startedAt: -1 }).lean();
  const cutoff = now.getTime() - env.BACKUP_KEEP_DAYS * 86400_000;
  let removed = 0;
  for (const f of fs.readdirSync(dir())) {
    if (!f.endsWith('.hcb') || f === newest?.file) continue;
    const full = path.join(dir(), f);
    if (fs.statSync(full).mtimeMs < cutoff) { fs.rmSync(full); removed += 1; }
  }
  return { removed };
}

/** Job: a backup each day after BACKUP_HOUR_IST; a restore test early each month. */
export async function runBackupJobs(now = new Date()) {
  if (!env.BACKUP_ENABLED || !backupsConfigured()) return {};
  const ist = new Date(now.getTime() + 330 * 60_000);
  const dayStart = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - 330 * 60_000);
  const out = {};
  if (ist.getUTCHours() >= env.BACKUP_HOUR_IST && !(await BackupLog.exists({ kind: 'BACKUP', status: { $in: ['OK', 'RUNNING'] }, startedAt: { $gte: dayStart } }))) {
    const tries = await BackupLog.countDocuments({ kind: 'BACKUP', status: 'FAILED', startedAt: { $gte: dayStart } });
    if (tries < 3) out.backup = (await runBackup().catch((e) => ({ status: 'FAILED', error: e.message }))).status;
  }
  const monthStart = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - 330 * 60_000);
  if (!(await BackupLog.exists({ kind: 'RESTORE_TEST', status: { $in: ['OK', 'RUNNING'] }, startedAt: { $gte: monthStart } }))
    && (await BackupLog.countDocuments({ kind: 'RESTORE_TEST', status: 'FAILED', startedAt: { $gte: dayStart } })) < 2
    && (await BackupLog.exists({ kind: 'BACKUP', status: 'OK' }))) {
    out.restoreTest = (await runRestoreTest().catch((e) => ({ status: 'FAILED', error: e.message }))).status;
  }
  return out;
}

export async function backupStatus() {
  const [backups, tests] = await Promise.all([
    BackupLog.find({ kind: 'BACKUP' }).sort({ startedAt: -1 }).limit(15).lean(),
    BackupLog.find({ kind: 'RESTORE_TEST' }).sort({ startedAt: -1 }).limit(6).lean(),
  ]);
  return { enabled: env.BACKUP_ENABLED, configured: backupsConfigured(), keepDays: env.BACKUP_KEEP_DAYS, hourIst: env.BACKUP_HOUR_IST, backups, tests };
}
