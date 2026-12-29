import { BadRequestError } from '../../common/errors/AppError';
import { decryptSecret, encryptSecret } from '../../common/utils/crypto';
import type { AppEnv } from '../../config/env';

/** What API clients see in place of a saved secret, and may send back to keep it. */
export const SECRET_MASK = '****';

const ENCRYPTED_PREFIX = 'enc:v1:';
const SECRET_KEYS = ['secret', 'authHeaderValue'] as const;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const RESERVED_HEADERS = new Set([
  'host',
  'content-length',
  'content-type',
  'transfer-encoding',
  'connection',
]);

type Node = { id?: unknown; type?: unknown; config?: Record<string, unknown> };

export function isAllowedAuthHeader(name: string, value: string): boolean {
  const lower = name.toLowerCase();
  return (
    HEADER_NAME.test(name) &&
    !RESERVED_HEADERS.has(lower) &&
    !lower.startsWith('x-wcrm-') &&
    !/[\r\n\0]/.test(value)
  );
}

function httpNodes(conditions: unknown): Node[] {
  const nodes = (conditions as { workflowGraph?: { nodes?: unknown } } | null | undefined)
    ?.workflowGraph?.nodes;
  return Array.isArray(nodes)
    ? (nodes as Node[]).filter((n) => n?.type === 'http' || n?.type === 'webhook')
    : [];
}

/** Secrets saved before encryption was added have no prefix and are used as they are. */
export function revealSecret(stored: string, env?: AppEnv): string {
  return stored.startsWith(ENCRYPTED_PREFIX)
    ? decryptSecret(stored.slice(ENCRYPTED_PREFIX.length), env)
    : stored;
}

/** Encrypts new secrets; a masked value keeps what the same node already had. */
export function protectWorkflowSecrets<T>(incoming: T, existing: unknown, env?: AppEnv): T {
  if (httpNodes(incoming).length === 0) return incoming;
  const copy = structuredClone(incoming);
  const previous = new Map(httpNodes(existing).map((n) => [n.id, n.config ?? {}]));
  const seal = (plain: string) => ENCRYPTED_PREFIX + encryptSecret(plain, env);

  for (const node of httpNodes(copy)) {
    const config = node.config;
    if (!config) continue;

    for (const key of SECRET_KEYS) {
      if (!(key in config)) continue;
      const value = config[key];
      if (typeof value !== 'string' || value === '') {
        delete config[key];
        continue;
      }
      if (!/^\*{4,}$/.test(value)) {
        config[key] = seal(value);
        continue;
      }
      const old = previous.get(node.id)?.[key];
      if (typeof old !== 'string' || !old) {
        throw new BadRequestError('Enter the secret again for the new HTTP/Webhook step');
      }
      config[key] = old.startsWith(ENCRYPTED_PREFIX) ? old : seal(old);
    }

    const headerName = String(config.authHeaderName ?? '').trim();
    if (headerName && !isAllowedAuthHeader(headerName, '')) {
      throw new BadRequestError('This auth header name is not allowed');
    }
  }
  return copy;
}

/** Copy of an automation that is safe to return from the API. */
export function maskWorkflowSecrets<T extends { conditions?: unknown }>(automation: T): T {
  const hasToken = Boolean(
    (automation?.conditions as { webhookTokenHash?: unknown } | null | undefined)?.webhookTokenHash
  );
  if (httpNodes(automation?.conditions).length === 0 && !hasToken) return automation;
  const copy = { ...automation, conditions: structuredClone(automation.conditions) };
  if (hasToken) {
    const conditions = copy.conditions as Record<string, unknown>;
    delete conditions.webhookTokenHash;
    conditions.hasWebhookToken = true;
  }
  for (const node of httpNodes(copy.conditions)) {
    for (const key of SECRET_KEYS) {
      if (node.config?.[key]) node.config[key] = SECRET_MASK;
    }
  }
  return copy;
}
