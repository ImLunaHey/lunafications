import 'dotenv/config';
import { db, migrateToLatest } from './db/index.mts';
import { cleanupIgnoredAccounts } from './ignored-accounts.mts';
import { logger } from './logger.mts';

try {
  if (!process.env.SQLITE_LOCATION) throw new Error('Set SQLITE_LOCATION to the database to clean.');
  await migrateToLatest(db);
  const { failed } = await cleanupIgnoredAccounts(db);
  if (failed) process.exitCode = 1;
} catch (error) {
  logger.error('Denylist cleanup failed', error);
  process.exitCode = 1;
} finally {
  await db.destroy();
}
