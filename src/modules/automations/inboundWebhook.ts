/** The generic inbound webhook: an outside system starts a workflow with a secret token. */
import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { BadRequestError, ConflictError, UnauthorizedError } from '../../common/errors/AppError';
import { graphOf, isLiveWorkflow, triggerEventOf, type WorkflowEngine } from './workflowEngine';

const bodySchema = z
  .object({
    phone: z.string().trim().min(6).max(32),
    name: z.string().trim().min(1).max(191).optional(),
    eventId: z.string().trim().min(1).max(100).optional(),
    variables: z
      .record(z.string().regex(/^[A-Za-z0-9_]{1,40}$/), z.string().max(500))
      .refine((v) => Object.keys(v).length <= 20, 'At most 20 variables')
      .optional(),
  })
  .strict();

const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest();

/** Only the hash is kept; the token itself is shown once. */
export function newWebhookToken(): { token: string; hash: string } {
  const token = `wf_${crypto.randomBytes(32).toString('base64url')}`;
  return { token, hash: sha256(token).toString('hex') };
}

export async function receiveWorkflowWebhook(
  prisma: PrismaClient,
  engine: WorkflowEngine,
  input: { automationId: string; token: string; body: unknown; now?: Date }
): Promise<{ status: string; reason: string }> {
  const automation = z.string().uuid().safeParse(input.automationId).success
    ? await prisma.automation.findFirst({ where: { id: input.automationId, deletedAt: null } })
    : null;
  const stored = (automation?.conditions as { webhookTokenHash?: string } | null)?.webhookTokenHash;
  // One answer for a wrong token and an unknown workflow.
  const valid =
    Boolean(stored) && crypto.timingSafeEqual(sha256(input.token), Buffer.from(stored!, 'hex'));
  if (!automation || !valid) throw new UnauthorizedError('Invalid webhook token');

  const graph = isLiveWorkflow(automation) ? graphOf(automation.conditions) : null;
  if (!graph || triggerEventOf(graph) !== 'webhook.inbound') {
    throw new ConflictError('This workflow is not switched on for incoming webhooks');
  }
  const parsed = bodySchema.safeParse(input.body);
  if (!parsed.success) {
    throw new BadRequestError(
      `Invalid body: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'body'} ${i.message}`).join('; ')}`
    );
  }
  const { phone, name, eventId, variables } = parsed.data;
  const now = input.now ?? new Date();
  const recordKey = eventId
    ? `webhook:${eventId}`
    : `webhook:${sha256(JSON.stringify(parsed.data)).toString('hex').slice(0, 32)}:${now.toISOString().slice(0, 10)}`;
  const result = await engine.start({
    automation,
    eventType: 'webhook.inbound',
    recipientName: name ?? 'Customer',
    recipientPhone: phone,
    variables,
    recordKey,
    now,
  });
  return { status: result.status, reason: result.reason };
}
