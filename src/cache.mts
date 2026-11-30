import { ListView } from '@atproto/api/dist/client/types/app/bsky/graph/defs.js';
import { TimeCache } from './time-cache.mts';
import { publicAgent } from './common/agents.mts';
import { logger } from './logger.mts';
import { ApiOperationError, runApiOperation } from './common/api-operation.mts';

const ONE_MINUTE = 60_000;

const fetchJson = async (url: string): Promise<unknown> => {
  const parsedUrl = new URL(url);
  const operation = parsedUrl.pathname.split('/').pop()!;
  const service = parsedUrl.origin;
  const response = await runApiOperation(operation, service, () => fetch(url, { signal: AbortSignal.timeout(10_000) }));
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null);
    const details = body && typeof body === 'object' ? body as { error?: unknown; message?: unknown } : {};
    const code = typeof details.error === 'string' ? details.error : undefined;
    const message = typeof details.message === 'string' ? details.message : undefined;
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => { headers[key] = value; });
    throw Object.assign(new Error(
      `Request failed with status ${response.status}${code ? ` (${code})` : ''}${message ? `: ${message}` : ''}`,
    ), {
      status: response.status,
      error: code,
      description: message,
      headers,
      operation,
      service,
    });
  }
  return runApiOperation(operation, service, () => response.json());
};

const handleCache = new TimeCache(ONE_MINUTE);

/**
 * Resolves a DID to a handle.
 * @param did The DID to resolve.
 * @returns The handle of the DID.
 */
export const resolveDidToHandle = async (did: string): Promise<string> => {
  const cachedHandle = handleCache.get(did);
  if (cachedHandle) return cachedHandle;

  const data = (await fetchJson(
    `https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(did)}`,
  )) as { handle?: unknown };
  if (typeof data.handle !== 'string') throw new Error(`Identity response did not contain a handle for ${did}`);
  const handle = data.handle;

  handleCache.set(did, handle);

  return handle;
};

const listDetailsCache = new TimeCache<ListView>(ONE_MINUTE);

/**
 * Resolves a list ID to its name.
 * @param list The list ID.
 * @returns The list details, or null when the list no longer exists.
 */
export const fetchListDetails = async (did: string, listId: string) => {
  const cacheKey = `${did}:${listId}`;
  const cacheList = listDetailsCache.get(cacheKey);
  if (cacheList) return cacheList;

  const list = await publicAgent.app.bsky.graph
    .getList({
      list: `at://${did}/app.bsky.graph.list/${listId}`,
    })
    .then((list) => list.data.list)
    .catch((error: unknown) => {
      // getList reports missing records as InvalidRequest, not HTTP 404.
      if (
        error instanceof Error &&
        'status' in error && error.status === 400 &&
        'error' in error && error.error === 'InvalidRequest' &&
        error.message === 'List not found'
      ) return null;
      throw new ApiOperationError('app.bsky.graph.getList', 'https://public.api.bsky.app', error);
    });
  if (!list) return null;
  listDetailsCache.set(cacheKey, list);
  return list;
};

const didCache = new TimeCache<string>(ONE_MINUTE);

/**
 * Resolves a handle to a DID.
 * @param actor The handle to resolve.
 * @returns The DID of the handle.
 */
export const resolveHandleToDid = async (_handle: string) => {
  try {
    const handle = _handle.trim().replace(/^@/, '').toLowerCase();
    const cachedDid = didCache.get(handle);
    if (cachedDid) return cachedDid;

    logger.info('Fetching profile', { handle });
    const data = (await fetchJson(
      `https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`,
    )) as { did?: unknown };
    if (typeof data.did !== 'string' || !data.did.startsWith('did:')) return null;
    const did = data.did;
    didCache.set(handle, did);

    logger.info('Resolved handle', { handle, did });

    return did;
  } catch (error) {
    logger.error('Failed to resolve handle to DID:', error);
    return null;
  }
};
