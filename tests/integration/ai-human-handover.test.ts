import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { resetInMemoryRateLimiters } from '../../src/middleware/rateLimit';
import { AiAgentService, HANDOVER_LIMIT_REPLY, isExplicitHumanHandoverRequest } from '../../src/modules/ai-agent/aiAgent.service';
import { AiProviderRegistry } from '../../src/modules/ai-agent/providers/aiProvider.registry';
import { encryptSecret } from '../../src/common/utils/crypto';
import { ConversationsService } from '../../src/modules/conversations/conversations.service';
import { ReportsService } from '../../src/modules/reports/reports.service';
import { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';
import {
  AI_FAILURE_THRESHOLD,
  AI_UNRESOLVED_THRESHOLD,
  HandoverService,
  UNASSIGNED_REMINDER_MINUTES,
} from '../../src/modules/handover/handover.service';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
});

const CUST_A = '11111111-1111-4111-8111-111111111111';
const CUST_B = '22222222-2222-4222-8222-222222222222';
const ADMIN_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const AGENT_A1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const AGENT_A2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const ADMIN_B = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const AGENT_B = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const CONV_A = 'a1111111-1111-4111-8111-111111111111';
const CONV_B = 'b2222222-2222-4222-8222-222222222222';

type Row = Record<string, any>;

function createMock() {
  const base = (id: string, customerId: string, phone: string): Row => ({
    id, customerId, leadId: null, assignedTo: null, externalContactId: phone, channel: 'WhatsApp',
    aiPaused: false, handoverStatus: 'None', handoverReason: null, handoverNote: null,
    handoverRequestedAt: null, handoverRequestedBy: null, handoverReminderSentAt: null, aiFailureCount: 0,
  });
  const conversations: Row[] = [base(CONV_A, CUST_A, '+15550100001'), base(CONV_B, CUST_B, '+15550100002')];
  const users: Row[] = [
    { id: ADMIN_A, customerId: CUST_A, status: 'Active', deletedAt: null },
    { id: AGENT_A1, customerId: CUST_A, status: 'Active', deletedAt: null },
    { id: AGENT_A2, customerId: CUST_A, status: 'Active', deletedAt: null },
    { id: ADMIN_B, customerId: CUST_B, status: 'Active', deletedAt: null },
    { id: AGENT_B, customerId: CUST_B, status: 'Active', deletedAt: null },
  ];
  const contacts: Row[] = [{ customerId: CUST_A, phone: '+15550100001', name: 'Demo Customer', deletedAt: null }];
  const notifications: Row[] = [];

  const match = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'OR') return (v as Row[]).some((w) => match(row, w));
      if (v && typeof v === 'object' && !(v instanceof Date)) {
        if ('gt' in v) return row[k] > v.gt;
        if ('lte' in v) return row[k] != null && row[k].getTime() <= v.lte.getTime();
        return true;
      }
      return row[k] === v;
    });

  const prisma: any = {
    conversation: {
      findFirst: async ({ where }: any) => conversations.find((c) => match(c, where)) ?? null,
      findMany: async ({ where }: any) => conversations.filter((c) => match(c, where)),
      updateMany: async ({ where, data }: any) => {
        const hit = conversations.filter((c) => match(c, where));
        hit.forEach((c) => Object.assign(c, data));
        return { count: hit.length };
      },
      update: async ({ where, data }: any) => Object.assign(conversations.find((c) => c.id === where.id)!, data),
    },
    user: { findFirst: async ({ where }: any) => users.find((u) => match(u, where)) ?? null },
    lead: { findFirst: async () => null },
    contact: { findFirst: async ({ where }: any) => contacts.find((c) => match(c, where)) ?? null },
    notification: { create: async ({ data }: any) => (notifications.push({ ...data, createdAt: new Date() }), data) },
  };
  return { prisma: prisma as PrismaClient, conversations, notifications };
}

const tok = (sub: string, customerId: string, role: string, tier: string) =>
  signAccessToken({ sub, customerId, role: role as never, dashboardTier: tier as never, email: `${sub}@t.test` }, testEnv);
const adminA = () => tok(ADMIN_A, CUST_A, ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN);
const agentA1 = () => tok(AGENT_A1, CUST_A, ACTIVE_ROLES.AGENT, DASHBOARD_TIERS.AGENT);
const agentA2 = () => tok(AGENT_A2, CUST_A, ACTIVE_ROLES.AGENT, DASHBOARD_TIERS.AGENT);
const adminB = () => tok(ADMIN_B, CUST_B, ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN);

describe('handover service', () => {
  let m: ReturnType<typeof createMock>;
  let svc: HandoverService;
  beforeEach(() => {
    m = createMock();
    svc = new HandoverService(() => m.prisma);
  });
  const conv = () => m.conversations.find((c) => c.id === CONV_A)!;

  it('customer request: pauses AI, stores reason/time, goes Pending, notifies admins once', async () => {
    const out = await svc.requestHandover({ customerId: CUST_A, conversationId: CONV_A, reason: 'customer_request' });
    expect(out).toMatchObject({ created: true, status: 'Pending' });
    expect(conv()).toMatchObject({ aiPaused: true, handoverStatus: 'Pending', handoverReason: 'customer_request' });
    expect(conv().handoverRequestedAt).toBeInstanceOf(Date);
    expect(m.notifications).toHaveLength(1);
    expect(m.notifications[0]).toMatchObject({ customerId: CUST_A, targetRole: 'CUSTOMER_ADMIN', type: 'HANDOVER_REQUESTED' });
    expect(m.notifications[0].message).toContain('Demo Customer');
    expect(m.notifications[0].message).toContain('Pending assignment');
    expect(m.notifications[0].route).toBe(`/inbox?conversationId=${CONV_A}`);
  });

  it('prevents duplicate handovers and duplicate notifications', async () => {
    await svc.requestHandover({ customerId: CUST_A, conversationId: CONV_A, reason: 'customer_request' });
    const again = await svc.requestHandover({ customerId: CUST_A, conversationId: CONV_A, reason: 'ai_detected' });
    expect(again).toMatchObject({ created: false, status: 'AlreadyActive' });
    expect(m.notifications).toHaveLength(1);
    expect(conv().handoverReason).toBe('customer_request');
  });

  it('keeps an existing active assignee and notifies them', async () => {
    conv().assignedTo = AGENT_A1;
    const out = await svc.requestHandover({ customerId: CUST_A, conversationId: CONV_A, reason: 'ai_detected' });
    expect(out.status).toBe('Assigned');
    expect(m.notifications.some((n) => n.userId === AGENT_A1 && n.type === 'HANDOVER_ASSIGNED')).toBe(true);
  });

  it(`allows ${AI_UNRESOLVED_THRESHOLD} unresolved AI answers and hands over on the 4th`, async () => {
    for (let i = 0; i < AI_UNRESOLVED_THRESHOLD; i += 1) {
      expect(await svc.recordAiProblem(CUST_A, CONV_A, 'unresolved')).toBeNull();
      expect(conv().handoverStatus).toBe('None');
      expect(conv().aiFailureCount).toBe(i + 1);
    }
    const out = await svc.recordAiProblem(CUST_A, CONV_A, 'unresolved');
    expect(out?.created).toBe(true);
    expect(conv()).toMatchObject({ handoverStatus: 'Pending', handoverReason: 'ai_unresolved', aiPaused: true });
  });

  it(`hands over after ${AI_FAILURE_THRESHOLD} consecutive AI failures, and a good answer resets the count`, async () => {
    await svc.recordAiProblem(CUST_A, CONV_A, 'failure');
    await svc.resetAiProblems(CUST_A, CONV_A);
    expect(conv().aiFailureCount).toBe(0);
    for (let i = 0; i < AI_FAILURE_THRESHOLD; i += 1) await svc.recordAiProblem(CUST_A, CONV_A, 'failure');
    expect(conv()).toMatchObject({ handoverStatus: 'Pending', handoverReason: 'ai_failures' });
  });

  it('sends a single unassigned reminder after the threshold', async () => {
    const t0 = new Date('2026-12-24T10:00:00Z');
    await svc.requestHandover({ customerId: CUST_A, conversationId: CONV_A, reason: 'customer_request' });
    conv().handoverRequestedAt = t0;
    const early = new Date(t0.getTime() + (UNASSIGNED_REMINDER_MINUTES - 1) * 60_000);
    expect(await svc.runUnassignedReminders(early)).toBe(0);
    const late = new Date(t0.getTime() + (UNASSIGNED_REMINDER_MINUTES + 1) * 60_000);
    expect(await svc.runUnassignedReminders(late)).toBe(1);
    expect(await svc.runUnassignedReminders(late)).toBe(0);
    expect(m.notifications.filter((n) => n.type === 'HANDOVER_UNASSIGNED')).toHaveLength(1);
  });
});

describe('handover API (RBAC + tenant isolation)', () => {
  let app: ReturnType<typeof createApp>;
  let m: ReturnType<typeof createMock>;
  const conv = () => m.conversations.find((c) => c.id === CONV_A)!;
  beforeEach(() => {
    resetInMemoryRateLimiters();
    m = createMock();
    app = createApp({
      env: testEnv,
      conversationsService: {} as never,
      handoverService: new HandoverService(() => m.prisma),
    });
  });
  const post = (path: string, token: string, body: object = {}) =>
    request(app).post(`/api/v1/conversations/${path}`).set('Authorization', `Bearer ${token}`).send(body);

  it('full flow: manual request -> admin assigns -> agent sees it -> admin reassigns -> resume AI', async () => {
    // agent requests handover manually
    const r1 = await post(`${CONV_A}/handover`, agentA1(), { note: 'Customer is upset' });
    expect(r1.status).toBe(201);
    expect(conv()).toMatchObject({ handoverStatus: 'Pending', handoverReason: 'manual', aiPaused: true });

    // duplicate request is a no-op
    const dup = await post(`${CONV_A}/handover`, agentA1());
    expect(dup.body.data.created).toBe(false);
    expect(m.notifications.filter((n) => n.type === 'HANDOVER_REQUESTED')).toHaveLength(1);

    // admin assigns agent 1
    const a1 = await post(`${CONV_A}/handover/assign`, adminA(), { assignedTo: AGENT_A1 });
    expect(a1.status).toBe(200);
    expect(conv()).toMatchObject({ assignedTo: AGENT_A1, handoverStatus: 'Assigned' });
    expect(m.notifications.some((n) => n.userId === AGENT_A1 && n.type === 'HANDOVER_ASSIGNED')).toBe(true);

    // assigned agent can act on it; another agent cannot see it
    expect((await post(`${CONV_A}/handover/take-over`, agentA1())).status).toBe(200);
    expect((await post(`${CONV_A}/handover/take-over`, agentA2())).status).toBe(404);

    // admin reassigns to agent 2; previous assignee is told
    const a2 = await post(`${CONV_A}/handover/assign`, adminA(), { assignedTo: AGENT_A2 });
    expect(a2.status).toBe(200);
    expect(conv().assignedTo).toBe(AGENT_A2);
    expect(m.notifications.some((n) => n.userId === AGENT_A1 && n.type === 'HANDOVER_REASSIGNED')).toBe(true);

    // previous agent can no longer resume AI; assigned agent can
    expect((await post(`${CONV_A}/handover/resume-ai`, agentA1())).status).toBe(404);
    const resumed = await post(`${CONV_A}/handover/resume-ai`, agentA2());
    expect(resumed.status).toBe(200);
    expect(conv()).toMatchObject({ aiPaused: false, handoverStatus: 'None', handoverReason: null });
  });

  it('agents cannot assign or reassign', async () => {
    const res = await post(`${CONV_A}/handover/assign`, agentA1(), { assignedTo: AGENT_A2 });
    expect(res.status).toBe(403);
    expect(conv().assignedTo).toBeNull();
  });

  it('an unassigned pending handover can be taken over by an agent, which notifies admins', async () => {
    await post(`${CONV_A}/handover`, adminA());
    const res = await post(`${CONV_A}/handover/take-over`, agentA2());
    expect(res.status).toBe(200);
    expect(conv()).toMatchObject({ assignedTo: AGENT_A2, handoverStatus: 'Assigned' });
    expect(m.notifications.some((n) => n.type === 'HANDOVER_ASSIGNED' && n.targetRole === 'CUSTOMER_ADMIN')).toBe(true);
  });

  it('allows an AGENT to resume AI when unassigned and handoverStatus is None, but still forbids Pending', async () => {
    // Manual reply paused AI on an unassigned conversation without creating a handover
    conv().aiPaused = true;
    conv().assignedTo = null;
    conv().handoverStatus = 'None';
    conv().aiFailureCount = 2;

    const ok = await post(`${CONV_A}/handover/resume-ai`, agentA1());
    expect(ok.status).toBe(200);
    expect(conv()).toMatchObject({ aiPaused: false, handoverStatus: 'None', aiFailureCount: 0 });

    // Unassigned Pending handover remains forbidden for an AGENT until taken over or assigned
    await post(`${CONV_A}/handover`, adminA());
    expect(conv()).toMatchObject({ handoverStatus: 'Pending', assignedTo: null, aiPaused: true });
    const denied = await post(`${CONV_A}/handover/resume-ai`, agentA1());
    expect(denied.status).toBe(403);
    expect(conv().aiPaused).toBe(true);
  });

  it('rejects assignees from another workspace and inactive users', async () => {
    const cross = await post(`${CONV_A}/handover/assign`, adminA(), { assignedTo: AGENT_B });
    expect(cross.status).toBe(400);
    expect(conv().assignedTo).toBeNull();
  });

  it('enforces strict tenant isolation on every handover action', async () => {
    for (const path of ['handover', 'handover/assign', 'handover/take-over', 'handover/resume-ai']) {
      const res = await post(`${CONV_A}/${path}`, adminB(), path === 'handover/assign' ? { assignedTo: ADMIN_B } : {});
      expect(res.status).toBe(404);
    }
    expect(conv()).toMatchObject({ handoverStatus: 'None', aiPaused: false, assignedTo: null });
    expect(m.notifications).toHaveLength(0);
  });

  it('requires authentication', async () => {
    const res = await request(app).post(`/api/v1/conversations/${CONV_A}/handover`).send({});
    expect(res.status).toBe(401);
  });
});

describe('AI stops replying after handover', () => {
  it('does not generate or send a reply for a paused conversation', async () => {
    const m = createMock();
    const send = vi.fn();
    const ai = new AiAgentService(() => m.prisma, testEnv, undefined, { sendDirectMessage: send } as never);
    const handover = new HandoverService(() => m.prisma);
    await handover.requestHandover({ customerId: CUST_A, conversationId: CONV_A, reason: 'customer_request' });
    const paused = m.conversations.find((c) => c.id === CONV_A)!.aiPaused;

    await ai.handleInboundWhatsAppMessage({
      customerId: CUST_A,
      conversationId: CONV_A,
      fromPhone: '+15550100001',
      bodyText: 'Hello again',
      aiPaused: paused,
      optedOut: false,
    } as never);
    expect(send).not.toHaveBeenCalled();
  });

  it('triggers on explicit human/agent/manager requests without false-positives on ordinary sentences', () => {
    expect(isExplicitHumanHandoverRequest('Please connect me to a human agent')).toBe(true);
    expect(isExplicitHumanHandoverRequest('Can I speak with a manager?')).toBe(true);
    expect(isExplicitHumanHandoverRequest('Please call me back')).toBe(true);

    expect(isExplicitHumanHandoverRequest('What does your AI agent cost?')).toBe(false);
    expect(isExplicitHumanHandoverRequest('I work as a sales manager at Acme')).toBe(false);
    expect(isExplicitHumanHandoverRequest('Tell me about human resources software')).toBe(false);
  });

  it('WhatsApp: strips [OFF_TOPIC]/[GREETING], greets without resetting count, resets on business answer, and hands over on 4th message without calling AI', async () => {
    const m = createMock();
    const conv = () => m.conversations.find((c) => c.id === CONV_A)!;
    const prisma: any = {
      ...m.prisma,
      aiAgentConfig: { findUnique: async () => ({ customerId: CUST_A, agentEnabled: true, selectedProvider: 'chatgpt', monthlySpendCapUsd: 50, settings: {} }) },
      aiKnowledgeItem: { findMany: async () => [{ type: 'faq', title: 'Hours', content: 'Open 9-5' }] },
      customer: { findFirst: async () => ({ companyName: 'Acme', industry: 'SaaS' }) },
      message: { findMany: async () => [] },
      aiActivityLog: { findFirst: async () => null, findMany: async () => [], create: async () => ({}) },
    };
    const replies = [
      'I can only help with Acme questions. [OFF_TOPIC]',
      'Thanks for reaching out! [GREETING]',
      'Our hours are 9-5.',
      'Sorry, I do not have that info. [UNRESOLVED]',
      'I can only help with Acme questions. [OFF_TOPIC]',
      'I can only help with Acme questions. [OFF_TOPIC]',
    ];
    const generateCompletion = vi.fn(async () => ({
      reply: replies.shift()!,
      model: 'gpt-4o-mini',
      provider: 'chatgpt' as const,
      promptTokens: 10,
      completionTokens: 10,
      estimatedCostUsd: 0.0001,
    }));
    const registry = new AiProviderRegistry('gpt-4o-mini');
    registry.register({ id: 'chatgpt', generateCompletion });
    const sendDirectMessage = vi.fn(async () => ({ ok: true, messageId: 'm-out' }));
    const ai = new AiAgentService(() => prisma, { ...testEnv, OPENAI_API_KEY: 'sk-test-123' }, registry, { sendDirectMessage } as never);

    const inbound = (bodyText: string) =>
      ai.handleInboundWhatsAppMessage({
        customerId: CUST_A,
        conversationId: CONV_A,
        fromPhone: '+15550100001',
        bodyText,
        aiPaused: conv().aiPaused,
        optedOut: false,
      } as never);

    // 1. Off-topic -> count = 1, [OFF_TOPIC] stripped
    await inbound('Who won the cricket match?');
    expect(conv().aiFailureCount).toBe(1);
    expect(sendDirectMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        body: expect.stringContaining('I can only help with Acme questions.'),
      })
    );
    expect(sendDirectMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        body: expect.not.stringContaining('[OFF_TOPIC]'),
      })
    );

    // 2. Greeting -> must NOT increment or reset count (stays 1)
    await inbound('Thanks!');
    expect(conv().aiFailureCount).toBe(1);
    expect(sendDirectMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        body: expect.stringContaining('Thanks for reaching out!'),
      })
    );
    expect(sendDirectMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        body: expect.not.stringContaining('[GREETING]'),
      })
    );

    // 3. Answered business question -> resets count to 0
    await inbound('What are your hours?');
    expect(conv().aiFailureCount).toBe(0);

    // 4-6. Three consecutive unresolved/off-topic replies -> count 1, 2, 3 (still in AI mode)
    await inbound('Unknown question');
    await inbound('Tell me a joke');
    await inbound('2+2?');
    expect(conv().aiFailureCount).toBe(3);
    expect(conv().handoverStatus).toBe('None');
    expect(generateCompletion).toHaveBeenCalledTimes(6);

    // 7. 4th message -> switches to human mode WITHOUT calling AI and sends fixed notice once
    await inbound('Another unrelated question');
    expect(generateCompletion).toHaveBeenCalledTimes(6);
    expect(conv()).toMatchObject({ handoverStatus: 'Pending', handoverReason: 'ai_unresolved', aiPaused: true });
    expect(sendDirectMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ body: HANDOVER_LIMIT_REPLY, senderType: 'AI' })
    );
    expect(sendDirectMessage).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining('Our hours are 9-5.'), senderType: 'AI' })
    );
    expect(sendDirectMessage).toHaveBeenCalledTimes(7);

    // Resume AI -> count starts from 0
    await new HandoverService(() => prisma).resumeAi(CONV_A, {
      userId: ADMIN_A, role: ACTIVE_ROLES.CUSTOMER_ADMIN, dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN, tenantCustomerId: CUST_A,
    });
    expect(conv().aiFailureCount).toBe(0);
  });

  it('keeps greeting/thanks neutral via isGreetingOrThanksMessage even when the model omits [GREETING]', async () => {
    const m = createMock();
    const conv = () => m.conversations.find((c) => c.id === CONV_A)!;
    const prisma: any = {
      ...m.prisma,
      aiAgentConfig: { findUnique: async () => ({ customerId: CUST_A, agentEnabled: true, selectedProvider: 'chatgpt', monthlySpendCapUsd: 50, settings: {} }) },
      aiKnowledgeItem: { findMany: async () => [{ type: 'faq', title: 'Hours', content: 'Open 9-5' }] },
      customer: { findFirst: async () => ({ companyName: 'Acme', industry: 'SaaS' }) },
      message: { findMany: async () => [] },
      aiActivityLog: { findFirst: async () => null, findMany: async () => [], create: async () => ({}) },
    };
    const replies = [
      'I can only help with Acme questions. [OFF_TOPIC]',
      'You are welcome! Let me know if you have any questions.', // intentionally omits [GREETING]
      'Hello! How can I assist you today?', // intentionally omits [GREETING]
      'Our hours are 9-5.',
    ];
    const generateCompletion = vi.fn(async () => ({
      reply: replies.shift()!,
      model: 'gpt-4o-mini',
      provider: 'chatgpt' as const,
      promptTokens: 10,
      completionTokens: 10,
      estimatedCostUsd: 0.0001,
    }));
    const registry = new AiProviderRegistry('gpt-4o-mini');
    registry.register({ id: 'chatgpt', generateCompletion });
    const sendDirectMessage = vi.fn(async () => ({ ok: true, messageId: 'm-out' }));
    const ai = new AiAgentService(() => prisma, { ...testEnv, OPENAI_API_KEY: 'sk-test-123' }, registry, { sendDirectMessage } as never);

    const inbound = (bodyText: string) =>
      ai.handleInboundWhatsAppMessage({
        customerId: CUST_A,
        conversationId: CONV_A,
        fromPhone: '+15550100001',
        bodyText,
        aiPaused: conv().aiPaused,
        optedOut: false,
      } as never);

    await inbound('Who won the match?');
    expect(conv().aiFailureCount).toBe(1);

    await inbound('Thanks!');
    expect(conv().aiFailureCount).toBe(1);

    await inbound('Hi there');
    expect(conv().aiFailureCount).toBe(1);

    await inbound('What are your hours?');
    expect(conv().aiFailureCount).toBe(0);
  });

  it('does not run unresolved-limit handover when agentEnabled is false (WhatsApp and Telegram)', async () => {
    const m = createMock();
    const conv = () => m.conversations.find((c) => c.id === CONV_A)!;
    conv().aiFailureCount = AI_UNRESOLVED_THRESHOLD;
    const prisma: any = {
      ...m.prisma,
      aiAgentConfig: { findUnique: async () => ({ customerId: CUST_A, agentEnabled: false, selectedProvider: 'chatgpt', monthlySpendCapUsd: 50, settings: {} }) },
      aiKnowledgeItem: { findMany: async () => [] },
      customer: { findFirst: async () => ({ companyName: 'Acme', industry: 'SaaS' }) },
      channelAccount: { findFirst: async () => ({ botTokenEncrypted: encryptSecret('123456:ABC-DEF', testEnv) }) },
      message: { findMany: async () => [], create: async () => ({}) },
      aiActivityLog: { findFirst: async () => null, findMany: async () => [], create: async () => ({}) },
    };
    const generateCompletion = vi.fn();
    const registry = new AiProviderRegistry('gpt-4o-mini');
    registry.register({ id: 'chatgpt', generateCompletion });
    const sendDirectMessage = vi.fn();
    const tgSend = vi.fn();
    const ai = new AiAgentService(
      () => prisma,
      { ...testEnv, OPENAI_API_KEY: 'sk-test-123' },
      registry,
      { sendDirectMessage } as never,
      { sendMessage: tgSend } as never
    );

    await ai.handleInboundWhatsAppMessage({
      customerId: CUST_A,
      conversationId: CONV_A,
      fromPhone: '+15550100001',
      bodyText: 'Another off-topic message',
      aiPaused: false,
      optedOut: false,
    } as never);
    expect(conv()).toMatchObject({ handoverStatus: 'None', aiPaused: false, aiFailureCount: AI_UNRESOLVED_THRESHOLD });
    expect(sendDirectMessage).not.toHaveBeenCalled();
    expect(generateCompletion).not.toHaveBeenCalled();

    conv().channel = 'Telegram';
    await ai.handleInboundTelegramMessage({
      customerId: CUST_A,
      channelAccountId: 'chan-tg-1',
      conversationId: CONV_A,
      chatId: '998877',
      bodyText: 'Another off-topic message',
      aiPaused: false,
      optedOut: false,
    });
    expect(conv()).toMatchObject({ handoverStatus: 'None', aiPaused: false, aiFailureCount: AI_UNRESOLVED_THRESHOLD });
    expect(tgSend).not.toHaveBeenCalled();
    expect(generateCompletion).not.toHaveBeenCalled();
  });

  it('sendDirectMessage defaults senderType to Agent, supports AI, reports include AI, and lastAgentReplyAt stays human-only', async () => {
    const createdMessages: Row[] = [];
    const dispatchPrisma: any = {
      channelAccount: {
        findFirst: async () => ({
          id: 'ch-1',
          customerId: CUST_A,
          channelType: 'WhatsApp',
          status: 'connected',
          phoneNumberId: 'pn-1',
          wabaId: 'waba-1',
          accessTokenEncrypted: encryptSecret('wa-token', testEnv),
        }),
      },
      conversation: {
        upsert: async () => ({ id: CONV_A, customerId: CUST_A, optedOut: false }),
      },
      message: {
        create: async ({ data }: any) => {
          const rec = { id: `m-${createdMessages.length + 1}`, ...data };
          createdMessages.push(rec);
          return rec;
        },
        update: async ({ where, data }: any) => {
          const rec = createdMessages.find((r) => r.id === where.id)!;
          Object.assign(rec, data);
          return rec;
        },
      },
    };
    const metaClient: any = {
      sendWhatsAppMessage: vi.fn(async () => ({ externalMessageId: 'wamid.1' })),
    };
    const walletService: any = {
      deductForMessage: vi.fn(async () => ({ ok: true, deducted: 0, held: 0 })),
    };
    const quotaService: any = {
      reserve: vi.fn(async () => ({ ok: true })),
      consume: vi.fn(async () => {}),
      release: vi.fn(async () => {}),
    };
    const dispatch = new WhatsAppDispatchService(
      () => dispatchPrisma,
      { ...testEnv, ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars' },
      metaClient,
      walletService,
      {},
      quotaService
    );
    // Match the encryption key used to encrypt accessTokenEncrypted above
    dispatchPrisma.channelAccount.findFirst = async () => ({
      id: 'ch-1',
      customerId: CUST_A,
      channelType: 'WhatsApp',
      status: 'connected',
      phoneNumberId: 'pn-1',
      wabaId: 'waba-1',
      accessTokenEncrypted: encryptSecret('wa-token', {
        ...testEnv,
        ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
      }),
    });

    await dispatch.sendDirectMessage({ customerId: CUST_A, phone: '+15550100001', type: 'text', body: 'Human/default send' });
    await dispatch.sendDirectMessage({ customerId: CUST_A, phone: '+15550100001', type: 'text', body: 'AI reply', senderType: 'AI' });
    expect(createdMessages[0]!.senderType).toBe('Agent');
    expect(createdMessages[1]!.senderType).toBe('AI');

    // Reports overview outboundMessages must include both Agent and AI
    const countWheres: Row[] = [];
    const reportsPrisma: any = {
      message: {
        count: async ({ where }: any) => {
          countWheres.push(where);
          return where.senderType?.in?.includes('AI') ? 5 : 10;
        },
      },
      campaign: { findMany: async () => [] },
      automation: { findMany: async () => [] },
      automationExecution: { findMany: async () => [] },
      lead: { findMany: async () => [] },
      walletTransaction: { findMany: async () => [] },
      customer: { findMany: async () => [] },
    };
    const overview = await new ReportsService(() => reportsPrisma).getOverviewReports(CUST_A);
    expect(overview.messageUsage.outboundMessages).toBe(5);
    expect(countWheres[1]).toMatchObject({ customerId: CUST_A, senderType: { in: ['Agent', 'AI'] }, isInternalNote: false });

    // ConversationsService.list must keep lastAgentReplyAt scoped to human senderType: 'Agent' only
    let capturedInclude: any = null;
    const convPrisma: any = {
      conversation: {
        findMany: async ({ include }: any) => {
          capturedInclude = include;
          return [{ id: CONV_A, customerId: CUST_A, externalContactId: '15550100001', messages: [] }];
        },
        count: async () => 1,
      },
    };
    const listed = await new ConversationsService(() => convPrisma, testEnv).list(
      { page: 1, limit: 20 } as never,
      { userId: ADMIN_A, role: ACTIVE_ROLES.CUSTOMER_ADMIN, dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN, tenantCustomerId: CUST_A }
    );
    expect(capturedInclude.messages.where).toEqual({ senderType: 'Agent', isInternalNote: false });
    expect(listed.items[0]!.lastAgentReplyAt).toBeNull();
  });

  it('Telegram: allows 3 off-topic/unresolved replies and hands over on 4th message without calling AI', async () => {
    const m = createMock();
    const conv = () => m.conversations.find((c) => c.id === CONV_A)!;
    conv().channel = 'Telegram';
    conv().externalContactId = '998877';
    const createdMsgs: any[] = [];
    const prisma: any = {
      ...m.prisma,
      aiAgentConfig: { findUnique: async () => ({ customerId: CUST_A, agentEnabled: true, selectedProvider: 'chatgpt', monthlySpendCapUsd: 50, settings: {} }) },
      aiKnowledgeItem: { findMany: async () => [] },
      customer: { findFirst: async () => ({ companyName: 'Acme', industry: 'SaaS' }) },
      channelAccount: {
        findFirst: async () => ({ botTokenEncrypted: encryptSecret('123456:ABC-DEF', testEnv) }),
      },
      message: {
        findMany: async () => [],
        create: async ({ data }: any) => {
          createdMsgs.push(data);
          return { id: `tg-${createdMsgs.length}`, ...data };
        },
      },
      aiActivityLog: { findFirst: async () => null, findMany: async () => [], create: async () => ({}) },
    };
    const generateCompletion = vi.fn(async () => ({
      reply: 'I can only help with Acme questions. [OFF_TOPIC]',
      model: 'gpt-4o-mini',
      provider: 'chatgpt' as const,
      promptTokens: 10,
      completionTokens: 10,
      estimatedCostUsd: 0.0001,
    }));
    const registry = new AiProviderRegistry('gpt-4o-mini');
    registry.register({ id: 'chatgpt', generateCompletion });
    const tgSend = vi.fn(async () => ({ messageId: 101 }));
    const ai = new AiAgentService(
      () => prisma,
      { ...testEnv, OPENAI_API_KEY: 'sk-test-123' },
      registry,
      undefined,
      { sendMessage: tgSend } as never
    );

    const inboundTg = (bodyText: string) =>
      ai.handleInboundTelegramMessage({
        customerId: CUST_A,
        channelAccountId: 'chan-tg-1',
        conversationId: CONV_A,
        chatId: '998877',
        bodyText,
        aiPaused: conv().aiPaused,
        optedOut: false,
      });

    await inboundTg('Off-topic 1');
    await inboundTg('Off-topic 2');
    await inboundTg('Off-topic 3');
    expect(conv().aiFailureCount).toBe(3);
    expect(conv().handoverStatus).toBe('None');
    expect(generateCompletion).toHaveBeenCalledTimes(3);

    // 4th message -> hands over without calling AI and sends fixed notice once
    await inboundTg('Off-topic 4');
    expect(generateCompletion).toHaveBeenCalledTimes(3);
    expect(conv()).toMatchObject({ handoverStatus: 'Pending', handoverReason: 'ai_unresolved', aiPaused: true });
    expect(tgSend).toHaveBeenCalledTimes(4);
    expect(tgSend).toHaveBeenLastCalledWith('123456:ABC-DEF', '998877', HANDOVER_LIMIT_REPLY);
  });
});
