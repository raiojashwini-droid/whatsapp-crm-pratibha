/** Real webhook payloads through to the workflow engine and the AI hook. No database, no sends. */
import { describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../../src/config/env';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import { WebhooksService } from '../../src/modules/webhooks/webhooks.service';
import type { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';
import { memoryPrisma, type Row } from '../helpers/memoryPrisma';

const env = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
});
const CUST = 'cust-1';
const PHONE = '919876500001';
const HOUR = 60 * 60_000;

const node = (id: string, type: string, config: Row = {}) => ({ id, type, label: id, config });
const edge = (source: string, target: string, condition = 'default') => ({
  id: `${source}-${target}-${condition}`,
  source,
  target,
  condition,
});
const say = (id: string, message: string) => node(id, 'action', { message });
const flow = (nodes: Row[], edges: Row[]) => ({
  customerId: CUST,
  name: 'Flow',
  status: 'Active',
  templateId: null,
  quietHours: null,
  conditions: { workflowLive: { since: 'x' }, workflowGraph: { version: 1, nodes, edges } },
});

/** Ask, wait, then answer "yes" or (optionally) anything else, or remind after silence. */
const asking = (fallback = false) =>
  flow(
    [
      node('t', 'trigger', { eventType: 'lead.created' }),
      say('ask', 'Shall we book?'),
      node('w', 'wait', { timeoutMinutes: 60, keywords: 'yes' }),
      say('booked', 'Booked'),
      say('other', 'We will call you'),
      say('nudge', 'Still there?'),
    ],
    [
      edge('t', 'ask'),
      edge('ask', 'w'),
      edge('w', 'booked', 'matched'),
      ...(fallback ? [edge('w', 'other', 'fallback')] : []),
      edge('w', 'nudge', 'timeout'),
    ]
  );

function setup(automations: Row[]) {
  const db = memoryPrisma({
    automation: automations,
    channelAccount: [{ customerId: CUST, channelType: 'WhatsApp', phoneNumberId: 'pn', status: 'connected' }],
    contact: [{ customerId: CUST, phone: `+${PHONE}`, name: 'Asha', consentStatus: 'Opted_In' }],
  });
  const sends = vi.fn(async (_params: Row) => ({ ok: true, messageId: 'm1' }));
  const boot = () => {
    const engine = new AutomationsService(() => db.prisma, {
      sendDirectMessage: sends,
    } as unknown as WhatsAppDispatchService);
    const webhooks = new WebhooksService(() => db.prisma, env);
    const ai = vi.fn(async (_payload: Row) => {});
    const followUps = vi.fn(async (_payload: Row) => {});
    webhooks.setInboundWorkflowHandler((p) => engine.handleWorkflowReply(p));
    webhooks.setInboundMessageHandler(ai);
    webhooks.setInboundReplyHandler(followUps);
    let count = 0;
    const receive = async (message: Row) => {
      await (webhooks as unknown as { processMetaWebhook: (p: unknown) => Promise<unknown> }).processMetaWebhook({
        object: 'whatsapp_business_account',
        entry: [{ id: 'waba', changes: [{ field: 'messages', value: {
          metadata: { phone_number_id: 'pn' },
          contacts: [{ wa_id: PHONE, profile: { name: 'Asha' } }],
          messages: [{ id: `wamid.${(count += 1)}.${Math.random()}`, from: PHONE, timestamp: '1900000000', ...message }],
        } }] }],
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    const text = (body: string) => receive({ type: 'text', text: { body } });
    return { engine, ai, followUps, receive, text };
  };
  const bodies = () => sends.mock.calls.map((c) => c[0]!.body);
  const run = () => db.rows('workflowRun')[0]!;
  return { ...db, sends, bodies, run, boot, ...boot() };
}
type World = ReturnType<typeof setup>;

/** A contact who has been asked the question and has not answered. */
async function waiting(world: World) {
  await world.text('hello');
  world.ai.mockClear();
  await world.engine.fireEventTrigger({
    customerId: CUST,
    eventType: 'lead.created',
    recipientName: 'Asha',
    recipientPhone: PHONE,
  });
  expect(world.run()).toMatchObject({ status: 'Waiting', nodeId: 'w' });
}

describe('a waiting workflow answers the reply, and the AI stays quiet', () => {
  it.each([
    ['text', { type: 'text', text: { body: 'Yes please' } }],
    ['template button', { type: 'button', button: { text: 'Yes', payload: 'BOOK' } }],
    ['reply button', { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'b1', title: 'Yes' } } }],
  ])('branches on a %s', async (_name, message) => {
    const world = setup([asking()]);
    await waiting(world);
    await world.receive(message);
    expect(world.bodies()).toEqual(['Shall we book?', 'Booked']);
    expect(world.ai).not.toHaveBeenCalled();
    expect(world.followUps).toHaveBeenCalled();
    expect(world.run()).toMatchObject({ status: 'Done', activeKey: null });
    await world.text('thanks');
    expect(world.ai).toHaveBeenCalledTimes(1);
  });

  it('matches whole words only', async () => {
    const world = setup([asking(true)]);
    await waiting(world);
    await world.text('yesterday was busy');
    expect(world.bodies().at(-1)).toBe('We will call you');
    expect(world.ai).not.toHaveBeenCalled();
  });

  it('hands an unmatched reply to the AI when there is no fallback path', async () => {
    const world = setup([asking()]);
    await waiting(world);
    await world.text('what does it cost?');
    expect(world.sends).toHaveBeenCalledTimes(1);
    expect(world.ai).toHaveBeenCalledTimes(1);
    expect(world.run()).toMatchObject({ activeKey: null });
  });
});

describe('a waiting run always releases the AI', () => {
  const released = async (world: World, app = world) => {
    await app.text('yes');
    expect(app.ai).toHaveBeenCalledTimes(1);
    expect(world.bodies()).not.toContain('Booked');
  };

  it('timeout: follows the timeout path, then the AI answers', async () => {
    const world = setup([asking()]);
    await waiting(world);
    await world.engine.workflows.processDue(new Date(Date.now() + 2 * HOUR));
    expect(world.bodies().at(-1)).toBe('Still there?');
    expect(world.run()).toMatchObject({ status: 'Done', activeKey: null });
    await released(world);
  });

  it('timeout: a late reply goes to the AI even before the poller has run', async () => {
    const world = setup([asking()]);
    await waiting(world);
    world.run().resumeAt = new Date(Date.now() - 1000);
    await released(world);
  });

  it.each([
    ['pause', (w: World) => (w.rows('automation')[0]!.status = 'Paused')],
    ['handover', (w: World) => (w.rows('conversation')[0]!.handoverStatus = 'Assigned')],
    ['AI paused for the chat', (w: World) => (w.rows('conversation')[0]!.aiPaused = true)],
    [
      'manual agent reply',
      (w: World) =>
        w.rows('message').push({
          conversationId: w.rows('conversation')[0]!.id,
          senderUserId: 'u1',
          messageType: 'text',
          createdAt: new Date(Date.now() + 1000),
        }),
    ],
  ])('%s', async (_name, change) => {
    const world = setup([asking()]);
    await waiting(world);
    change(world);
    await released(world);
    expect(world.run()).toMatchObject({ status: 'Cancelled', activeKey: null });
  });

  it('error: a failed send releases the message', async () => {
    for (const fail of [
      async () => ({ ok: false, messageId: '', errorReason: 'Insufficient wallet balance' }),
      async () => {
        throw new Error('boom');
      },
    ]) {
      const world = setup([asking()]);
      await waiting(world);
      world.sends.mockImplementationOnce(fail as never);
      await world.text('yes');
      expect(world.ai).toHaveBeenCalledTimes(1);
      expect(world.run()).toMatchObject({ status: 'Failed', activeKey: null });
    }
  });

  it('error: the run table being unavailable releases the message', async () => {
    const world = setup([asking()]);
    await waiting(world);
    (world.prisma as unknown as { workflowRun: Row }).workflowRun.findFirst = async () => {
      throw new Error('relation does not exist');
    };
    await released(world);
  });

  it('restart: a wait is still honoured, and a reply cut off mid-way stops holding', async () => {
    const world = setup([asking()]);
    await waiting(world);
    const after = world.boot();
    await after.text('yes');
    expect(after.ai).not.toHaveBeenCalled();
    expect(world.bodies().at(-1)).toBe('Booked');

    const cut = setup([asking()]);
    await waiting(cut);
    Object.assign(cut.run(), { status: 'Running', replying: true, updatedAt: new Date(Date.now() - HOUR) });
    await released(cut, { ...cut, ...cut.boot() });
  });

  it('STOP cancels the wait and nothing more is sent', async () => {
    const world = setup([asking(true)]);
    await waiting(world);
    await world.text('STOP');
    await world.engine.workflows.processDue(new Date(Date.now() + 2 * HOUR));
    expect(world.sends).toHaveBeenCalledTimes(1);
    expect(world.run()).toMatchObject({ status: 'Cancelled', activeKey: null });
  });
});

describe('starting on a message', () => {
  const greet = () =>
    flow([node('t', 'trigger', { eventType: 'inbound.message' }), say('a', 'Hi {{name}}')], [edge('t', 'a')]);

  it('answers instead of the AI, at most once a day', async () => {
    const world = setup([greet()]);
    await world.text('hello');
    expect(world.bodies()).toEqual(['Hi Asha']);
    expect(world.ai).not.toHaveBeenCalled();
    await world.text('hello again');
    expect(world.sends).toHaveBeenCalledTimes(1);
    expect(world.ai).toHaveBeenCalledTimes(1);
  });
});

describe('with no workflow switched on, inbound messages behave as before', () => {
  it('asks the AI and stops follow-ups, and saves no run', async () => {
    const old = asking();
    delete (old.conditions as Row).workflowLive;
    for (const automations of [[], [old], [{ ...asking(), status: 'Draft' }]]) {
      const world = setup(automations);
      await world.text('hello');
      expect(world.ai).toHaveBeenCalledWith(expect.objectContaining({ bodyText: 'hello', messageType: 'text' }));
      expect(world.followUps).toHaveBeenCalledWith({ customerId: CUST, phone: PHONE });
      await world.receive({ type: 'button', button: { text: 'Yes', payload: 'Yes' } });
      expect(world.ai).toHaveBeenCalledTimes(1);
      expect(world.sends).not.toHaveBeenCalled();
      expect(world.rows('workflowRun')).toHaveLength(0);
    }
  });
});
