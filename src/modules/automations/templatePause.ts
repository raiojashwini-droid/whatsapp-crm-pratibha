/**
 * WA-2: when Meta rejects, pauses or recategorises a template, every Active automation that sends
 * it is paused and keeps the reason. Nothing here ever resumes one.
 */
import type { Prisma, PrismaClient } from '@prisma/client';
import { realtimeEmitter } from '../../realtime/socket';
import { enabledSteps, recipeOf } from './recipes';

interface RuleRow {
  templateId?: string | null;
  conditions?: unknown;
}

/** Recipes keep templates on their messages, visual workflows on their action steps. */
export function usesTemplate(rule: RuleRow, templateId: string): boolean {
  const recipe = recipeOf(rule);
  if (recipe) {
    return enabledSteps(recipe).some(
      (step) => step.channel !== 'Telegram' && step.templateId === templateId
    );
  }
  const conditions = rule.conditions as
    | {
        channel?: string;
        workflowGraph?: { nodes?: Array<{ type?: string; config?: { templateId?: unknown } }> };
      }
    | null
    | undefined;
  if (conditions?.channel === 'Telegram') return false;
  if (rule.templateId === templateId) return true;
  return Boolean(
    conditions?.workflowGraph?.nodes?.some(
      (node) => node.type === 'action' && node.config?.templateId === templateId
    )
  );
}

export async function pauseAutomationsUsingTemplate(
  prisma: PrismaClient,
  customerId: string,
  template: { id: string; name: string; language: string },
  problem: string
): Promise<number> {
  const model = (prisma as unknown as { automation?: { findMany?: unknown; updateMany?: unknown } })
    .automation;
  if (typeof model?.findMany !== 'function' || typeof model.updateMany !== 'function') return 0;

  const rules = await prisma.automation.findMany({
    where: { customerId, status: 'Active', deletedAt: null },
  });
  const pauseReason = `Paused: WhatsApp template "${template.name}" (${template.language}) ${problem}. Check the template, then resume.`;
  let count = 0;
  for (const rule of rules.filter((r) => usesTemplate(r, template.id))) {
    const stats = (rule.stats ?? {}) as Prisma.JsonObject;
    const res = await prisma.automation.updateMany({
      where: { id: rule.id, customerId, status: 'Active' },
      data: { status: 'Paused', stats: { ...stats, pauseReason } },
    });
    count += res.count;
  }
  if (count > 0) {
    realtimeEmitter.emitToTenant(customerId, 'automation:updated', {
      templateId: template.id,
      status: 'Paused',
      pausedCount: count,
    });
  }
  return count;
}
