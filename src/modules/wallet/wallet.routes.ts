import { Router } from 'express';
import { DASHBOARD_TIERS } from '../../common/constants/roles';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createAuthenticateJwt } from '../../middleware/authenticateJwt';
import { enforceTenantScope } from '../../middleware/enforceTenantScope';
import { requireDashboardTiers } from '../../middleware/requireRoles';
import { WalletController } from './wallet.controller';
import { addRefundWorkspaceRoutes } from '../refunds/refund.routes';
import { RefundService } from '../refunds/refund.service';
import { addTaxWorkspaceRoutes } from '../invoices/taxDocument.routes';
import { TaxDocumentService } from '../invoices/taxDocument.service';
import { addSubscriptionWorkspaceRoutes } from '../subscriptions/subscriptionBilling.routes';
import { SubscriptionBillingService } from '../subscriptions/subscriptionBilling.service';
import { WalletService } from './wallet.service';

export interface CreateWalletRouterOptions {
  env?: AppEnv;
  walletService?: WalletService;
}

export function createWalletRouter(options: CreateWalletRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const walletService = options.walletService ?? new WalletService(getPrismaClient, env);
  const refundService = new RefundService(getPrismaClient, env);
  const controller = new WalletController(walletService, refundService);
  const authenticate = createAuthenticateJwt(env);

  const router = Router();

  // Payment gateway webhook (verified by HMAC-SHA256 signature)
  router.post('/webhook', asyncHandler(controller.handleWebhook));

  // Protected tenant-scoped wallet endpoints
  router.use(
    authenticate,
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    enforceTenantScope()
  );

  addSubscriptionWorkspaceRoutes(router, new SubscriptionBillingService(getPrismaClient, env));
  addTaxWorkspaceRoutes(router, new TaxDocumentService(getPrismaClient));
  addRefundWorkspaceRoutes(router, refundService);
  router.get('/', asyncHandler(controller.getWallet));
  router.get('/transactions', asyncHandler(controller.listTransactions));
  router.get('/statement', asyncHandler(controller.getStatement));
  router.put('/automation-settings', asyncHandler(controller.updateAutomationSettings));
  router.post('/recharge-intent', asyncHandler(controller.createRechargeIntent));
  router.post('/razorpay-verify', asyncHandler(controller.verifyRazorpay));
  router.get('/recharge-orders/:orderReference', asyncHandler(controller.getRechargeStatus));

  return router;
}
