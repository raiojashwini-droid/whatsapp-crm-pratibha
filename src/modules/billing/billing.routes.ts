import { Router } from 'express';
import { ACTIVE_ROLES } from '../../common/constants/roles';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createAuthenticateJwt } from '../../middleware/authenticateJwt';
import { requireRoles } from '../../middleware/requireRoles';
import { BillingController } from './billing.controller';
import { addRefundAdminRoutes } from '../refunds/refund.routes';
import { RefundService } from '../refunds/refund.service';
import { addTaxAdminRoutes } from '../invoices/taxDocument.routes';
import { TaxDocumentService } from '../invoices/taxDocument.service';
import { addSubscriptionAdminRoutes } from '../subscriptions/subscriptionBilling.routes';
import { SubscriptionBillingService } from '../subscriptions/subscriptionBilling.service';
import { RateCardController } from '../rates/rateCard.controller';
import { RateCardService } from '../rates/rateCard.service';
import { BillingService } from './billing.service';

export interface CreateBillingRouterOptions {
  env?: AppEnv;
  billingService?: BillingService;
}

export function createBillingRouter(options: CreateBillingRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const billingService = options.billingService ?? new BillingService(getPrismaClient);
  const controller = new BillingController(billingService);
  const rates = new RateCardController(new RateCardService(getPrismaClient, env));
  const authenticate = createAuthenticateJwt(env);

  const router = Router();
  router.use(authenticate, requireRoles(ACTIVE_ROLES.SUPER_ADMIN));

  router.get('/overview', asyncHandler(controller.overview));
  router.get('/reports', asyncHandler(controller.reports));
  router.post('/adjust', asyncHandler(controller.adjust));
  router.get('/rate-card', asyncHandler(rates.overview));
  router.post('/rate-card', asyncHandler(rates.publish));
  router.delete('/rate-card/:id', asyncHandler(rates.cancel));
  addSubscriptionAdminRoutes(router, new SubscriptionBillingService(getPrismaClient, env));
  addTaxAdminRoutes(router, new TaxDocumentService(getPrismaClient));
  addRefundAdminRoutes(router, new RefundService(getPrismaClient, env));
  router.get('/payment-followups', asyncHandler(controller.listFollowUps));
  router.post('/payment-followups/:id/resolve', asyncHandler(controller.resolveFollowUp));

  return router;
}
