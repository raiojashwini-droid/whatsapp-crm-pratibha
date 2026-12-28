/**
 * INT-3: reads the client's own API. One GET per page, public https addresses only, limited in size
 * and time. The token is sent in a header and never appears in an error or a log.
 * The wire format is documented in docs/INT-3-client-api.md.
 */
import {
  parsePublicUrl,
  safePublicRequest,
  UnsafeUrlError,
  type HostLookup,
  type PageTransport,
} from '../../common/utils/safePublicFetch';

export const PAGE_SIZE = 100;
export const MAX_PAGE_RECORDS = 500;
export const MAX_PAGES = 1000;
export const MAX_PAGE_BYTES = 2 * 1024 * 1024;
export const REQUEST_TIMEOUT_MS = 15_000;
/** Waits before the second and third try of a page. */
export const RETRY_DELAYS_MS = [1000, 4000];

export type ClientApiProblem =
  | 'bad_url'
  | 'wrong_token'
  | 'not_found'
  | 'unreachable'
  | 'server_error'
  | 'wrong_format';

export class ClientApiError extends Error {
  constructor(
    readonly problem: ClientApiProblem,
    message: string,
    readonly temporary = false
  ) {
    super(message);
  }
}

export type AuthScheme = 'bearer' | 'api-key';

export function authScheme(authType: string): AuthScheme | null {
  if (/bearer/i.test(authType)) return 'bearer';
  return /api[-_ ]?key/i.test(authType) ? 'api-key' : null;
}

export function checkClientUrl(raw: string): URL {
  let url: URL;
  try {
    url = parsePublicUrl(raw);
  } catch (err) {
    throw new ClientApiError('bad_url', `Bad URL: ${(err as Error).message}`);
  }
  if (url.protocol !== 'https:') {
    throw new ClientApiError('bad_url', 'Bad URL: the address must start with https://');
  }
  return url;
}

export interface ClientConnection {
  url: string;
  scheme: AuthScheme;
  token: string;
}

export interface ClientApiDeps {
  transport?: PageTransport;
  lookup?: HostLookup;
  sleep?: (ms: number) => Promise<unknown>;
}

export interface ClientPage {
  contacts: unknown[];
  nextCursor: string | null;
}

const wrongFormat = (detail: string) =>
  new ClientApiError('wrong_format', `Wrong format: ${detail}`);

async function requestPage(url: URL, connection: ClientConnection, deps: ClientApiDeps): Promise<ClientPage> {
  let response: Awaited<ReturnType<typeof safePublicRequest>>;
  try {
    response = await safePublicRequest(url.toString(), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'Accept-Encoding': 'identity',
        ...(connection.scheme === 'bearer'
          ? { Authorization: `Bearer ${connection.token}` }
          : { 'X-API-Key': connection.token }),
      },
      timeoutMs: REQUEST_TIMEOUT_MS,
      maxBytes: MAX_PAGE_BYTES,
      transport: deps.transport,
      lookup: deps.lookup,
    });
  } catch (err) {
    if (err instanceof UnsafeUrlError) {
      throw new ClientApiError('bad_url', `Bad URL: ${err.message}`);
    }
    // The underlying error is dropped: it may repeat the request, token included.
    throw new ClientApiError(
      'unreachable',
      'Could not reach the server (no DNS answer, no connection or no reply in time)',
      true
    );
  }

  const { status } = response;
  if (status === 401 || status === 403) {
    throw new ClientApiError('wrong_token', `Wrong token: the server refused it (HTTP ${status})`);
  }
  if (status === 404) {
    throw new ClientApiError('not_found', 'Bad URL: the server has nothing at this address (HTTP 404)');
  }
  if (status >= 300 && status < 400) {
    throw new ClientApiError('bad_url', `Bad URL: the address redirects (HTTP ${status}); enter the final one`);
  }
  if (status === 408 || status === 429 || status >= 500) {
    throw new ClientApiError('server_error', `The server failed (HTTP ${status})`, true);
  }
  if (status < 200 || status >= 300) {
    throw new ClientApiError('server_error', `The server refused the request (HTTP ${status})`);
  }
  if (response.truncated) throw wrongFormat('a page is larger than 2 MB');

  let body: unknown;
  try {
    body = JSON.parse(response.body.toString('utf8'));
  } catch {
    throw wrongFormat('the answer is not JSON');
  }
  const page = body as { contacts?: unknown; nextCursor?: unknown } | null;
  if (!page || !Array.isArray(page.contacts)) throw wrongFormat('there is no "contacts" list');
  if (page.contacts.length > MAX_PAGE_RECORDS) {
    throw wrongFormat(`a page holds more than ${MAX_PAGE_RECORDS} contacts`);
  }
  const next = page.nextCursor ?? null;
  if (next !== null && (typeof next !== 'string' || next.length > 1000)) {
    throw wrongFormat('"nextCursor" must be text of at most 1000 characters, or null');
  }
  return { contacts: page.contacts, nextCursor: next || null };
}

/** One page, tried up to three times when the failure may be temporary. */
export async function fetchClientPage(
  connection: ClientConnection,
  query: { cursor?: string | null; updatedSince?: Date | null; limit?: number },
  deps: ClientApiDeps = {}
): Promise<ClientPage> {
  const url = checkClientUrl(connection.url);
  url.searchParams.set('limit', String(query.limit ?? PAGE_SIZE));
  if (query.cursor) url.searchParams.set('cursor', query.cursor);
  if (query.updatedSince) url.searchParams.set('updatedSince', query.updatedSince.toISOString());

  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await requestPage(url, connection, deps);
    } catch (err) {
      if (!(err instanceof ClientApiError && err.temporary) || attempt >= RETRY_DELAYS_MS.length) {
        throw err;
      }
      await sleep(RETRY_DELAYS_MS[attempt]!);
    }
  }
}

export async function* clientPages(
  connection: ClientConnection,
  updatedSince: Date | null,
  deps: ClientApiDeps = {}
): AsyncGenerator<unknown[]> {
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result: ClientPage = await fetchClientPage(connection, { cursor, updatedSince }, deps);
    yield result.contacts;
    cursor = result.nextCursor;
    if (!cursor) return;
    if (seen.has(cursor)) throw wrongFormat('"nextCursor" repeats, so the pages never end');
    seen.add(cursor);
  }
  throw wrongFormat(`more than ${MAX_PAGES} pages`);
}
