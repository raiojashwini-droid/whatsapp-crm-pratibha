/**
 * Meta Click-to-WhatsApp campaign creation (AD-5b).
 *
 * - Everything is created PAUSED. Switching it on goes through the AD-5a confirmation and caps.
 * - The campaign needs a daily budget inside the caps and a lifetime spend_cap.
 * - One form submission carries one request key, so a double click or retry creates nothing new.
 * - A refused step is cleaned up. An unanswered one is left as UNKNOWN, which blocks further
 *   creation until the admin has it checked: Meta documents no idempotency key.
 */
import type { AdOperation, Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { ACTIVE_ROLES } from '../../common/constants/roles';
import {
  AppError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../../common/errors/AppError';
import { MetaGraphError, type MetaGraphClient } from '../../common/services/metaGraphClient';
import type { AdConnectionService } from './adConnections';
import { fitsCurrency, metaFromMinor, metaToMinor } from './adMoney';
import type { AdSpendService, SpendActor } from './adSpend';

export const PAGE_PERMISSIONS = ['pages_show_list', 'pages_read_engagement', 'pages_manage_ads'];
const REQUIRED_PERMISSIONS = ['ads_management', ...PAGE_PERMISSIONS];
export const RECONNECT_MESSAGE =
  'Reconnect Meta Ads and allow access to your Facebook Page to create campaigns. Everything else keeps working.';

/** How long after an unanswered request an object that cannot be found is taken not to exist. */
const SETTLE_MS = 10 * 60 * 1000;

/** EU and EEA targeting needs beneficiary and payer details, which this form does not collect. */
const EU_EEA = new Set(
  'AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE IS LI NO'.split(' ')
);

/** About 1.4 MB, which keeps the request inside the 2 MB body limit. */
const MAX_IMAGE_BASE64 = 1_900_000;
const money = z.number().positive().max(1_000_000_000);

export const createAdCampaignDtoSchema = z
  .object({
    requestKey: z.string().uuid(),
    name: z.string().trim().min(3).max(100),
    pageId: z.string().regex(/^\d{3,32}$/),
    whatsappNumber: z.string().regex(/^\+?\d{8,15}$/).optional(),
    countries: z.array(z.string().regex(/^[A-Z]{2}$/)).min(1).max(10),
    ageMin: z.number().int().min(18).max(65),
    ageMax: z.number().int().min(18).max(65),
    message: z.string().trim().min(1).max(1000),
    headline: z.string().trim().min(1).max(80),
    imageBase64: z.string().min(100).max(MAX_IMAGE_BASE64).regex(/^[A-Za-z0-9+/]+=*$/),
    dailyBudget: money,
    spendCap: money,
    /** Housing, jobs, finance and political ads have their own rules and are not supported. */
    noSpecialCategory: z.literal(true),
  })
  .strict()
  .refine((v) => v.ageMin <= v.ageMax, { path: ['ageMax'], message: 'Maximum age is below minimum age' })
  .refine((v) => v.spendCap >= v.dailyBudget, {
    path: ['spendCap'],
    message: 'The lifetime spend cap cannot be lower than one day of budget',
  });

export type CreateAdCampaignInput = z.infer<typeof createAdCampaignDtoSchema>;

/** The Meta objects made so far, saved after each step so they can be removed. */
export interface CreateDetails {
  tag: string;
  name: string;
  spendCap: number;
  ids: { campaign?: string; adSet?: string; creative?: string; ad?: string };
  /** Set once the ad set and ad were switched on by a confirmed resume. */
  activatedAt?: string;
}

export const createDetails = (op: { details: Prisma.JsonValue | null }): CreateDetails | null =>
  (op.details as unknown as CreateDetails | null) ?? null;

export class AdCreateService {
  constructor(
    private readonly getPrisma: () => PrismaClient,
    private readonly connections: AdConnectionService,
    private readonly meta: MetaGraphClient,
    private readonly spend: AdSpendService
  ) {}

  private requireWorkspaceAdmin(actor: SpendActor): void {
    if (actor.role === ACTIVE_ROLES.SUPER_ADMIN) {
      throw new ForbiddenError('Only the workspace admin can create campaigns.');
    }
  }

  private async account(customerId: string) {
    const account = await this.connections.resolve(customerId, 'meta');
    if (!account) throw new BadRequestError('Meta Ads account is not connected');
    const accessToken = await this.connections.accessToken(customerId, account);
    return { account, accessToken };
  }

  private async missingPermissions(accessToken: string): Promise<string[]> {
    const granted = new Set(
      (await this.meta.getTokenPermissions({ accessToken }))
        .filter((p) => p.status === 'granted')
        .map((p) => p.permission)
    );
    return REQUIRED_PERMISSIONS.filter((p) => !granted.has(p));
  }

  private async advertisablePages(accessToken: string) {
    const pages = await this.meta.listAdPages({ accessToken });
    return pages.filter((p) => p.tasks?.includes('ADVERTISE')).map((p) => ({ id: p.id, name: p.name }));
  }

  private unresolved(customerId: string) {
    return this.getPrisma().adOperation.findMany({
      where: {
        customerId,
        kind: 'CREATE',
        OR: [
          { status: 'UNKNOWN' },
          { status: 'RUNNING', updatedAt: { lt: new Date(Date.now() - SETTLE_MS) } },
        ],
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /** What the form needs. Never changes anything, so a failure here disables creation only. */
  async options(actor: SpendActor) {
    this.requireWorkspaceAdmin(actor);
    const { customerId } = actor;
    const unresolved = (await this.unresolved(customerId)).map((op) => ({
      id: op.id,
      name: createDetails(op)?.name ?? op.campaignName,
      error: op.error,
    }));
    const blocked = (code: string, message: string) => ({ available: false as const, code, message, unresolved });
    try {
      const { account, accessToken } = await this.account(customerId);
      if ((await this.missingPermissions(accessToken)).length > 0) return blocked('RECONNECT', RECONNECT_MESSAGE);
      const pages = await this.advertisablePages(accessToken);
      if (pages.length === 0) {
        return blocked('RECONNECT', `No Facebook Page you can advertise for was shared. ${RECONNECT_MESSAGE}`);
      }
      const live = await this.spend.readAccount(customerId, account);
      const limit = await this.spend.limitFor(customerId, 'meta', live);
      if (!limit) return blocked('CAPS', 'Set spend caps for this Meta Ads account before creating a campaign.');
      return {
        available: true as const,
        pages,
        currency: live.currency,
        maxDailyPerCampaign: Number(limit.maxDailyPerCampaign),
        minDailyBudget: await this.minimumDaily(account.accountId, live.accessToken, live.currency),
        unresolved,
      };
    } catch (err) {
      return blocked('UNAVAILABLE', err instanceof Error ? err.message : 'Meta could not be read.');
    }
  }

  /** Meta's minimum for the account's currency, or null when it cannot be read (Meta still checks). */
  private async minimumDaily(adAccountId: string, accessToken: string, currency: string): Promise<number | null> {
    try {
      const rows = await this.meta.getMinimumBudgets({ adAccountId, accessToken });
      const row = rows.find((r) => r.currency === currency);
      return row?.min_daily_budget_imp ? metaFromMinor(row.min_daily_budget_imp, currency) : null;
    } catch {
      return null;
    }
  }

  async create(actor: SpendActor, input: CreateAdCampaignInput) {
    this.requireWorkspaceAdmin(actor);
    const { customerId } = actor;
    const prisma = this.getPrisma();
    const sent = () =>
      prisma.adOperation.findUnique({
        where: { customerId_requestKey: { customerId, requestKey: input.requestKey } },
      });

    const earlier = await sent();
    if (earlier) return this.repeat(earlier);
    if (input.countries.some((c) => EU_EEA.has(c))) {
      throw new BadRequestError('Targeting EU or EEA countries is not supported here. Create that campaign in Meta Ads Manager.');
    }
    const image = Buffer.from(input.imageBase64, 'base64');
    const isJpeg = image[0] === 0xff && image[1] === 0xd8;
    const isPng = image.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    if (!isJpeg && !isPng) throw new BadRequestError('The image must be a JPEG or PNG file.');
    if ((await this.unresolved(customerId)).length > 0) {
      throw new ConflictError('An earlier campaign has an unknown result. Check it before creating another.');
    }

    const { account, accessToken } = await this.account(customerId);
    if ((await this.missingPermissions(accessToken)).length > 0) {
      throw new AppError(403, 'AD_RECONNECT_REQUIRED', RECONNECT_MESSAGE);
    }
    if (!(await this.advertisablePages(accessToken)).some((p) => p.id === input.pageId)) {
      throw new BadRequestError('Choose a Facebook Page you can advertise for.');
    }
    const live = await this.spend.readAccount(customerId, account);
    const { currency } = live;
    const limit = await this.spend.limitFor(customerId, 'meta', live);
    if (!limit) throw new BadRequestError('Set spend caps for this Meta Ads account before creating a campaign.');
    if (!fitsCurrency(input.dailyBudget, currency) || !fitsCurrency(input.spendCap, currency)) {
      throw new BadRequestError(`${currency} does not allow that many decimal places.`);
    }
    if (input.dailyBudget > Number(limit.maxDailyPerCampaign)) {
      throw new BadRequestError(
        `${currency} ${input.dailyBudget} a day is over your cap of ${currency} ${Number(limit.maxDailyPerCampaign)} per campaign.`
      );
    }
    const minimum = await this.minimumDaily(account.accountId, live.accessToken, currency);
    if (minimum !== null && input.dailyBudget < minimum) {
      throw new BadRequestError(`Meta's minimum daily budget for this account is ${currency} ${minimum}.`);
    }
    // Stated by Meta in USD only; for other currencies Meta applies its own equivalent.
    if (currency === 'USD' && input.spendCap < 100) {
      throw new BadRequestError("Meta's minimum campaign spend cap is USD 100.");
    }

    let op: AdOperation;
    try {
      op = await prisma.adOperation.create({
        data: {
          customerId,
          platform: 'meta',
          accountId: account.accountId,
          kind: 'CREATE',
          campaignId: '',
          campaignName: input.name,
          userId: actor.userId,
          currency,
          timeZone: live.timeZone,
          newDailyBudget: input.dailyBudget,
          requestKey: input.requestKey,
        },
      });
    } catch (err) {
      // The same submission arrived twice at once; the other one is doing the work.
      const winner = await sent();
      if (winner) return this.repeat(winner);
      throw err;
    }
    try {
      await this.spend.claim(op);
    } catch (err) {
      await prisma.adOperation.deleteMany({ where: { id: op.id, status: 'PENDING' } });
      throw err;
    }
    return this.build(actor, op, input, account.accountId, live.accessToken, currency);
  }

  /** The same submission again: report what happened, create nothing. */
  private repeat(op: AdOperation) {
    if (op.status === 'SUCCEEDED') return { campaignId: op.campaignId, repeated: true };
    if (op.status === 'PENDING' || op.status === 'RUNNING') {
      throw new ConflictError('This campaign is already being created.');
    }
    if (op.status === 'UNKNOWN') {
      throw new AppError(502, 'AD_CHANGE_UNKNOWN', 'It is unknown whether this campaign was created. Use "Check and clean up".');
    }
    throw new ConflictError(op.error || 'This campaign could not be created.');
  }

  private async build(
    actor: SpendActor,
    op: AdOperation,
    input: CreateAdCampaignInput,
    adAccountId: string,
    accessToken: string,
    currency: string
  ) {
    const details: CreateDetails = { tag: `crm-${op.id.slice(0, 8)}`, name: input.name, spendCap: input.spendCap, ids: {} };
    const save = (data: Prisma.AdOperationUpdateInput = {}) =>
      this.getPrisma().adOperation.update({
        where: { id: op.id },
        data: { ...data, details: details as unknown as Prisma.InputJsonValue },
      });
    const name = `${input.name} [${details.tag}]`;
    const post = (edge: string, body: Record<string, unknown>) =>
      this.meta.createAdObject({ adAccountId, edge, accessToken, body });
    const created = async (edge: string, body: Record<string, unknown>) => {
      const { id } = await post(edge, body);
      if (!id) throw new MetaGraphError(`Meta returned no id for ${edge}`, 502);
      return id;
    };

    try {
      await save();
      await this.audit(actor, 'ad_create.requested', op.id, {
        name: input.name,
        currency,
        dailyBudget: input.dailyBudget,
        spendCap: input.spendCap,
        countries: input.countries.join(','),
      });
      const campaign = {
        name,
        objective: 'OUTCOME_ENGAGEMENT',
        special_ad_categories: [],
        status: 'PAUSED',
        daily_budget: metaToMinor(input.dailyBudget, currency),
        bid_strategy: 'LOWEST_COST_WITHOUT_CAP',
        spend_cap: metaToMinor(input.spendCap, currency),
      };
      // Meta documents validate_only for this step only.
      await post('campaigns', { ...campaign, execution_options: ['validate_only'] });
      details.ids.campaign = await created('campaigns', campaign);
      await save({ campaignId: details.ids.campaign });

      details.ids.adSet = await created('adsets', {
        name,
        campaign_id: details.ids.campaign,
        destination_type: 'WHATSAPP',
        optimization_goal: 'CONVERSATIONS',
        billing_event: 'IMPRESSIONS',
        promoted_object: {
          page_id: input.pageId,
          ...(input.whatsappNumber ? { whatsapp_phone_number: input.whatsappNumber } : {}),
        },
        targeting: {
          geo_locations: { countries: input.countries },
          age_min: input.ageMin,
          age_max: input.ageMax,
          targeting_automation: { advantage_audience: 0 },
        },
        // Meta's default is ACTIVE.
        status: 'PAUSED',
      });
      await save();

      const { hash } = await this.meta.uploadAdImage({ adAccountId, accessToken, base64: input.imageBase64 });
      details.ids.creative = await created('adcreatives', {
        name,
        object_story_spec: {
          page_id: input.pageId,
          link_data: {
            name: input.headline,
            message: input.message,
            image_hash: hash,
            link: 'https://api.whatsapp.com/send',
            call_to_action: { type: 'WHATSAPP_MESSAGE', value: { app_destination: 'WHATSAPP' } },
          },
        },
      });
      await save();

      details.ids.ad = await created('ads', {
        name,
        adset_id: details.ids.adSet,
        creative: { creative_id: details.ids.creative },
        status: 'PAUSED',
      });
      await save({ status: 'SUCCEEDED' });
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      const refused = err instanceof MetaGraphError && status !== undefined && status < 500;
      const message = (err as { userMessage?: string }).userMessage || (err instanceof Error ? err.message : 'The Meta call failed');
      if (!refused) {
        await save({ status: 'UNKNOWN', error: message });
        await this.audit(actor, 'ad_create.unknown', op.id, { error: message });
        throw new AppError(
          502,
          'AD_CHANGE_UNKNOWN',
          'Meta did not answer, so it is unknown what was created. Everything is paused. Use "Check and clean up".'
        );
      }
      const leftover = await this.remove(details, accessToken);
      const error = leftover.length
        ? `${message} Cleanup is unfinished (${leftover.join(', ')}); everything left is paused.`
        : message;
      // UNKNOWN keeps it on the admin's list until the cleanup is finished.
      await save({ status: leftover.length ? 'UNKNOWN' : 'FAILED', error });
      await this.audit(actor, 'ad_create.failed', op.id, { error });
      throw new BadRequestError(`Meta refused the campaign: ${error}`);
    }
    await this.audit(actor, 'ad_create.succeeded', op.id, { ...details.ids });
    return { campaignId: details.ids.campaign!, repeated: false };
  }

  /**
   * Deletes what was made, newest first. Meta does not say that deleting a campaign deletes its
   * ad sets and ads, so each is deleted by id. Returns what could not be deleted.
   * The image stays in the account's library: Meta reuses it by content, so it may not be ours.
   */
  private async remove(details: CreateDetails, accessToken: string): Promise<string[]> {
    const leftover: string[] = [];
    for (const key of ['ad', 'creative', 'adSet', 'campaign'] as const) {
      const id = details.ids[key];
      if (!id) continue;
      try {
        await this.meta.deleteAdObject({ id, accessToken });
        delete details.ids[key];
      } catch {
        leftover.push(`${key} ${id}`);
      }
    }
    return leftover;
  }

  /** For an unknown result: find what exists, delete it, and close the record. */
  async resolve(actor: SpendActor, operationId: string) {
    this.requireWorkspaceAdmin(actor);
    const { customerId } = actor;
    const prisma = this.getPrisma();
    const op = (await this.unresolved(customerId)).find((o) => o.id === operationId);
    if (!op) throw new NotFoundError('There is nothing to check for this campaign.');
    const details = createDetails(op);
    if (!details) {
      // Stopped before the first request: the details are saved before anything is sent.
      await prisma.adOperation.update({ where: { id: op.id }, data: { status: 'FAILED', error: 'Nothing was sent to Meta.' } });
      return { cleaned: true, message: 'Nothing was sent to Meta.' };
    }
    const { account, accessToken } = await this.account(customerId);
    if (account.accountId !== op.accountId) {
      throw new ConflictError('Connect the ad account this campaign was created in, then check again.');
    }

    if (!details.ids.campaign) {
      const rows = await this.meta.listCampaignBudgets({ adAccountId: account.accountId, accessToken });
      details.ids.campaign = rows.find((r) => r.name?.includes(`[${details.tag}]`))?.id;
      if (!details.ids.campaign && Date.now() - op.updatedAt.getTime() < SETTLE_MS) {
        throw new ConflictError('Meta does not show the campaign yet. Check again in a few minutes.');
      }
    }
    if (details.ids.campaign) {
      // The unanswered step may have made an object whose id was never received.
      const children = await this.meta.listCampaignChildren({ campaignId: details.ids.campaign, accessToken });
      for (const id of children.ads) if (id !== details.ids.ad) await this.meta.deleteAdObject({ id, accessToken });
      for (const id of children.adSets) if (id !== details.ids.adSet) await this.meta.deleteAdObject({ id, accessToken });
    }
    const leftover = await this.remove(details, accessToken);
    const error = leftover.length
      ? `Still not deleted: ${leftover.join(', ')}. Everything left is paused.`
      : 'Removed. An unused image or creative may remain in the ad account library; neither can spend.';
    await prisma.adOperation.update({
      where: { id: op.id },
      data: {
        status: leftover.length ? 'UNKNOWN' : 'FAILED',
        error,
        details: details as unknown as Prisma.InputJsonValue,
      },
    });
    await this.audit(actor, 'ad_create.resolved', op.id, { result: error });
    return { cleaned: leftover.length === 0, message: error };
  }

  private async audit(actor: SpendActor, action: string, resourceId: string, afterState: Prisma.InputJsonValue) {
    await this.getPrisma().auditLog?.create({
      data: {
        customerId: actor.customerId,
        actorUserId: actor.userId,
        action,
        resourceType: 'AdSpend',
        resourceId,
        afterState,
      },
    });
  }
}
