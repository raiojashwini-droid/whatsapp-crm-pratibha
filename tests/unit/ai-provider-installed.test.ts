import { describe, expect, it } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { parseEnv } from '../../src/config/env';
import { AiAgentService } from '../../src/modules/ai-agent/aiAgent.service';

const env = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
});

const check = (saved: object | null, dto: object) => {
  const prisma = { aiAgentConfig: { findUnique: async () => saved } } as unknown as PrismaClient;
  const service = new AiAgentService(() => prisma, env);
  return (
    service as unknown as { assertProvidersInstalled(id: string, dto: object): Promise<void> }
  ).assertProvidersInstalled('c1', dto);
};

describe('AI provider settings', () => {
  it('refuses a newly chosen provider that is not installed', async () => {
    await expect(check(null, { selectedProvider: 'gemini' })).rejects.toThrow('not installed');
    await expect(
      check({ selectedProvider: 'chatgpt' }, { fallbackProvider: 'claude' })
    ).rejects.toThrow('not installed');
  });

  it('accepts installed providers and values that were already saved', async () => {
    await expect(check(null, { selectedProvider: 'chatgpt', fallbackProvider: null })).resolves.toBeUndefined();
    await expect(
      check({ selectedProvider: 'gemini', fallbackProvider: 'claude' }, { selectedProvider: 'gemini', fallbackProvider: 'claude' })
    ).resolves.toBeUndefined();
  });
});
