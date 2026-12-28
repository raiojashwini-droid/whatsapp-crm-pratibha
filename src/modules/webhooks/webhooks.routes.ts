import { Router } from 'express';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { sendSuccess } from '../../common/responses/apiResponse';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createRateLimiter } from '../../middleware/rateLimit';
import { AutomationsService } from '../automations/automations.service';
import { WebhooksController } from './webhooks.controller';
import { WebhooksService } from './webhooks.service';

export interface CreateWebhooksRouterOptions {
  env?: AppEnv;
  webhooksService?: WebhooksService;
  automationsService?: AutomationsService;
}

export function createWebhooksRouter(options: CreateWebhooksRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const webhooksService = options.webhooksService ?? new WebhooksService(getPrismaClient, env);
  const controller = new WebhooksController(webhooksService);

  const webhookVerifyLimiter = createRateLimiter({
    name: 'meta-webhook-verify',
    windowMs: 60_000,
    max: 60,
    env,
    keyGenerator: (req) => req.ip || 'unknown',
  });

  // High burst threshold to allow legitimate Meta webhook traffic while blocking abusive floods
  const webhookPostLimiter = createRateLimiter({
    name: 'meta-webhook-post',
    windowMs: 60_000,
    max: 1200,
    env,
    keyGenerator: (req) => req.ip || 'unknown',
  });

  const automationsService =
    options.automationsService ?? new AutomationsService(getPrismaClient, undefined, { env });
  const workflowWebhookLimiter = createRateLimiter({
    name: 'workflow-webhook',
    windowMs: 60_000,
    max: 60,
    env,
    keyGenerator: (req) => `${req.ip || 'unknown'}:${req.params.automationId}`,
  });

  const router = Router();
  // The token travels in a header, never in the URL, so it stays out of access logs.
  router.post(
    '/workflows/:automationId',
    workflowWebhookLimiter,
    asyncHandler(async (req, res) => {
      const token =
        req.get('X-Workflow-Token') ?? req.get('Authorization')?.replace(/^Bearer\s+/i, '') ?? '';
      const result = await automationsService.receiveWebhook(
        String(req.params.automationId),
        token,
        req.body
      );
      sendSuccess(res, result, 202);
    })
  );
  router.get('/meta', webhookVerifyLimiter, controller.verifyMeta);
  router.post('/meta', webhookPostLimiter, asyncHandler(controller.receiveMeta));
  router.post('/telegram/:channelAccountId', webhookPostLimiter, asyncHandler(controller.receiveTelegram));

  return router;
}
