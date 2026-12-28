import type { PrismaClient } from '@prisma/client';
import { AutomationsService } from '../automations/automations.service';
import { LeadAssignmentService } from './leadAssignment.service';

/**
 * LD-4: one workspace setting, default OFF, stored in Customer.brandingConfig. When ON, new
 * leads from every source get an owner and start the `lead.created` follow-up. When OFF nothing
 * here changes anything. (Instagram / Meta Lead Ads keep their own auto-assign toggle.)
 */
export const MAX_FOLLOW_UP_STEPS = 3;

export interface FollowUpStep {
  automationId: string;
  afterHours: number;
}

/** Marks the jobs created here, so switching the setting off cancels these and nothing else. */
const SEQUENCE_MARKER = '__leadSequence';

export function readFollowUpSteps(brandingConfig: unknown): FollowUpStep[] {
  const steps = (brandingConfig as { leadFollowUpSteps?: unknown } | null | undefined)?.leadFollowUpSteps;
  if (!Array.isArray(steps)) return [];
  return steps
    .filter((s): s is FollowUpStep => typeof s?.automationId === 'string' && Number(s?.afterHours) > 0)
    .slice(0, MAX_FOLLOW_UP_STEPS);
}

/**
 * Queues each step as an ordinary scheduled automation job. The existing poller sends it (consent,
 * quiet hours, rule status and duplicate checks included) and a reply cancels what is pending.
 */
async function scheduleFollowUpSteps(prisma: PrismaClient, customerId: string, lead: NewLead) {
  const customer = await prisma.customer?.findFirst?.({
    where: { id: customerId },
    select: { brandingConfig: true },
  });
  const now = Date.now();
  for (const [index, step] of readFollowUpSteps(customer?.brandingConfig).entries()) {
    await prisma.scheduledAutomationJob.create({
      data: {
        customerId,
        automationId: step.automationId,
        eventType: 'lead.followup',
        recipientName: lead.name,
        recipientPhone: lead.phone,
        scheduledFor: new Date(now + step.afterHours * 3_600_000),
        status: 'Pending',
        payload: {
          [SEQUENCE_MARKER]: true,
          __duplicateKey: `lead.followup:${lead.id}:${index}`,
        },
      },
    });
  }
}

export async function cancelFollowUpSteps(prisma: PrismaClient, customerId: string): Promise<void> {
  await prisma.scheduledAutomationJob?.updateMany({
    where: {
      customerId,
      status: 'Pending',
      eventType: 'lead.followup',
      payload: { path: [SEQUENCE_MARKER], equals: true },
    },
    data: { status: 'Cancelled', cancelReason: 'Lead follow-up switched off' },
  });
}

export async function isLeadAutomationEnabled(prisma: PrismaClient, customerId: string): Promise<boolean> {
  const customer = await prisma.customer?.findFirst?.({
    where: { id: customerId },
    select: { brandingConfig: true },
  });
  const config = customer?.brandingConfig as { leadAutomation?: unknown } | null | undefined;
  return config?.leadAutomation === true;
}

export interface NewLead {
  id: string;
  customerId: string | null;
  name: string;
  phone: string;
}

export interface NewLeadOptions {
  /** False where the source assigns or starts the follow-up itself. */
  assign?: boolean;
  followUp?: boolean;
  /** False where recorded opt-in cannot be relied on, so no later steps are queued. */
  sequence?: boolean;
  source?: string;
  automations?: Pick<AutomationsService, 'fireEventTrigger'>;
}

/** Never fails the lead capture that calls it. Consent is still checked before anything is sent. */
export async function applyNewLeadSettings(
  prisma: PrismaClient,
  lead: NewLead,
  options: NewLeadOptions = {}
): Promise<void> {
  const { customerId } = lead;
  if (!customerId) return;
  try {
    if (!(await isLeadAutomationEnabled(prisma, customerId))) return;
    if (options.assign !== false) {
      await new LeadAssignmentService(() => prisma).assignRoundRobin({ customerId, leadId: lead.id });
    }
    if (options.followUp !== false) {
      const automations = options.automations ?? new AutomationsService(() => prisma);
      await automations.fireEventTrigger({
        customerId,
        eventType: 'lead.created',
        recipientName: lead.name,
        recipientPhone: lead.phone,
        duplicateKey: `lead.created:${lead.id}`,
        variables: { name: lead.name, ...(options.source ? { source: options.source } : {}) },
      });
    }
    if (options.sequence !== false) await scheduleFollowUpSteps(prisma, customerId, lead);
  } catch {
    // the lead itself is already saved
  }
}
