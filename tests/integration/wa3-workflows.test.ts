import { describe, expect, it, vi } from 'vitest';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import type { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';
import { memoryPrisma, type Row } from '../helpers/memoryPrisma';

const CUST = 'cust-1';
const PHONE = '+919876500001';
// 12:00 in India: outside the default quiet hours.
const NOON = new Date('2030-03-04T06:30:00.000Z');
const minutes = (n: number) => new Date(NOON.getTime() + n * 60_000);

const node = (id: string, type: string, config: Row = {}) => ({ id, type, label: id, config });
const edge = (source: string, target: string, condition = 'default') => ({
  id: `${source}-${target}-${condition}`,
  source,
  target,
  condition,
});
const say = (id: string, message: string) => node(id, 'action', { message });
const flow = (nodes: Row[], edges: Row[], extra: Row = {}) => ({
  customerId: CUST,
  name: 'Flow',
  type: 'visual_workflow',
  triggerType: 'EXTERNAL_EVENT',
  status: 'Active',
  templateId: null,
  variableMappings: null,
  quietHours: null,
  schedule: null,
  conditions: { workflowGraph: { version: 1, nodes, edges } },
  ...extra,
});

function setup(automations: Row[] = [], seed: Record<string, Row[]> = {}) {
  let clock = NOON;
  const db = memoryPrisma(
    {
      automation: automations,
      contact: [{ customerId: CUST, phone: PHONE, name: 'Asha', consentStatus: 'Opted_In' }],
      conversation: [
        {
          customerId: CUST,
          channel: 'WhatsApp',
          externalContactId: '919876500001',
          optedOut: false,
          aiPaused: false,
          handoverStatus: 'None',
          lastInboundAt: NOON,
        },
      ],
      ...seed,
    },
    () => clock
  );
  const sends = vi.fn(async (_params: Row) => ({ ok: true, messageId: 'm1' }));
  const dispatch = { sendDirectMessage: sends } as unknown as WhatsAppDispatchService;
  /** A new instance on the same database is what a restart looks like. */
  const boot = () => new AutomationsService(() => db.prisma, dispatch);
  const at = (when: Date) => (clock = when);
  const bodies = () => sends.mock.calls.map((c) => c[0]!.body);
  return { ...db, sends, boot, at, bodies, service: boot() };
}
type World = ReturnType<typeof setup>;

const execute = (world: World, id: string) =>
  world.service.workflows.execute({
    automation: world.rows('automation').find((a) => a.id === id) as never,
    graph: (world.rows('automation').find((a) => a.id === id)!.conditions as Row).workflowGraph,
    recipientName: 'Asha',
    recipientPhone: PHONE,
    isTest: false,
    now: NOON,
  });

const delayed = () =>
  flow(
    [node('t', 'trigger', { eventType: 'lead.created' }), node('d', 'delay', { delayMinutes: 30 }), say('a', 'Later')],
    [edge('t', 'd'), edge('d', 'a')]
  );

describe('workflow runs survive a restart', () => {
  it('resumes a delay from the database in a new process, once', async () => {
    const world = setup([delayed()]);
    await execute(world, world.rows('automation')[0]!.id);
    expect(world.rows('workflowRun')[0]).toMatchObject({ status: 'Ready', nodeId: 'a' });

    world.at(minutes(10));
    await world.boot().workflows.processDue(minutes(10));
    expect(world.sends).not.toHaveBeenCalled();

    world.at(minutes(31));
    await world.boot().workflows.processDue(minutes(31));
    await world.boot().workflows.processDue(minutes(32));
    expect(world.bodies()).toEqual(['Later']);
    expect(world.rows('workflowRun')[0]).toMatchObject({ status: 'Done', activeKey: null });
  });

  it('drops a delayed step of a paused workflow and ends a run cut off mid-step', async () => {
    const world = setup([delayed()]);
    const automation = world.rows('automation')[0]!;
    await execute(world, automation.id);
    automation.status = 'Paused';
    await world.service.workflows.processDue(minutes(31));
    expect(world.sends).not.toHaveBeenCalled();
    expect(world.rows('workflowRun')[0]).toMatchObject({ status: 'Cancelled', activeKey: null });

    world.rows('workflowRun')[0]!.status = 'Running';
    await world.service.workflows.processDue(minutes(120));
    expect(world.rows('workflowRun')[0]).toMatchObject({ status: 'Failed', activeKey: null });
  });
});

const single = (config: Row) =>
  flow([node('t', 'trigger'), node('a', 'action', config)], [edge('t', 'a')]);
const run1 = (world: World) => world.rows('workflowRun')[0]!;

describe('send guards', () => {
  const blocked = async (world: World, reason: RegExp) => {
    const result = await execute(world, world.rows('automation')[0]!.id);
    expect(result.status).toBe('Failed');
    expect(result.reason).toMatch(reason);
    expect(world.sends).not.toHaveBeenCalled();
    expect(run1(world)).toMatchObject({ activeKey: null });
  };

  it('needs opt-in', async () => {
    const world = setup([single({ message: 'Hi' })]);
    world.rows('contact')[0]!.consentStatus = 'Unknown';
    await blocked(world, /consent/);
  });

  it('sends free text only inside the 24-hour window', async () => {
    const world = setup([single({ message: 'Hi' })]);
    world.rows('conversation')[0]!.lastInboundAt = minutes(-25 * 60);
    await blocked(world, /24-hour/);
  });

  it('sends only an approved template, and never falls back to text', async () => {
    for (const status of ['Pending', 'Rejected', 'Paused']) {
      const world = setup([single({ templateId: 'tpl' })], {
        whatsAppTemplate: [{ id: 'tpl', customerId: CUST, name: 'x', body: 'Hi', status }],
      });
      await blocked(world, /not approved/);
    }
    await blocked(setup([single({ templateId: 'gone' })]), /not approved/);
  });

  it('holds a delayed send until quiet hours end', async () => {
    const world = setup([{ ...delayed(), quietHours: { enabled: true, startHour: 21, endHour: 9 } }]);
    await execute(world, world.rows('automation')[0]!.id);
    const night = new Date('2030-03-04T17:30:00.000Z'); // 23:00 in India
    await world.service.workflows.processDue(night);
    expect(world.sends).not.toHaveBeenCalled();
    expect(run1(world).status).toBe('Ready');
    expect(run1(world).resumeAt.getTime()).toBeGreaterThan(night.getTime());
  });

  it('sends each step once even if the run is repeated', async () => {
    const world = setup([delayed()]);
    await execute(world, world.rows('automation')[0]!.id);
    await world.service.workflows.processDue(minutes(31));
    Object.assign(run1(world), { status: 'Ready', resumeAt: minutes(31), nodeId: 'a' });
    await world.service.workflows.processDue(minutes(32));
    expect(world.sends).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['opt-out', (w: World) => (w.rows('conversation')[0]!.optedOut = true)],
    ['handover', (w: World) => (w.rows('conversation')[0]!.handoverStatus = 'Pending')],
    [
      'manual agent reply',
      (w: World) =>
        w.rows('message').push({
          conversationId: w.rows('conversation')[0]!.id,
          senderUserId: 'u1',
          messageType: 'text',
          createdAt: minutes(5),
        }),
    ],
  ])('cancels a delayed run on %s', async (_name, change) => {
    const world = setup([delayed()]);
    await execute(world, world.rows('automation')[0]!.id);
    change(world);
    await world.service.workflows.processDue(minutes(31));
    expect(world.sends).not.toHaveBeenCalled();
    expect(run1(world)).toMatchObject({ status: 'Cancelled', activeKey: null });
  });
});
