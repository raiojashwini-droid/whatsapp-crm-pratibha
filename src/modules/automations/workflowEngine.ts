/**
 * Walks a visual workflow and keeps each run in the database, so delays survive a restart.
 * Sending and HTTP calls are done by the automations service (the host).
 */
import crypto from 'node:crypto';
import type { Prisma, PrismaClient, WorkflowRun } from '@prisma/client';
import { workflowGraphSchema, type WorkflowGraph, type WorkflowNode } from './automations.dto';

export const MAX_RUN_STEPS = 30;
/** Loop protection: automatic runs one contact can start in a day. */
export const MAX_RUNS_PER_CONTACT_PER_DAY = 5;
/** Events that can start a workflow on their own. */
export const WORKFLOW_TRIGGER_EVENTS = [
  'lead.created',
  'inbound.message',
  'appointment.booked',
  'appointment.rescheduled',
  'appointment.cancelled',
  'payment.due',
  'payment.received',
  'webhook.inbound',
] as const;
/** A run left 'Running' this long was cut off by a restart or crash. It is ended, never repeated. */
const STALE_RUN_MS = 10 * 60_000;

const LEAD_FOLLOW_UP_TRIGGERS = new Set([
  'lead.created',
  'lead.followup',
  'lead_followup',
  'follow_up',
  'followup',
]);

export interface WorkflowAutomation {
  id: string;
  customerId: string;
  name: string;
  templateId: string | null;
  conditions: unknown;
  variableMappings?: unknown;
  status?: string;
  quietHours?: unknown;
  schedule?: unknown;
  deletedAt?: Date | null;
}

export interface StepResult {
  nodeId: string;
  type: string;
  label: string;
  status: 'completed' | 'scheduled' | 'skipped' | 'failed';
  detail: string;
}

export interface StepContext {
  automation: WorkflowAutomation;
  node: WorkflowNode;
  vars: Record<string, string>;
  recipientName: string;
  phone: string;
  isTest: boolean;
  now: Date;
  runId?: string;
}

export interface SendOutcome {
  status: 'sent' | 'failed';
  detail: string;
}

export interface StartParams {
  automation: WorkflowAutomation;
  eventType: string;
  recipientName: string;
  recipientPhone: string;
  variables?: Record<string, string>;
  /** Identifies the record that caused the event; it enters this workflow once. */
  recordKey?: string;
  immediate?: boolean;
  now?: Date;
}

export interface StartResult {
  status: 'started' | 'queued' | 'skipped' | 'failed';
  reason: string;
  sent: number;
  waiting: boolean;
  /** A later step of this run is still to come. */
  pending: boolean;
}

export interface WorkflowHost {
  getPrisma(): PrismaClient;
  /** False for an instance with no WhatsApp sender: its runs are left for the poller. */
  canSend: boolean;
  send(ctx: StepContext): Promise<SendOutcome>;
  http(ctx: StepContext): Promise<{ ok: boolean; detail: string }>;
  /** When quiet hours end, or null if a message may go now. */
  quietUntil(automation: WorkflowAutomation, now: Date): Promise<Date | null>;
}

export interface ExecuteParams {
  automation: WorkflowAutomation;
  graph: WorkflowGraph;
  recipientName: string;
  recipientPhone: string;
  replyText?: string;
  buttonPayload?: string;
  variables?: Record<string, string>;
  isTest: boolean;
  now?: Date;
}

interface Walk {
  automation: WorkflowAutomation;
  graph: WorkflowGraph;
  run: WorkflowRun | null;
  vars: Record<string, string>;
  recipientName: string;
  phone: string;
  isTest: boolean;
  now: Date;
  /** A direct answer to a message just received, or an urgent event: quiet hours do not hold it. */
  immediate?: boolean;
  sent?: number;
}

/** Switched on since workflows began starting on their own, and still Active. */
export const isLiveWorkflow = (automation: { status?: string; conditions: unknown }) =>
  automation.status === 'Active' &&
  Boolean((automation.conditions as { workflowLive?: unknown } | null)?.workflowLive);

export const contactKeyOf = (phone: string) => phone.replace(/\D/g, '');
const activeKeyOf = (customerId: string, contactKey: string) => `${customerId}:${contactKey}`;
const isUniqueError = (err: unknown) => (err as { code?: string } | null)?.code === 'P2002';

export function graphOf(conditions: unknown): WorkflowGraph | null {
  const raw = (conditions as { workflowGraph?: unknown } | null | undefined)?.workflowGraph;
  if (!raw) return null;
  const parsed = workflowGraphSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export const triggerEventOf = (graph: WorkflowGraph) =>
  String(graph.nodes.find((n) => n.type === 'trigger')?.config?.eventType ?? '');

export function interpolate(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, key: string) => vars[key] ?? '');
}

function passesFilter(node: WorkflowNode, vars: Record<string, string>): boolean {
  const cfg = node.config || {};
  const expected = String(cfg.value || '').toLowerCase();
  const actual = vars[String(cfg.field || 'phone')] ?? '';
  const operator = String(cfg.operator || 'exists');
  if (operator === 'equals') return actual.toLowerCase() === expected;
  if (operator === 'not_equals') return actual.toLowerCase() !== expected;
  if (operator === 'contains') return actual.toLowerCase().includes(expected);
  return actual.trim().length > 0;
}

export function keywordsOf(node: WorkflowNode): string[] {
  const raw = node.config?.keywords;
  return (Array.isArray(raw) ? raw.map(String) : String(raw || '').split(','))
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
}

function matchesKeywords(node: WorkflowNode, vars: Record<string, string>): boolean {
  const candidate = (vars.buttonPayload || vars.replyText || '').trim().toLowerCase();
  if (!candidate) return false;
  return keywordsOf(node).some((kw) => candidate === kw || candidate.includes(kw));
}

export class WorkflowEngine {
  constructor(private readonly host: WorkflowHost) {}

  private runs() {
    return (this.host.getPrisma() as unknown as { workflowRun?: PrismaClient['workflowRun'] })
      .workflowRun;
  }

  /** A test or a manual run started from the builder. */
  async execute(params: ExecuteParams) {
    const now = params.now ?? new Date();
    const contactKey = contactKeyOf(params.recipientPhone);
    const phone = `+${contactKey}`;
    const vars: Record<string, string> = {
      name: params.recipientName,
      phone,
      replyText: params.replyText ?? '',
      buttonPayload: params.buttonPayload ?? '',
      ...(params.variables ?? {}),
    };
    const walk: Walk = {
      automation: params.automation,
      graph: params.graph,
      run: null,
      vars,
      recipientName: params.recipientName,
      phone,
      isTest: params.isTest,
      now,
    };
    const trigger = params.graph.nodes.find((n) => n.type === 'trigger');
    if (!params.isTest && this.runs()) {
      try {
        walk.run = await this.createRun({
          automation: params.automation,
          graph: params.graph,
          contactKey,
          recipientName: params.recipientName,
          eventType: triggerEventOf(params.graph),
          manual: true,
          vars,
          dedupeKey: `manual:${crypto.randomUUID()}`,
          now,
        });
      } catch (err) {
        if (!isUniqueError(err)) throw err;
        return this.record(walk, 'Failed', 'This contact is already in a workflow', []);
      }
    }
    return this.walk(walk, trigger);
  }

  /** A real event reached a live workflow. */
  async start(params: StartParams): Promise<StartResult> {
    const now = params.now ?? new Date();
    const { automation } = params;
    const result = (status: StartResult['status'], reason: string): StartResult => ({
      status,
      reason,
      sent: 0,
      waiting: false,
      pending: status === 'queued',
    });
    const graph = graphOf(automation.conditions);
    if (!graph || !isLiveWorkflow(automation)) return result('skipped', 'Workflow is not switched on');
    const contactKey = contactKeyOf(params.recipientPhone);
    if (contactKey.length < 6) return result('skipped', 'No phone number');
    const phone = `+${contactKey}`;
    const vars: Record<string, string> = {
      ...(params.variables ?? {}),
      name: params.recipientName,
      phone,
    };
    const walk: Walk = {
      automation,
      graph,
      run: null,
      vars,
      recipientName: params.recipientName,
      phone,
      isTest: false,
      now,
      immediate: params.immediate,
    };
    const skip = async (reason: string) => {
      await this.record(walk, 'Failed', reason, [], 'Skipped');
      return result('skipped', reason);
    };

    const dedupeKey = `${automation.id}:${params.recordKey ?? `${contactKey}:${now.toISOString().slice(0, 10)}`}`.slice(0, 255);
    if (await this.runs()!.findFirst({ where: { dedupeKey }, select: { id: true } })) {
      return result('skipped', 'This record already entered the workflow');
    }
    const today = await this.runs()!.count({
      where: {
        customerId: automation.customerId,
        contactKey,
        manual: false,
        createdAt: { gt: new Date(now.getTime() - 24 * 60 * 60_000) },
      },
    });
    if (today >= MAX_RUNS_PER_CONTACT_PER_DAY) return skip('Skipped: too many workflow runs today');
    await this.releaseIfStopped(automation.customerId, contactKey, now);

    try {
      walk.run = await this.createRun({
        automation,
        graph,
        contactKey,
        recipientName: params.recipientName,
        eventType: params.eventType,
        manual: false,
        vars,
        dedupeKey,
        now,
      });
    } catch (err) {
      if (!isUniqueError(err)) throw err;
      return skip('Skipped: contact is already in a workflow');
    }
    if (!this.host.canSend) {
      await this.save(walk, { status: 'Ready', resumeAt: now });
      return result('queued', 'Queued');
    }
    const outcome = await this.walk(walk, graph.nodes.find((n) => n.type === 'trigger'));
    const state = walk.run!.status;
    return {
      status: outcome.status === 'Success' ? 'started' : 'failed',
      reason: outcome.reason ?? '',
      sent: walk.sent ?? 0,
      waiting: state === 'Waiting',
      pending: state === 'Waiting' || state === 'Ready',
    };
  }

  /** Ends a contact's live run if it may no longer continue, so it cannot block anything. */
  private async releaseIfStopped(customerId: string, contactKey: string, now: Date) {
    const row = await this.runs()!.findFirst({
      where: { activeKey: activeKeyOf(customerId, contactKey) },
    });
    if (!row || row.status === 'Running') return;
    const walk = await this.load(row, now);
    const blocked = walk ? await this.blockReason(walk, true) : 'Workflow no longer exists';
    if (blocked) await this.cancel(row.id, blocked);
  }

  private async cancel(id: string, reason: string) {
    await this.runs()!.update({
      where: { id },
      data: { status: 'Cancelled', reason, activeKey: null, resumeAt: null, replying: false },
    });
  }

  /** The workflow was paused or deleted: what it had queued is dropped. */
  async cancelForAutomation(automationId: string, reason: string) {
    await this.runs()?.updateMany({
      where: { automationId, status: { in: ['Ready', 'Waiting'] } },
      data: { status: 'Cancelled', reason, activeKey: null, resumeAt: null },
    });
  }

  private createRun(input: {
    automation: WorkflowAutomation;
    graph: WorkflowGraph;
    contactKey: string;
    recipientName: string;
    eventType: string;
    manual: boolean;
    vars: Record<string, string>;
    dedupeKey: string;
    now: Date;
  }): Promise<WorkflowRun> {
    const { customerId } = input.automation;
    return this.runs()!.create({
      data: {
        customerId,
        automationId: input.automation.id,
        contactKey: input.contactKey,
        recipientName: input.recipientName,
        eventType: input.eventType,
        manual: input.manual,
        graph: input.graph as unknown as Prisma.InputJsonValue,
        vars: input.vars,
        nodeId: input.graph.nodes.find((n) => n.type === 'trigger')!.id,
        status: 'Running',
        steps: 0,
        replying: false,
        activeKey: activeKeyOf(customerId, input.contactKey),
        dedupeKey: input.dedupeKey.slice(0, 255),
        createdAt: input.now,
      },
    });
  }

  private async save(walk: Walk, data: Prisma.WorkflowRunUpdateInput) {
    if (!walk.run) return;
    walk.run = await this.runs()!.update({
      where: { id: walk.run.id },
      data: { vars: walk.vars, ...data },
    });
  }

  private async end(walk: Walk, status: 'Done' | 'Cancelled' | 'Failed', reason: string) {
    await this.save(walk, {
      status,
      reason: reason.slice(0, 255),
      activeKey: null,
      resumeAt: null,
      replying: false,
    });
  }

  private async record(
    walk: Walk,
    status: 'Success' | 'Failed',
    reason: string,
    stepResults: StepResult[],
    stored: 'Success' | 'Failed' | 'Skipped' = status
  ) {
    const record = await this.host.getPrisma().automationExecution.create({
      data: {
        customerId: walk.automation.customerId,
        automationId: walk.automation.id,
        recipientName: walk.recipientName,
        recipientPhone: walk.phone,
        status: stored,
        reason: reason.slice(0, 255),
        isTest: walk.isTest,
      },
    });
    return { ...record, stepResults };
  }

  private async walk(walk: Walk, start: WorkflowNode | undefined) {
    const nodes = new Map(walk.graph.nodes.map((n) => [n.id, n]));
    const edgeFrom = (id: string, condition: string) =>
      walk.graph.edges.find((e) => e.source === id && e.condition === condition);
    const results: StepResult[] = [];
    let current = start;
    let steps = walk.run?.steps ?? 0;
    let failure: string | null = null;
    let paused = false;
    const add = (node: WorkflowNode, status: StepResult['status'], detail: string) =>
      results.push({ nodeId: node.id, type: node.type, label: node.label, status, detail });
    const context = (node: WorkflowNode): StepContext => ({
      automation: walk.automation,
      node,
      vars: walk.vars,
      recipientName: walk.recipientName,
      phone: walk.phone,
      isTest: walk.isTest,
      now: walk.now,
      runId: walk.run?.id,
    });

    try {
      while (current) {
        if (steps >= MAX_RUN_STEPS) {
          failure = `Stopped after ${MAX_RUN_STEPS} steps`;
          break;
        }
        steps += 1;
        let condition = 'default';

        if (current.type === 'trigger') {
          add(current, 'completed', `Triggered for ${walk.recipientName} (${walk.phone})`);
        } else if (current.type === 'filter') {
          const passed = passesFilter(current, walk.vars);
          condition = passed ? 'true' : 'false';
          add(current, 'completed', `Condition evaluated to ${passed}`);
        } else if (current.type === 'branch') {
          const matched = matchesKeywords(current, walk.vars);
          condition = matched ? 'matched' : 'fallback';
          add(current, 'completed', matched ? 'Reply/button branch matched' : 'Routed to fallback branch');
        } else if (current.type === 'delay') {
          const minutes = Number(current.config?.delayMinutes ?? 0);
          const next = edgeFrom(current.id, 'default') ?? walk.graph.edges.find((e) => e.source === current!.id);
          if (walk.run && minutes > 0 && next) {
            add(current, 'scheduled', `Delayed ${minutes} min; resumes at ${next.target}`);
            await this.save(walk, {
              status: 'Ready',
              nodeId: next.target,
              resumeAt: new Date(walk.now.getTime() + Math.round(minutes * 60_000)),
              steps,
              replying: false,
            });
            paused = true;
            break;
          }
          add(current, 'completed', `Delay step (${minutes} min)`);
        } else if (current.type === 'action') {
          const blocked = walk.run ? await this.blockReason(walk) : null;
          if (blocked) {
            add(current, 'skipped', blocked);
            failure = blocked;
            break;
          }
          if (walk.isTest) {
            const text = interpolate(String(current.config?.message || `Hello ${walk.recipientName}`), walk.vars);
            add(current, 'completed', `Test WhatsApp action prepared: "${text.slice(0, 80)}"`);
          } else {
            const quiet =
              walk.run && !walk.immediate ? await this.host.quietUntil(walk.automation, walk.now) : null;
            if (quiet) {
              add(current, 'scheduled', `Quiet hours; sends after ${quiet.toISOString()}`);
              await this.save(walk, {
                status: 'Ready',
                nodeId: current.id,
                resumeAt: quiet,
                steps: steps - 1,
                replying: false,
              });
              paused = true;
              break;
            }
            if (await this.claimSend(walk.run, current.id)) {
              const sent = await this.host.send(context(current));
              add(current, sent.status === 'sent' ? 'completed' : 'failed', sent.detail);
              if (sent.status !== 'sent') {
                failure = sent.detail;
                break;
              }
              walk.sent = (walk.sent ?? 0) + 1;
            } else {
              add(current, 'skipped', 'Already sent for this run');
            }
          }
        } else if (current.type === 'http' || current.type === 'webhook') {
          const blocked = walk.run ? await this.blockReason(walk) : null;
          if (blocked) {
            add(current, 'skipped', blocked);
            failure = blocked;
            break;
          }
          const outcome = await this.host.http(context(current));
          add(current, outcome.ok ? 'completed' : 'failed', outcome.detail);
          if (!outcome.ok) {
            failure = outcome.detail;
            break;
          }
        }

        const next = edgeFrom(current.id, condition) ?? edgeFrom(current.id, 'default');
        current = next ? nodes.get(next.target) : undefined;
      }
    } catch (err) {
      await this.end(walk, 'Failed', 'Stopped by an error').catch(() => {});
      throw err;
    }

    if (!paused) await this.end(walk, failure ? 'Failed' : 'Done', failure ?? 'Finished');
    return this.record(
      walk,
      failure ? 'Failed' : 'Success',
      failure ?? `Workflow executed (${results.length} step(s))`,
      results
    );
  }

  /** One message per step per run, whatever retries or restarts happen. */
  private async claimSend(run: WorkflowRun | null, nodeId: string): Promise<boolean> {
    const sends = (this.host.getPrisma() as unknown as { workflowStepSend?: PrismaClient['workflowStepSend'] })
      .workflowStepSend;
    if (!run || !sends) return true;
    try {
      await sends.create({ data: { runId: run.id, nodeId } });
      return true;
    } catch (err) {
      if (isUniqueError(err)) return false;
      throw err;
    }
  }

  private async conversationOf(run: WorkflowRun) {
    return this.host.getPrisma().conversation?.findFirst?.({
      where: {
        customerId: run.customerId,
        channel: 'WhatsApp',
        externalContactId: { in: [run.contactKey, `+${run.contactKey}`] },
      },
      select: { id: true, optedOut: true, aiPaused: true, handoverStatus: true },
    });
  }

  private pauseReason(walk: { run: WorkflowRun | null }, automation: WorkflowAutomation | null) {
    if (!automation || automation.deletedAt) return 'Workflow no longer exists';
    if (automation.status === 'Paused' || automation.status === 'Disabled') return 'Workflow paused';
    if (!walk.run?.manual && !isLiveWorkflow(automation)) return 'Workflow paused';
    return null;
  }

  /**
   * Why a run must stop: the workflow was paused, the contact opted out, or a person took over.
   * `withTakeover` also counts a conversation already handed to the team.
   */
  private async blockReason(walk: Walk, withTakeover = false): Promise<string | null> {
    const run = walk.run!;
    const fresh = (await this.host.getPrisma().automation.findFirst({
      where: { id: run.automationId, customerId: run.customerId },
    })) as WorkflowAutomation | null;
    const paused = this.pauseReason(walk, fresh);
    if (paused) return paused;
    const conversation = await this.conversationOf(run);
    if (!conversation) return null;
    if (conversation.optedOut) return 'Contact has opted out (STOP)';
    if (
      withTakeover &&
      (conversation.aiPaused || (conversation.handoverStatus ?? 'None') !== 'None')
    ) {
      return 'A person took over the chat';
    }
    const agentReply = await this.host.getPrisma().message?.findFirst?.({
      where: {
        conversationId: conversation.id,
        senderUserId: { not: null },
        messageType: { not: 'note' },
        createdAt: { gt: run.createdAt },
      },
      select: { id: true },
    });
    return agentReply ? 'A team member replied' : null;
  }

  /** Called every minute: resumes due delays from the database. */
  async processDue(now: Date = new Date()): Promise<number> {
    const runs = this.runs();
    if (!runs) return 0;
    await runs.updateMany({
      where: { status: 'Running', updatedAt: { lt: new Date(now.getTime() - STALE_RUN_MS) } },
      data: { status: 'Failed', reason: 'Interrupted; not repeated', activeKey: null, replying: false },
    });
    const due = await runs.findMany({
      where: { status: 'Ready', resumeAt: { lte: now } },
      orderBy: { resumeAt: 'asc' },
      take: 100,
    });
    let processed = 0;
    for (const row of due) {
      const claimed = await runs.updateMany({
        where: { id: row.id, status: row.status },
        data: { status: 'Running' },
      });
      if (claimed.count !== 1) continue;
      await this.resume({ ...row, status: 'Running' }, now).catch(async () => {
        await runs.updateMany({
          where: { id: row.id },
          data: { status: 'Failed', reason: 'Stopped by an error', activeKey: null },
        });
      });
      processed += 1;
    }
    return processed;
  }

  private async load(row: WorkflowRun, now: Date): Promise<Walk | null> {
    const automation = (await this.host.getPrisma().automation.findFirst({
      where: { id: row.automationId, customerId: row.customerId, deletedAt: null },
    })) as WorkflowAutomation | null;
    if (!automation) return null;
    return {
      automation,
      graph: row.graph as unknown as WorkflowGraph,
      run: row,
      vars: { ...(row.vars as Record<string, string>) },
      recipientName: row.recipientName,
      phone: `+${row.contactKey}`,
      isTest: false,
      now,
    };
  }

  private async resume(row: WorkflowRun, now: Date) {
    const walk = await this.load(row, now);
    const cancel = (reason: string) => this.cancel(row.id, reason);
    if (!walk) return cancel('Workflow no longer exists');
    // A delayed step of a workflow that was paused meanwhile is dropped, not sent later.
    const blocked = await this.blockReason(walk, true);
    if (blocked) return cancel(blocked);
    // Only lead follow-ups stop on reply; reply-driven and appointment flows carry on.
    const afterStart = walk.graph.nodes.find((n) => n.id === row.nodeId)?.type !== 'trigger';
    if (
      afterStart &&
      LEAD_FOLLOW_UP_TRIGGERS.has(row.eventType) &&
      (await this.repliedSince(row, row.lastReplyAt ?? row.createdAt))
    ) {
      return cancel('Contact replied');
    }
    await this.walk(walk, walk.graph.nodes.find((n) => n.id === row.nodeId));
  }

  private async repliedSince(row: WorkflowRun, since: Date): Promise<boolean> {
    const conversation = await this.host.getPrisma().conversation?.findFirst?.({
      where: {
        customerId: row.customerId,
        externalContactId: { in: [row.contactKey, `+${row.contactKey}`] },
        lastInboundAt: { gt: since },
      },
      select: { id: true },
    });
    return Boolean(conversation);
  }
}
