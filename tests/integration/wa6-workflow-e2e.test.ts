/** Builder API to inbound webhook to reply to outbound call, with fakes for every outside system. */
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import type { TransportRequest } from '../../src/common/utils/safePublicFetch';
import { parseEnv } from '../../src/config/env';
import { resetInMemoryRateLimiters } from '../../src/middleware/rateLimit';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import type { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';
import { memoryPrisma, type Row } from '../helpers/memoryPrisma';

const env = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
});
const CUST = '11111111-1111-4111-8111-111111111111';
const PHONE = '+919876500001';

const node = (id: string, type: string, config: Row = {}) => ({ id, type, label: id, config });
const edge = (source: string, target: string, condition = 'default') => ({
  id: `${source}-${target}`,
  source,
  target,
  condition,
});
const workflowGraph = {
  version: 1,
  nodes: [
    node('t', 'trigger', { eventType: 'webhook.inbound' }),
    node('lookup', 'http', { method: 'GET', url: 'https://erp.example.com/order' }),
    node('ask', 'action', { message: 'Order {{response_orderNo}} is ready. Collect today?' }),
    node('w', 'wait', { timeoutMinutes: 60 }),
    node('tell', 'webhook', { url: 'https://erp.example.com/answer', bodyTemplate: '{"answer":"{{replyText}}"}' }),
  ],
  edges: [edge('t', 'lookup'), edge('lookup', 'ask'), edge('ask', 'w'), edge('w', 'tell')],
};

function setup() {
  const db = memoryPrisma({
    contact: [{ customerId: CUST, phone: PHONE, name: 'Asha', consentStatus: 'Opted_In' }],
    conversation: [
      { customerId: CUST, channel: 'WhatsApp', externalContactId: '919876500001', lastInboundAt: new Date(), aiPaused: false, handoverStatus: 'None', optedOut: false },
    ],
  });
  // The fake keeps ids short; automations need real UUIDs for the webhook address.
  const create = db.prisma.automation.create.bind(db.prisma.automation);
  db.prisma.automation.create = (async (args: { data: Row }) => {
    const row = await create(args as never);
    row.id = '22222222-2222-4222-8222-222222222222';
    return row;
  }) as never;

  const answers: Array<{ status: number; body: string }> = [];
  const calls: TransportRequest[] = [];
  const transport = vi.fn(async (req: TransportRequest) => {
    calls.push(req);
    const next = answers.shift() ?? { status: 200, body: '{"orderNo":"A-17"}' };
    return { status: next.status, headers: {}, body: Buffer.from(next.body), truncated: false };
  });
  const sends = vi.fn(async (_params: Row) => ({ ok: true, messageId: 'm1' }));
  const service = new AutomationsService(
    () => db.prisma,
    { sendDirectMessage: sends } as unknown as WhatsAppDispatchService,
    { env, transport, lookup: async () => [{ address: '93.184.216.34', family: 4 }] }
  );
  const app = createApp({ env, automationsService: service });
  const auth = `Bearer ${signAccessToken(
    { sub: 'u1', customerId: CUST, role: ACTIVE_ROLES.CUSTOMER_ADMIN, dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN, email: 'a@example.com' },
    env
  )}`;

  async function build(status = 'Active') {
    const made = await request(app)
      .post('/api/v1/automations')
      .set('Authorization', auth)
      .send({ name: 'Order pickup', type: 'visual_workflow', triggerType: 'EXTERNAL_EVENT', status, conditions: { workflowGraph } });
    expect(made.status).toBe(201);
    const id = made.body.data.id as string;
    const token = await request(app).post(`/api/v1/automations/${id}/webhook-token`).set('Authorization', auth);
    expect(token.status).toBe(201);
    return { id, token: token.body.data.token as string, path: `/api/v1${token.body.data.path}` };
  }
  const post = (path: string, token: string, body: object) =>
    request(app).post(path).set('X-Workflow-Token', token).send(body);
  return { ...db, app, auth, service, sends, calls, answers, build, post };
}

describe('inbound webhook', () => {
  beforeEach(() => resetInMemoryRateLimiters());

  it('runs the whole workflow: webhook in, HTTP, message, reply, webhook out', async () => {
    const world = setup();
    const { path, token } = await world.build();

    const started = await world.post(path, token, { phone: PHONE, name: 'Asha', eventId: 'ord-1' });
    expect(started.status).toBe(202);
    expect(world.sends.mock.calls[0]![0]!.body).toBe('Order A-17 is ready. Collect today?');

    const again = await world.post(path, token, { phone: PHONE, eventId: 'ord-1' });
    expect(again.body.data.status).toBe('skipped');
    expect(world.sends).toHaveBeenCalledTimes(1);

    const held = await world.service.handleWorkflowReply({ customerId: CUST, phone: PHONE, text: 'Yes "today"' });
    expect(held).toBe(true);
    const outbound = world.calls.at(-1)!;
    expect(JSON.parse(String(outbound.body))).toEqual({ answer: 'Yes "today"' });
    expect(outbound.headers['X-WCRM-Idempotency-Key']).toBeTruthy();
    expect(world.rows('workflowRun')[0]).toMatchObject({ status: 'Done', activeKey: null });
  });

  it('needs the right token and a switched-on workflow, and never returns the stored hash', async () => {
    const world = setup();
    const { id, path, token } = await world.build();
    expect((await world.post(path, 'wf_wrong', { phone: PHONE })).status).toBe(401);
    expect((await request(world.app).post(path).send({ phone: PHONE })).status).toBe(401);
    expect((await world.post(path.replace(id, 'nope'), token, { phone: PHONE })).status).toBe(401);
    expect((await world.post(path, token, { phone: PHONE, admin: true })).status).toBe(400);

    const list = await request(world.app).get('/api/v1/automations').set('Authorization', world.auth);
    expect(list.body.data[0].conditions).toMatchObject({ hasWebhookToken: true });
    expect(JSON.stringify(list.body)).not.toContain('webhookTokenHash');

    await request(world.app).patch(`/api/v1/automations/${id}`).set('Authorization', world.auth).send({ status: 'Paused' });
    expect((await world.post(path, token, { phone: PHONE })).status).toBe(409);
    expect(world.sends).not.toHaveBeenCalled();
  });

  it('is rate limited', async () => {
    const world = setup();
    const { path } = await world.build();
    for (let i = 0; i < 60; i += 1) await world.post(path, 'wf_wrong', { phone: PHONE });
    expect((await world.post(path, 'wf_wrong', { phone: PHONE })).status).toBe(429);
  });

  it('retries a temporary HTTP error from the database, then carries on', async () => {
    const world = setup();
    const { path, token } = await world.build();
    world.answers.push({ status: 503, body: '' });
    await world.post(path, token, { phone: PHONE });
    expect(world.sends).not.toHaveBeenCalled();
    expect(world.rows('workflowRun')[0]).toMatchObject({ status: 'Ready', nodeId: 'lookup' });

    await world.service.workflows.processDue(new Date(Date.now() + 2 * 60_000));
    expect(world.sends).toHaveBeenCalledTimes(1);
    expect(world.rows('workflowRun')[0]).toMatchObject({ status: 'Waiting' });
  });

  it('gives up after three tries and does not retry a permanent error', async () => {
    for (const [status, tries] of [[500, 3], [404, 1]] as const) {
      resetInMemoryRateLimiters();
      const world = setup();
      const { path, token } = await world.build();
      world.answers.push(...Array.from({ length: 3 }, () => ({ status, body: '' })));
      await world.post(path, token, { phone: PHONE });
      for (let minute = 2; minute <= 30; minute += 7) {
        await world.service.workflows.processDue(new Date(Date.now() + minute * 60_000));
      }
      expect(world.calls).toHaveLength(tries);
      expect(world.rows('workflowRun')[0]).toMatchObject({ status: 'Failed', activeKey: null });
      expect(world.sends).not.toHaveBeenCalled();
    }
  });
});
