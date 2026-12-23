/**
 * npm run migrate              run pending migrations
 * npm run migrate -- --status  list migrations and their state
 * npm run migrate -- --unlock <id>  clear a stuck lock after an interrupted run
 */
import { connectDb, disconnectDb } from '../config/db.js';
import { migrationStatus, runMigrations, unlockMigration } from './runner.js';

const args = process.argv.slice(2);
await connectDb();
try {
  if (args[0] === '--status') {
    console.table(await migrationStatus());
  } else if (args[0] === '--unlock') {
    console.log((await unlockMigration(args[1])) ? `Unlocked ${args[1]}. Run npm run migrate again.` : `No running lock for ${args[1]}.`);
  } else {
    const ran = await runMigrations({ log: (m) => console.log(m) });
    console.log(ran.length ? `Applied ${ran.length} migration(s).` : 'Nothing to do: database is up to date.');
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await disconnectDb();
}
