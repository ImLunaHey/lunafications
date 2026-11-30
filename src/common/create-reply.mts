import { Profile, ChatMessage } from '@skyware/bot';
import { db } from '../db/index.mts';
import { resolveDidToHandle, resolveHandleToDid } from '../cache.mts';
import { outdent } from 'outdent';
import { logger } from '../logger.mts';
import { isIgnoredAccount } from '../ignored-accounts.mts';

export const createReply = async (sender: Profile, message: ChatMessage) => {
  const [command = '', subCommand = '', ...props] = message.text.trim().toLowerCase().split(/\s+/);
  const fullCommand = `${command} ${subCommand}`.trim();
  switch (fullCommand) {
    case 'menu': {
      return outdent`
        Thanks for messaging me! I can notify you when you're blocked or added to lists.

        Reply with one of the following options:
        - 'notify blocks': Get notified when someone blocks you
        - 'notify lists': Get notified when you're added to lists
        - 'notify all': Get all notifications
        - 'notify posts @imlunahey.com': Get notified when a specific user makes a post
        - 'hide blocks': Turn off block notifications
        - 'hide lists': Turn off list notifications
        - 'hide posts @imlunahey.com': Stop monitoring a specific user's posts
        - 'hide all': Turn off all notifications
        - 'settings': View your current notification settings
      `;
    }
    case 'notify blocks': {
      const result = await db
        .insertInto('settings')
        .values({ did: sender.did, blocks: 1, lists: 0 })
        .onConflict((builder) => builder.doUpdateSet({ blocks: 1 }))
        .executeTakeFirst();
      logger.info('Updated settings', { did: sender.did, result });
      return "You'll now receive notifications when someone blocks you.";
    }
    case 'notify lists': {
      const result = await db
        .insertInto('settings')
        .values({ did: sender.did, blocks: 0, lists: 1 })
        .onConflict((builder) => builder.doUpdateSet({ lists: 1 }))
        .executeTakeFirst();
      logger.info('Updated settings', { did: sender.did, result });
      return "You'll now receive notifications when you're added to lists.";
    }
    case 'notify all': {
      const result = await db
        .insertInto('settings')
        .values({ did: sender.did, blocks: 1, lists: 1 })
        .onConflict((builder) => builder.doUpdateSet({ blocks: 1, lists: 1 }))
        .executeTakeFirst();
      logger.info('Updated settings', { did: sender.did, result });
      return "You'll now receive all notifications.";
    }
    case 'notify posts': {
      const [handle = ''] = props;
      if (!handle) return 'Please provide a handle you want to monitor, e.g. "notify posts @imlunakey.com".';

      const from = await resolveHandleToDid(handle);
      if (!from) return `Could not find a user with the handle ${handle}.`;
      if (await isIgnoredAccount(from)) return 'Notifications for this account are disabled.';

      const result = await db
        .insertInto('post_notifications')
        .values({ did: sender.did, from: from })
        .onConflict((builder) => builder.doUpdateSet({ from: from }))
        .executeTakeFirst();

      logger.info('Updated post notifications', { did: sender.did, result });
      return `You will be notified when ${handle} makes a post.`;
    }
    case 'hide blocks': {
      const result = await db.updateTable('settings').set({ blocks: 0 }).where('did', '=', sender.did).executeTakeFirst();
      logger.info('Deleted settings', { did: sender.did, result });
      return "You'll no longer receive block notifications.";
    }
    case 'hide lists': {
      const result = await db.updateTable('settings').set({ lists: 0 }).where('did', '=', sender.did).executeTakeFirst();
      logger.info('Deleted settings', { did: sender.did, result });
      return "You'll no longer receive list notifications.";
    }
    case 'hide posts': {
      const [handle = ''] = props;
      if (!handle) return 'Please provide a handle you want to stop monitoring, e.g. "disable posts @imlunakey.com".';

      const from = await resolveHandleToDid(handle);
      if (!from) return `Could not find a user with the handle ${handle}.`;

      const result = await db
        .deleteFrom('post_notifications')
        .where('did', '=', sender.did)
        .where('from', '=', from)
        .executeTakeFirst();
      logger.info('Deleted post notifications', { did: sender.did, result });
      return `You will no longer be notified when ${handle} makes a post.`;
    }
    case 'hide all': {
      await db.transaction().execute(async (transaction) => {
        await transaction.deleteFrom('settings').where('did', '=', sender.did).execute();
        await transaction.deleteFrom('post_notifications').where('did', '=', sender.did).execute();
        await transaction.deleteFrom('notification_outbox').where('recipient', '=', sender.did).execute();
      });
      logger.info('Disabled all notifications', { did: sender.did });
      return "You'll no longer receive any notifications.";
    }
    case 'settings': {
      const settings = await db.selectFrom('settings').selectAll().where('did', '=', sender.did).executeTakeFirst();
      logger.info('Got settings', { did: sender.did, settings });

      const postNotifications = await db
        .selectFrom('post_notifications')
        .selectAll()
        .where('did', '=', sender.did)
        .execute();
      logger.info('Got post notifications', { did: sender.did, postNotifications });

      const handles = await Promise.all(
        postNotifications.map(async (notification) => resolveDidToHandle(notification.from)),
      );

      return outdent`
        Your current settings:
        - Notify blocks: ${settings?.blocks === 1 ? 'on' : 'off'}
        - Notify lists: ${settings?.lists === 1 ? 'on' : 'off'}
        - Notify posts: ${handles.length ? handles.join(', ') : 'none'}
      `;
    }
    default: {
      if (message.text.toLowerCase().includes('thanks') || message.text.toLowerCase().includes('thank you')) {
        return 'You are welcome!';
      }

      return 'I did not understand that. Please reply with "menu" to see the available options.';
    }
  }
};
