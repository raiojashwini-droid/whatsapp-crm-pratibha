/** The AI disclosure reaches each conversation once, only when the workspace has set it. */
import { DEFAULT_DISCLOSURE_TEXT } from '../../src/modules/ai-agent/aiEvaluation';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { parseEnv } from '../../src/config/env';
import { AiAgentService } from '../../src/modules/ai-agent/aiAgent.service';
import type { AiProviderRegistry } from '../../src/modules/ai-agent/providers/aiProvider.registry';
import type { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
  OPENAI_API_KEY: 'sk-test-openai-key-123456',
});

async function replies(settings: Record<string, unknown>) {
  const logs: Array<{ conversationId: string; status: string; details: string }> = [];
  const send = vi.fn().mockResolvedValue({ ok: true, messageId: 'm1' });
  const prisma = {
    customer: { findFirst: async () => ({ companyName: 'Apex Clinic' }) },
    aiAgentConfig: { findUnique: async () => ({ agentEnabled: true, settings }) },
    aiKnowledgeItem: { findMany: async () => [] },
    conversation: {
      findFirst: async () => ({ aiPaused: false, aiFailureCount: 0, handoverStatus: 'None' }),
      updateMany: async () => ({ count: 1 }),
    },
    message: { findMany: async () => [] },
    aiActivityLog: {
      create: async ({ data }: { data: (typeof logs)[number] }) => logs.push(data),
      findMany: async () => [],
      findFirst: async ({ where }: { where: { conversationId: string; details: { contains: string } } }) =>
        logs.find(
          (l) =>
            l.conversationId === where.conversationId &&
            l.status === 'Success' &&
            l.details.includes(where.details.contains)
        ) ?? null,
    },
  } as unknown as PrismaClient;
  const registry = {
    getProvider: () => ({
      generateCompletion: async () => ({
        reply: 'We open at 9.',
        provider: 'chatgpt',
        model: 'test',
        promptTokens: 1,
        completionTokens: 1,
        estimatedCostUsd: 0,
      }),
    }),
  } as unknown as AiProviderRegistry;
  const service = new AiAgentService(() => prisma, testEnv, registry, {
    sendDirectMessage: send,
  } as unknown as WhatsAppDispatchService);

  for (const conversationId of ['conv-1', 'conv-1', 'conv-2']) {
    await service.handleInboundWhatsAppMessage({
      customerId: 'cust-1',
      conversationId,
      fromPhone: '+919876500001',
      bodyText: 'Hi',
      aiPaused: false,
      optedOut: false,
    });
  }
  return send.mock.calls.map((call) => (call[0] as { body: string }).body);
}

describe('AI disclosure to customers', () => {
  it('is shown with the first reply of each conversation only', async () => {
    const text = 'You are chatting with an AI.';
    expect(await replies({ disclosureBannerText: text })).toEqual([
      `${text}\n\nWe open at 9.`,
      'We open at 9.',
      `${text}\n\nWe open at 9.`,
    ]);
  });

  it('changes nothing when switched off', async () => {
    const plain = ['We open at 9.', 'We open at 9.', 'We open at 9.'];
    expect(await replies({ disclosuresEnabled: false, disclosureBannerText: 'AI' })).toEqual(plain);
  });

  it('sends the default text the settings screen shows when none was saved', async () => {
    const first = `${DEFAULT_DISCLOSURE_TEXT}\n\nWe open at 9.`;
    expect((await replies({}))[0]).toBe(first);
    expect((await replies({ disclosureBannerText: '  ' }))[0]).toBe(first);
  });
});
