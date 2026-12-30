import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { DASHBOARD_TIERS } from '../../common/constants/roles';
import { UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createAuthenticateJwt } from '../../middleware/authenticateJwt';
import { enforceTenantScope } from '../../middleware/enforceTenantScope';
import { requireDashboardTiers } from '../../middleware/requireRoles';
import {
  createWorkspaceApiKeyDtoSchema,
  IngestService,
  updateApiKeySigningDtoSchema,
} from '../ingest/ingest.service';
import { enqueueMetaAdsSyncJob } from '../../queues';
import { ClientPullService, type PullMode } from './clientPull.service';
import {
  assignIntegrationLicenseDtoSchema,
  confirmAdAccountDtoSchema,
  exchangeAdCodeDtoSchema,
  connectMetaAdsDtoSchema,
  createExternalIntegrationDtoSchema,
  createInstagramRuleDtoSchema,
  IntegrationsService,
  listExternalMembershipsQuerySchema,
  metaAdsAnalyticsQuerySchema,
  metaConnectPageDtoSchema,
  metaOAuthPagesDtoSchema,
  syncMetaAdsDtoSchema,
  adCampaignParamSchema,
  confirmAdActionDtoSchema,
  prepareAdActionDtoSchema,
  setAdSpendLimitsDtoSchema,
  updateAdCampaignDtoSchema,
  updateExternalIntegrationDtoSchema,
  updateInstagramRuleDtoSchema,
  writeBackDtoSchema,
  upsertLeadSourceDtoSchema,
  upsertMetaAdsDtoSchema,
} from './integrations.service';
import { createAdCampaignDtoSchema } from './adCreate';

const uuidParamsSchema = z.object({ id: z.string().uuid() });
const sourceKeyParamsSchema = z.object({ sourceKey: z.string().trim().min(2).max(64) });

export interface CreateIntegrationsRouterOptions {
  env?: AppEnv;
  integrationsService?: IntegrationsService;
  clientPullService?: ClientPullService;
  ingestService?: IngestService;
}

function getActor(req: Parameters<Parameters<typeof asyncHandler>[0]>[0]) {
  if (!req.user) throw new UnauthorizedError();
  return {
    userId: req.user.userId,
    role: req.user.role,
    tenantCustomerId: req.tenantCustomerId ?? null,
  };
}

function adOAuthReturn(env: AppEnv, platform: 'meta' | 'google') {
  return (req: Request, res: Response) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const base =
      env.ADS_CONNECT_RETURN_URL ||
      `${env.CORS_ORIGINS[0]?.replace(/\/+$/, '') || 'http://localhost:5173'}/ads-connect`;
    const fragment = new URLSearchParams(
      code && state ? { platform, code, state } : { platform, error: 'cancelled' }
    );
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    res.redirect(`${base}#${fragment.toString()}`);
  };
}

export function createLeadSourcesRouter(options: CreateIntegrationsRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const service = options.integrationsService ?? new IntegrationsService(getPrismaClient, env);
  const router = Router();

  // Google OAuth callback is a browser redirect authenticated by HMAC-signed state
  router.get('/google-sheets/oauth/callback', asyncHandler(async (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    if (!code || !state) {
      res.status(400).json({ error: 'Missing Google OAuth code or state' });
      return;
    }
    const result = await service.handleGoogleSheetsOAuthCallback(code, state);
    if (req.accepts('json') && !req.accepts('html')) {
      sendSuccess(res, result);
      return;
    }
    const redirectBase =
      env.GOOGLE_OAUTH_SUCCESS_REDIRECT_URL ||
      `${env.CORS_ORIGINS[0]?.replace(/\/+$/, '') || 'http://localhost:5173'}/admin/lead-sources`;
    const sep = redirectBase.includes('?') ? '&' : '?';
    res.redirect(`${redirectBase}${sep}googleSheets=connected`);
  }));

  // Ad OAuth callbacks exchange nothing. They hand code and state to the frontend in the URL
  // fragment, and the signed-in admin who started the flow exchanges them.
  router.get('/google-ads/oauth/callback', adOAuthReturn(env, 'google'));
  router.get('/meta-ads/oauth/callback', adOAuthReturn(env, 'meta'));

  router.use(
    createAuthenticateJwt(env),
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    enforceTenantScope()
  );

  router.get('/', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.listLeadSources(getActor(req)));
  }));
  router.get('/google-sheets/oauth/url', asyncHandler(async (req, res) => {
    sendSuccess(res, service.getGoogleSheetsOAuthUrl(getActor(req), req.query.writeBack === '1'));
  }));
  router.get('/google-sheets/spreadsheets', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.listGoogleSpreadsheets(getActor(req)));
  }));
  router.get('/google-sheets/spreadsheets/:spreadsheetId/tabs', asyncHandler(async (req, res) => {
    const spreadsheetId = String(req.params.spreadsheetId || '').trim();
    const tab = typeof req.query.tab === 'string' ? req.query.tab : undefined;
    sendSuccess(res, await service.listGoogleSpreadsheetTabs(spreadsheetId, tab, getActor(req)));
  }));
  router.post('/google-sheets/sync', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.syncGoogleSheets(getActor(req)));
  }));
  router.get('/meta_ads/oauth/url', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.getFacebookPageOAuthUrl(getActor(req)));
  }));
  router.post('/meta_ads/oauth-pages', asyncHandler(async (req, res) => {
    const dto = metaOAuthPagesDtoSchema.parse(req.body);
    sendSuccess(res, await service.discoverMetaPages(dto, getActor(req)));
  }));
  router.post('/meta_ads/connect-page', asyncHandler(async (req, res) => {
    const dto = metaConnectPageDtoSchema.parse(req.body);
    sendSuccess(res, await service.connectMetaPage(dto, getActor(req)));
  }));
  router.get('/google-ads/webhook-config', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.getOrInitGoogleAdsWebhookConfig(getActor(req)));
  }));
  router.post('/google-ads/regenerate-key', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.regenerateGoogleAdsWebhookKey(getActor(req)));
  }));
  router.post('/:sourceKey/test', asyncHandler(async (req, res) => {
    const { sourceKey } = sourceKeyParamsSchema.parse(req.params);
    sendSuccess(res, await service.testLeadSourceConnection(sourceKey, getActor(req)));
  }));
  router.put('/:sourceKey', asyncHandler(async (req, res) => {
    const { sourceKey } = sourceKeyParamsSchema.parse(req.params);
    const dto = upsertLeadSourceDtoSchema.parse(req.body);
    sendSuccess(res, await service.upsertLeadSource(sourceKey, dto, getActor(req)));
  }));

  return router;
}

export function createMetaAdsRouter(options: CreateIntegrationsRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const service = options.integrationsService ?? new IntegrationsService(getPrismaClient, env);
  const router = Router();
  router.use(
    createAuthenticateJwt(env),
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    enforceTenantScope()
  );

  router.get('/', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.getMetaAds(getActor(req)));
  }));
  router.get('/analytics', asyncHandler(async (req, res) => {
    const query = metaAdsAnalyticsQuerySchema.parse(req.query);
    sendSuccess(res, await service.getMetaAdsAnalytics(getActor(req), query));
  }));
  router.put('/', asyncHandler(async (req, res) => {
    const dto = upsertMetaAdsDtoSchema.parse(req.body);
    sendSuccess(res, await service.upsertMetaAds(dto, getActor(req)));
  }));
  router.post('/connect-meta', asyncHandler(async (req, res) => {
    const dto = connectMetaAdsDtoSchema.parse(req.body);
    sendSuccess(res, await service.connectMetaAdsAccount(dto, getActor(req)));
  }));
  router.get('/meta/oauth/url', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.getMetaAdsMarketingOAuthUrl(getActor(req)));
  }));
  router.get('/google/oauth/url', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.getGoogleAdsOAuthUrl(getActor(req)));
  }));
  router.post('/connect/exchange', asyncHandler(async (req, res) => {
    const dto = exchangeAdCodeDtoSchema.parse(req.body);
    sendSuccess(res, await service.exchangeAdCode(dto, getActor(req)));
  }));
  router.post('/connect/confirm', asyncHandler(async (req, res) => {
    const dto = confirmAdAccountDtoSchema.parse(req.body);
    sendSuccess(res, await service.confirmAdAccount(dto, getActor(req)));
  }));
  router.delete('/connections/:platform', asyncHandler(async (req, res) => {
    const platform = z.enum(['meta', 'google']).parse(req.params.platform);
    sendSuccess(res, await service.disconnectAdAccount(platform, getActor(req)));
  }));
  router.post('/sync', asyncHandler(async (req, res) => {
    const hasBody = req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0;
    const dto = hasBody ? syncMetaAdsDtoSchema.parse(req.body) : {};
    if (dto.background) {
      const actor = getActor(req);
      if (!actor.tenantCustomerId) {
        throw new UnauthorizedError('Tenant customer context required');
      }
      const result = await enqueueMetaAdsSyncJob({
        customerId: actor.tenantCustomerId,
        startDate: dto.startDate,
        endDate: dto.endDate,
        datePreset: dto.datePreset,
      });
      sendSuccess(res, { ...result, accepted: true }, 202);
      return;
    }
    sendSuccess(res, await service.syncAdsCampaigns(getActor(req), dto));
  }));
  router.patch('/campaigns/:campaignId', asyncHandler(async (req, res) => {
    const campaignId = adCampaignParamSchema.parse(req.params.campaignId);
    const dto = updateAdCampaignDtoSchema.parse(req.body);
    sendSuccess(res, await service.updateAdCampaign(campaignId, dto, getActor(req)));
  }));
  router.put('/spend-limits', asyncHandler(async (req, res) => {
    const dto = setAdSpendLimitsDtoSchema.parse(req.body);
    sendSuccess(res, await service.setAdSpendLimits(dto, getActor(req)));
  }));
  router.post('/ad-actions', asyncHandler(async (req, res) => {
    const dto = prepareAdActionDtoSchema.parse(req.body);
    sendSuccess(res, await service.prepareAdAction(dto, getActor(req)));
  }));
  router.post('/ad-actions/:id/confirm', asyncHandler(async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    const dto = confirmAdActionDtoSchema.parse(req.body);
    sendSuccess(res, await service.confirmAdAction(id, dto, getActor(req)));
  }));
  router.get('/campaign-creation', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.getAdCreateOptions(getActor(req)));
  }));
  router.post('/campaign-creation', asyncHandler(async (req, res) => {
    const dto = createAdCampaignDtoSchema.parse(req.body);
    sendSuccess(res, await service.createAdCampaign(dto, getActor(req)), 201);
  }));
  router.post('/campaign-creation/:id/resolve', asyncHandler(async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    sendSuccess(res, await service.resolveAdCampaignCreation(id, getActor(req)));
  }));
  router.get('/conversion-events', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.listConversionEvents(getActor(req)));
  }));

  return router;
}

export function createExternalIntegrationsRouter(
  options: CreateIntegrationsRouterOptions = {}
): Router {
  const env = options.env ?? getEnv();
  const service = options.integrationsService ?? new IntegrationsService(getPrismaClient, env);
  const ingestService = options.ingestService ?? new IngestService(getPrismaClient, env);
  const clientPull = options.clientPullService ?? new ClientPullService(getPrismaClient, env);
  const router = Router();
  router.use(
    createAuthenticateJwt(env),
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    enforceTenantScope()
  );

  router.get('/license', asyncHandler(async (req, res) => {
    const actor = getActor(req);
    if (!actor.tenantCustomerId) throw new UnauthorizedError('Workspace context required');
    sendSuccess(res, await service.getIntegrationLicense(actor.tenantCustomerId, actor));
  }));

  router.get('/licenses', requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN), asyncHandler(async (req, res) => {
    const customerId = typeof req.query.customerId === 'string' ? z.string().uuid().parse(req.query.customerId) : undefined;
    const status = typeof req.query.status === 'string'
      ? z.enum(['Active', 'Inactive', 'Revoked']).parse(req.query.status)
      : undefined;
    sendSuccess(res, await service.listIntegrationLicenses(getActor(req), { customerId, status }));
  }));
  router.get('/licenses/:customerId', requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN), asyncHandler(async (req, res) => {
    const customerId = z.string().uuid().parse(req.params.customerId);
    sendSuccess(res, await service.getIntegrationLicense(customerId, getActor(req)));
  }));
  router.post('/licenses', requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN), asyncHandler(async (req, res) => {
    const dto = assignIntegrationLicenseDtoSchema.parse(req.body);
    sendSuccess(res, await service.assignIntegrationLicense(dto, getActor(req)), 201);
  }));
  router.patch('/licenses/:customerId/activate', requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN), asyncHandler(async (req, res) => {
    const customerId = z.string().uuid().parse(req.params.customerId);
    sendSuccess(res, await service.updateIntegrationLicenseStatus(customerId, 'Active', getActor(req)));
  }));
  router.patch('/licenses/:customerId/deactivate', requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN), asyncHandler(async (req, res) => {
    const customerId = z.string().uuid().parse(req.params.customerId);
    sendSuccess(res, await service.updateIntegrationLicenseStatus(customerId, 'Inactive', getActor(req)));
  }));
  router.patch('/licenses/:customerId/revoke', requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN), asyncHandler(async (req, res) => {
    const customerId = z.string().uuid().parse(req.params.customerId);
    sendSuccess(res, await service.updateIntegrationLicenseStatus(customerId, 'Revoked', getActor(req)));
  }));

  router.get('/write-back', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.getWriteBack(getActor(req)));
  }));
  router.put('/write-back', asyncHandler(async (req, res) => {
    const { url } = writeBackDtoSchema.parse(req.body);
    sendSuccess(res, await service.saveWriteBack(url, getActor(req)));
  }));
  router.get('/logs', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.listExternalSyncLogs(getActor(req)));
  }));
  router.get('/memberships', asyncHandler(async (req, res) => {
    const query = listExternalMembershipsQuerySchema.parse(req.query);
    const result = await service.listExternalMemberships(query, getActor(req));
    sendSuccess(res, result.items, 200, result.meta);
  }));
  router.get('/failed-events', asyncHandler(async (req, res) => {
    const actor = getActor(req);
    if (!actor.tenantCustomerId) throw new UnauthorizedError('Workspace context required');
    sendSuccess(res, await ingestService.listFailedEvents(actor.tenantCustomerId));
  }));
  router.post('/failed-events/:id/replay', asyncHandler(async (req, res) => {
    const actor = getActor(req);
    if (!actor.tenantCustomerId) throw new UnauthorizedError('Workspace context required');
    const { id } = uuidParamsSchema.parse(req.params);
    sendSuccess(res, await ingestService.replayFailedEvent(actor.tenantCustomerId, id));
  }));
  router.get('/api-keys', asyncHandler(async (req, res) => {
    const actor = getActor(req);
    if (!actor.tenantCustomerId) throw new UnauthorizedError('Workspace context required');
    sendSuccess(res, await ingestService.listApiKeys(actor.tenantCustomerId));
  }));
  router.post('/api-keys', asyncHandler(async (req, res) => {
    const actor = getActor(req);
    if (!actor.tenantCustomerId) throw new UnauthorizedError('Workspace context required');
    const dto = createWorkspaceApiKeyDtoSchema.parse(req.body);
    sendSuccess(res, await ingestService.createApiKey(actor.tenantCustomerId, dto), 201);
  }));
  router.post('/api-keys/:id/regenerate', asyncHandler(async (req, res) => {
    const actor = getActor(req);
    if (!actor.tenantCustomerId) throw new UnauthorizedError('Workspace context required');
    const { id } = uuidParamsSchema.parse(req.params);
    sendSuccess(res, await ingestService.regenerateApiKey(actor.tenantCustomerId, id), 201);
  }));
  router.put('/api-keys/:id/signing', asyncHandler(async (req, res) => {
    const actor = getActor(req);
    if (!actor.tenantCustomerId) throw new UnauthorizedError('Workspace context required');
    const { id } = uuidParamsSchema.parse(req.params);
    const dto = updateApiKeySigningDtoSchema.parse(req.body);
    sendSuccess(res, await ingestService.updateApiKeySigning(actor.tenantCustomerId, id, dto));
  }));
  router.delete('/api-keys/:id', asyncHandler(async (req, res) => {
    const actor = getActor(req);
    if (!actor.tenantCustomerId) throw new UnauthorizedError('Workspace context required');
    const { id } = uuidParamsSchema.parse(req.params);
    sendSuccess(res, await ingestService.revokeApiKey(actor.tenantCustomerId, id));
  }));

  router.get('/', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.listExternalIntegrations(getActor(req)));
  }));
  router.post('/', asyncHandler(async (req, res) => {
    const dto = createExternalIntegrationDtoSchema.parse(req.body);
    sendSuccess(res, await service.createExternalIntegration(dto, getActor(req)), 201);
  }));
  router.patch('/:id', asyncHandler(async (req, res) => {
    const { id } = uuidParamsSchema.parse(req.params);
    const dto = updateExternalIntegrationDtoSchema.parse(req.body);
    sendSuccess(res, await service.updateExternalIntegration(id, dto, getActor(req)));
  }));
  router.delete('/:id', asyncHandler(async (req, res) => {
    const { id } = uuidParamsSchema.parse(req.params);
    await service.deleteExternalIntegration(id, getActor(req));
    sendSuccess(res, { deleted: true });
  }));
  // INT-3: pulling from the client's own API. A run is started here and followed by pull-status.
  const startPull = (mode: PullMode) =>
    asyncHandler(async (req, res) => {
      const { id } = uuidParamsSchema.parse(req.params);
      sendSuccess(res, await clientPull.start(id, mode, getActor(req)), 202);
    });
  router.post('/:id/sync', startPull('sync'));
  router.post('/:id/dry-run', startPull('dry_run'));
  router.post('/:id/backfill', startPull('backfill'));
  router.get('/:id/pull-status', asyncHandler(async (req, res) => {
    const { id } = uuidParamsSchema.parse(req.params);
    sendSuccess(res, await clientPull.status(id, getActor(req)));
  }));
  router.post('/:id/test', asyncHandler(async (req, res) => {
    const { id } = uuidParamsSchema.parse(req.params);
    sendSuccess(res, await clientPull.test(id, getActor(req)));
  }));

  return router;
}

export function createInstagramRouter(options: CreateIntegrationsRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const service = options.integrationsService ?? new IntegrationsService(getPrismaClient, env);
  const router = Router();
  router.use(
    createAuthenticateJwt(env),
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    enforceTenantScope()
  );

  router.get('/comment-rules', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.listInstagramRules(getActor(req)));
  }));
  router.post('/comment-rules', asyncHandler(async (req, res) => {
    const dto = createInstagramRuleDtoSchema.parse(req.body);
    sendSuccess(res, await service.createInstagramRule(dto, getActor(req)), 201);
  }));
  router.patch('/comment-rules/:id', asyncHandler(async (req, res) => {
    const { id } = uuidParamsSchema.parse(req.params);
    const dto = updateInstagramRuleDtoSchema.parse(req.body);
    sendSuccess(res, await service.updateInstagramRule(id, dto, getActor(req)));
  }));
  router.delete('/comment-rules/:id', asyncHandler(async (req, res) => {
    const { id } = uuidParamsSchema.parse(req.params);
    await service.deleteInstagramRule(id, getActor(req));
    sendSuccess(res, { deleted: true });
  }));
  router.get('/logs', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.listInstagramLogs(getActor(req)));
  }));

  return router;
}
