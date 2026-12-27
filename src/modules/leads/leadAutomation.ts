import type { PrismaClient } from '@prisma/client';
import { AutomationsService } from '../automations/automations.service';
import { LeadAssignmentService } from './leadAssignment.service';

/**
 * LD-4: one workspace setting, default OFF, stored in Customer.brandingConfig. When ON, new
 * leads from every source get an owner and start the `lead.created` follow-up. When OFF nothing
 * here changes anything. (Instagram / Meta Lead Ads keep their own auto-assign toggle.)
 */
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
  } catch {
    // the lead itself is already saved
  }
}
