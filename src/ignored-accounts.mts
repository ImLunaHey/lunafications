import { sql } from 'kysely';
import type { Database } from './db/index.mts';
import { resolveDidToHandle } from './cache.mts';
import { isDeniedAccount } from './notification-denylist.mts';
import { logger } from './logger.mts';
import { isUnavailableAccountError } from './profile-errors.mts';

export const isIgnoredAccount = async (did: string): Promise<boolean> => {
  if (isDeniedAccount(did)) return true;
  try {
    return isDeniedAccount(did, await resolveDidToHandle(did));
  } catch (error) {
    if (isUnavailableAccountError(error)) return true;
    throw error;
  }
};

/** A known match wins even if the other account cannot currently be resolved. */
export const hasIgnoredParty = async (sender: string, recipient: string): Promise<boolean> => {
  const results = await Promise.allSettled([...new Set([sender, recipient])].map(isIgnoredAccount));
  if (results.some((result) => result.status === 'fulfilled' && result.value)) return true;
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  return false;
};

export const purgeIgnoredAccount = async (database: Database, did: string) =>
  database.transaction().execute(async (transaction) => {
    const notifications = await transaction.deleteFrom('notification_outbox')
      .where((eb) => eb.or([
        eb('recipient', '=', did),
        eb(sql<string>`json_extract(payload, '$.did')`, '=', did),
      ])).executeTakeFirst();
    const subscriptions = await transaction.deleteFrom('post_notifications')
      .where((eb) => eb.or([eb('did', '=', did), eb('from', '=', did)])).executeTakeFirst();
    const settings = await transaction.deleteFrom('settings').where('did', '=', did).executeTakeFirst();
    return Number(notifications.numDeletedRows) + Number(subscriptions.numDeletedRows) + Number(settings.numDeletedRows);
  });

/** Scan all stored parties, including delivered/deferred rows, independently of the send cooldown. */
export const cleanupIgnoredAccounts = async (database: Database) => {
  const { rows } = await sql<{ did: string }>`
    SELECT recipient AS did FROM notification_outbox
    UNION SELECT json_extract(payload, '$.did') AS did FROM notification_outbox
    UNION SELECT did FROM settings
    UNION SELECT did FROM post_notifications
    UNION SELECT "from" AS did FROM post_notifications
  `.execute(database);
  let removed = 0;
  let failed = 0;
  for (const { did } of rows) {
    try {
      if (await isIgnoredAccount(did)) removed += await purgeIgnoredAccount(database, did);
    } catch (error) {
      // Preserve unresolved accounts; a lookup outage must not delete legitimate data.
      failed++;
      logger.warn('Could not check account during denylist cleanup', { did }, error);
    }
  }
  logger.info('Denylist cleanup completed', { accountsChecked: rows.length, removed, failed });
  return { removed, failed };
};
