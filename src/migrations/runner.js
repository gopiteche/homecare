/**
 * Migration runner. Each migration runs once, in order, and is recorded in the `migrations`
 * collection ({ _id, status RUNNING|DONE|FAILED, startedAt, finishedAt, error }).
 * A RUNNING record acts as a lock, so two servers cannot run the same migration at once.
 * A FAILED migration stops the run; fix it and run again (it is retried).
 */
import mongoose from 'mongoose';
import { MIGRATIONS } from './index.js';

const col = () => mongoose.connection.collection('migrations');

export async function migrationStatus() {
  const done = new Map((await col().find().toArray()).map((m) => [m._id, m]));
  return MIGRATIONS.map((m) => ({ id: m.id, description: m.description, status: done.get(m.id)?.status || 'PENDING', finishedAt: done.get(m.id)?.finishedAt, error: done.get(m.id)?.error }));
}

async function claim(id) {
  try {
    await col().insertOne({ _id: id, status: 'RUNNING', startedAt: new Date() });
    return true;
  } catch (err) {
    if (err?.code !== 11000) throw err;
    // Already recorded: retry only if it failed last time.
    const r = await col().findOneAndUpdate({ _id: id, status: 'FAILED' }, { $set: { status: 'RUNNING', startedAt: new Date() }, $unset: { error: 1 } });
    return !!r;
  }
}

/** Runs every pending migration. Returns [{ id, result }] for the ones run now. */
export async function runMigrations({ log = () => {} } = {}) {
  const ran = [];
  for (const m of MIGRATIONS) {
    const existing = await col().findOne({ _id: m.id });
    if (existing?.status === 'DONE') continue;
    if (existing?.status === 'RUNNING') throw new Error(`Migration ${m.id} is already running elsewhere (or was interrupted). Check and clear it with: npm run migrate -- --unlock ${m.id}`);
    if (!(await claim(m.id))) continue;
    log(`→ ${m.id}: ${m.description}`);
    try {
      const result = await m.up(mongoose.connection);
      await col().updateOne({ _id: m.id }, { $set: { status: 'DONE', finishedAt: new Date(), result: result ?? null } });
      ran.push({ id: m.id, result });
      log(`  done ${result ? JSON.stringify(result) : ''}`);
    } catch (err) {
      await col().updateOne({ _id: m.id }, { $set: { status: 'FAILED', finishedAt: new Date(), error: String(err?.stack || err).slice(0, 2000) } });
      throw new Error(`Migration ${m.id} failed: ${err?.message || err}`);
    }
  }
  return ran;
}

/** Clears a stuck RUNNING lock after an interrupted run (operator action). */
export async function unlockMigration(id) {
  const r = await col().updateOne({ _id: id, status: 'RUNNING' }, { $set: { status: 'FAILED', error: 'Unlocked by operator after an interrupted run' } });
  return r.modifiedCount === 1;
}
