import { ListPurpose, RichText } from '@skyware/bot';
import { resolveDidToHandle, fetchListDetails } from './cache.mts';

type BlockedMessage = {
  /**
   * The type of message.
   */
  type: 'blocked';
  /**
   * The DID of the account that did the blocking.
   */
  did: `did:${string}`;
  /** Jetstream timestamp identifying this event. */
  event: string;
};

type ListMessage = {
  /**
   * The type of message.
   */
  type: 'list';
  /**
   * The list ID of the starter pack.
   */
  list: string;
  /**
   * The DID of the account that created the starter pack.
   */
  did: `did:${string}`;
  /** Jetstream timestamp identifying this event. */
  event: string;
};

type UserPostMessage = {
  /**
   * The type of message.
   */
  type: 'post';
  /**
   * The DID of the account that made the post.
   */
  did: `did:${string}`;
  /**
   * The post ID.
   */
  post: string;
  /** Jetstream timestamp identifying this event. */
  event: string;
};

export type Message = BlockedMessage | ListMessage | UserPostMessage;

export class MissingListError extends Error {
  constructor() {
    super('List not found');
    this.name = 'MissingListError';
  }
}

const resolveListPurposeToType = (purpose: ListPurpose): 'moderation list' | 'starter pack' | 'feed' => {
  switch (purpose) {
    case 'app.bsky.graph.defs#curatelist':
      return 'feed';
    case 'app.bsky.graph.defs#modlist':
      return 'moderation list';
    case 'app.bsky.graph.defs#referencelist':
      return 'starter pack';
    default:
      throw new Error(`Unknown list purpose: ${purpose}`);
  }
};

// @TODO: we need to make sure this doesnt go over the 10k character limit
export const messagesToRichText = async (messages: Message[]): Promise<RichText> => {
  const richText = new RichText();
  for (const message of messages) {
    const index = messages.indexOf(message);
    const handle = await resolveDidToHandle(message.did);
    if (index > 0) {
      richText.addText('\n');
    }
    switch (message.type) {
      case 'blocked':
        richText.addText('You were blocked by ').addMention(handle, message.did);
        break;
      case 'list': {
        const list = await fetchListDetails(message.did, message.list);
        if (!list) throw new MissingListError();
        const listType = resolveListPurposeToType(list.purpose);

        richText
          .addMention(handle, message.did)
          .addText(` has added you to the "`)
          .addLink(list.name, `https://bsky.app/profile/${message.did}/lists/${message.list}`)
          .addText(`" ${listType}.`);
        break;
      }
      case 'post': {
        richText
          .addMention(handle, message.did)
          .addText(` has `)
          .addLink('made a post', `https://bsky.app/profile/${message.did}/post/${message.post}`)
          .addText('.');
        break;
      }
    }
  }
  return richText;
};

export const resolveMessageKey = (recipient: string, message: Message): string => {
  switch (message.type) {
    case 'blocked':
      return `${recipient}:${message.type}:${message.did}:${message.event}`;
    case 'list':
      return `${recipient}:${message.type}:${message.did}:${message.event}`;
    case 'post':
      return `${recipient}:${message.type}:${message.did}:${message.event}`;
  }
};
