import { Router } from 'express';
import { DASHBOARD_TIERS } from '../../common/constants/roles';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createAuthenticateJwt } from '../../middleware/authenticateJwt';
import { enforceTenantScope } from '../../middleware/enforceTenantScope';
import { requireDashboardTiers } from '../../middleware/requireRoles';
import { TemplatesController } from './templates.controller';
import { TemplatesService } from './templates.service';

export interface CreateTemplatesRouterOptions {
  env?: AppEnv;
  templatesService?: TemplatesService;
}

export function createTemplatesRouter(options: CreateTemplatesRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const templatesService = options.templatesService ?? new TemplatesService(getPrismaClient, env);
  const controller = new TemplatesController(templatesService);
  const authenticate = createAuthenticateJwt(env);

  const router = Router();
  router.use(authenticate, enforceTenantScope());
  const adminOnly = requireDashboardTiers(
    DASHBOARD_TIERS.SUPER_ADMIN,
    DASHBOARD_TIERS.CUSTOMER_ADMIN
  );

  // Agents need the list to pick a template in the inbox; everything else is for admins.
  router.get('/', asyncHandler(controller.list));
  router.use(adminOnly);
  router.post('/', asyncHandler(controller.create));
  router.post('/sync', asyncHandler(controller.syncFromMeta));
  router.post('/media-sample', asyncHandler(controller.uploadHeaderSample));
  router.patch('/:id', asyncHandler(controller.update));
  router.post('/:id/submit', asyncHandler(controller.submit));
  router.delete('/:id', asyncHandler(controller.remove));

  return router;
}
