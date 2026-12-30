/**
 * Server-side control of ad spend (AD-5a).
 *
 * - Caps are per workspace and platform, in the ad account's currency.
 * - Resume and budget changes are prepared, then confirmed once by the same admin, who echoes
 *   the amount and currency. Caps are checked against live platform data at both steps.
 * - Pause needs no confirmation and is never blocked by caps.
 * - Changes made directly in Meta or Google cannot be blocked. `check` finds them afterwards,
 *   pauses over-cap campaigns the CRM created and only alerts for the rest.
 */
import type { AdOperation, AdSpendLimit, Prisma, PrismaClient } from '@prisma/client';
import { ACTIVE_ROLES, type ActiveRole } from '../../common/constants/roles';
import {
  AppError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../../common/errors/AppError';
import { GoogleAdsError, type GoogleAdsClient } from '../../common/services/googleAdsClient';
import { MetaGraphError, type MetaCampaignBudgetRow, type MetaGraphClient } from '../../common/services/metaGraphClient';
import type { AdConnectionService, AdPlatform, ResolvedAdAccount } from './adConnections';
import { createDetails } from './adCreate';
import { fitsCurrency, metaFromMinor, metaToMinor } from './adMoney';

export const CONFIRM_MINUTES = 10;
const STALE_RUNNING_MS = 5 * 60 * 1000;
const PLATFORM_NAME: Record<AdPlatform, string> = { meta: 'Meta', google: 'Google Ads' };
/** The most each platform may spend over a period, as a multiple of the daily budget. */
const OVERSPEND: Record<AdPlatform, { day: number; period: number; periodName: 'week' | 'month' }> = {
  meta: { day: 1.75, period: 7, periodName: 'week' },
  google: { day: 2, period: 30.4, periodName: 'month' },
};

/**
 * Where a campaign's daily budget lives. `lifetime` covers every budget that is not a daily
 * amount, and cannot be compared with a daily cap.
 */
export type BudgetType = 'campaign' | 'adset' | 'shared' | 'lifetime' | 'none';

export interface LiveCampaign {
  id: string;
  name: string;
  /** Switched on, whatever its review or delivery state. */
  active: boolean;
  budgetType: BudgetType;
  /** Major currency units. For `adset`, the sum of the ad sets that are switched on. */
  daily: number;
  /** Set for Google budgets, so a shared budget is counted once. */
  budgetKey?: string;
}

export interface LiveAccount {
  accountId: string;
  currency: string;
  timeZone: string;
  accessToken: string;
  loginCustomerId: string | null;
  campaigns: LiveCampaign[];
}

export interface Breach {
  type: 'CAMPAIGN_OVER_CAP' | 'TOTAL_OVER_CAP' | 'CANNOT_CHECK';
  campaignId?: string;
  name?: string;
  daily?: number;
  cap?: number;
  paused?: boolean;
}

export interface SpendActor {
  userId: string;
  role: ActiveRole;
  customerId: string;
}

export type LiveRead = { account: LiveAccount } | { error: string };

export function metaLiveCampaign(row: MetaCampaignBudgetRow, currency: string): LiveCampaign {
  const base = { id: row.id, name: row.name || row.id, active: row.status === 'ACTIVE' };
  const own = metaFromMinor(row.daily_budget, currency);
  if (own > 0) return { ...base, budgetType: 'campaign', daily: own };
  if (Number(row.lifetime_budget ?? 0) > 0) return { ...base, budgetType: 'lifetime', daily: 0 };

  if (row.adsets?.paging?.next) throw new MetaGraphError(`Too many ad sets to read in ${base.name}`, 502);
  const on = (row.adsets?.data ?? []).filter((a) => a.status === 'ACTIVE');
  if (on.some((a) => Number(a.lifetime_budget ?? 0) > 0)) return { ...base, budgetType: 'lifetime', daily: 0 };
  const sum = on.reduce((total, a) => total + metaFromMinor(a.daily_budget, currency), 0);
  return { ...base, budgetType: sum > 0 ? 'adset' : 'none', daily: sum };
}

const round = (value: number) => Math.round(value * 100) / 100;

/** Daily total of the switched-on campaigns, and the ones whose budget cannot be counted. */
export function activeDailyTotal(campaigns: LiveCampaign[]) {
  const counted = new Set<string>();
  const unknown: LiveCampaign[] = [];
  let total = 0;
  for (const c of campaigns) {
    if (!c.active) continue;
    if (c.budgetType === 'lifetime') {
      unknown.push(c);
      continue;
    }
    if (c.budgetType === 'shared' && c.budgetKey) {
      if (counted.has(c.budgetKey)) continue;
      counted.add(c.budgetKey);
    }
    total += c.daily;
  }
  return { total: round(total), unknown, countedBudgets: counted };
}

interface Change {
  kind: 'RESUME' | 'SET_BUDGET';
  target: LiveCampaign;
  newDaily: number;
}

/**
 * Throws when the change is not allowed. Lowering a budget needs no cap; everything else
 * needs caps set for this account and must fit inside them.
 */
export function assertAllowed(
  change: Change,
  campaigns: LiveCampaign[],
  platform: AdPlatform,
  currency: string,
  limit: AdSpendLimit | null
): void {
  const { kind, target, newDaily } = change;
  const manager = platform === 'meta' ? 'Meta Ads Manager' : 'Google Ads';

  if (target.budgetType === 'lifetime') {
    throw new BadRequestError(
      `"${target.name}" uses a lifetime or custom-period budget, so it cannot be checked against a daily cap. Manage it in ${manager}.`
    );
  }
  if (kind === 'SET_BUDGET') {
    if (target.budgetType === 'adset') {
      throw new BadRequestError(
        `"${target.name}" sets its budget on each ad set. Change the ad set budgets in ${manager}.`
      );
    }
    if (target.budgetType === 'shared') {
      throw new BadRequestError(
        `"${target.name}" uses a shared budget, so a change would affect other campaigns too. Change it in ${manager}.`
      );
    }
    if (target.budgetType === 'none') {
      throw new BadRequestError(`"${target.name}" has no daily budget to change. Manage it in ${manager}.`);
    }
    if (!fitsCurrency(newDaily, currency)) {
      throw new BadRequestError(`${currency} does not allow that many decimal places.`);
    }
    if (newDaily === target.daily) throw new BadRequestError('That is already the daily budget.');
    if (newDaily < target.daily) return;
  } else {
    if (target.active) throw new BadRequestError(`"${target.name}" is already running.`);
    if (target.budgetType === 'none') {
      throw new BadRequestError(`"${target.name}" has no daily budget that can be checked. Manage it in ${manager}.`);
    }
  }

  if (!limit) {
    throw new BadRequestError(
      `Set spend caps for this ${PLATFORM_NAME[platform]} account before resuming or raising a budget.`
    );
  }
  const perCampaign = Number(limit.maxDailyPerCampaign);
  if (newDaily > perCampaign) {
    throw new BadRequestError(
      `${currency} ${newDaily} a day is over your cap of ${currency} ${perCampaign} per campaign.`
    );
  }
  // A budget change on a paused campaign spends nothing until it is resumed, which checks the total.
  if (kind === 'SET_BUDGET' && !target.active) return;

  const others = activeDailyTotal(campaigns.filter((c) => c.id !== target.id));
  if (others.unknown.length > 0) {
    throw new BadRequestError(
      `The total cannot be worked out: ${others.unknown.map((c) => `"${c.name}"`).join(', ')} uses a lifetime or custom-period budget.`
    );
  }
  const alreadyCounted = target.budgetKey ? others.countedBudgets.has(target.budgetKey) : false;
  const total = round(others.total + (alreadyCounted ? 0 : newDaily));
  const maxTotal = Number(limit.maxTotalDaily);
  if (total > maxTotal) {
    throw new BadRequestError(
      `This would bring running daily budgets to ${currency} ${total}, over your total cap of ${currency} ${maxTotal}.`
    );
  }
}

export class AdSpendService {
  constructor(
    private readonly getPrisma: () => PrismaClient,
    private readonly connections: AdConnectionService,
    private readonly meta: MetaGraphClient,
    private readonly google: GoogleAdsClient
  ) {}

  // --- Live platform data ---

  private async connected(customerId: string, platform: AdPlatform): Promise<ResolvedAdAccount> {
    const account = await this.connections.resolve(customerId, platform);
    if (!account) throw new BadRequestError(`${PLATFORM_NAME[platform]} Ads account is not connected`);
    return account;
  }

  private async locale(account: ResolvedAdAccount, accessToken: string) {
    let { currency, timeZone } = account;
    if (!currency || !timeZone) {
      if (account.platform === 'meta') {
        const bare = (id?: string) => (id ?? '').replace(/^act_/, '');
        const found = (await this.meta.getAdAccounts({ accessToken })).find(
          (a) => bare(a.account_id || a.id) === bare(account.accountId)
        );
        currency ||= found?.currency;
        timeZone ||= found?.timezone_name;
      } else {
        const found = await this.google.getAccountLocale(this.googleCall(account, accessToken));
        currency ||= found.currency;
        timeZone ||= found.timeZone;
      }
    }
    if (!currency || !timeZone) {
      throw new BadRequestError('The ad account currency and time zone could not be read.');
    }
    return { currency, timeZone };
  }

  private googleCall(account: { accountId: string; loginCustomerId: string | null }, accessToken: string) {
    return { googleCustomerId: account.accountId, loginCustomerId: account.loginCustomerId, accessToken };
  }

  async readAccount(customerId: string, account: ResolvedAdAccount): Promise<LiveAccount> {
    const accessToken = await this.connections.accessToken(customerId, account);
    const { currency, timeZone } = await this.locale(account, accessToken);
    let campaigns: LiveCampaign[];
    if (account.platform === 'meta') {
      const rows = await this.meta.listCampaignBudgets({ adAccountId: account.accountId, accessToken });
      campaigns = rows.map((row) => metaLiveCampaign(row, currency));
    } else {
      const rows = await this.google.listCampaigns(this.googleCall(account, accessToken));
      campaigns = rows.map((c) => ({
        id: c.id,
        name: c.name,
        active: c.enabled,
        budgetType: !c.dailyPeriod ? 'lifetime' : c.dailyBudget <= 0 ? 'none' : c.sharedBudget ? 'shared' : 'campaign',
        daily: c.dailyPeriod ? c.dailyBudget : 0,
        ...(c.budgetResourceName ? { budgetKey: c.budgetResourceName } : {}),
      }));
    }
    return {
      accountId: account.accountId,
      loginCustomerId: account.loginCustomerId,
      currency,
      timeZone,
      accessToken,
      campaigns,
    };
  }

  /** A failed read is recorded, so the admin sees that the cap check did not run. */
  private async liveOrRefuse(customerId: string, platform: AdPlatform): Promise<LiveAccount> {
    const account = await this.connected(customerId, platform);
    try {
      return await this.readAccount(customerId, account);
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'unknown error';
      await this.recordCheckFailure(customerId, platform, reason);
      throw new AppError(
        502,
        'AD_PLATFORM_UNREADABLE',
        `Live data could not be read from ${PLATFORM_NAME[platform]}, so the cap check did not run. Resume and budget changes are blocked; you can still pause. (${reason})`
      );
    }
  }

  // --- Caps ---

  private requireWorkspaceAdmin(actor: SpendActor): void {
    if (actor.role === ACTIVE_ROLES.SUPER_ADMIN) {
      throw new ForbiddenError('Only the workspace admin can set caps or raise ad spend. You can still pause.');
    }
  }

  private usableLimit(limit: AdSpendLimit | null, account: { accountId: string; currency: string }) {
    return limit && limit.accountId === account.accountId && limit.currency === account.currency ? limit : null;
  }

  private findLimit(customerId: string, platform: AdPlatform) {
    return this.getPrisma().adSpendLimit.findUnique({
      where: { customerId_platform: { customerId, platform } },
    });
  }

  async setLimits(
    actor: SpendActor,
    input: { platform: AdPlatform; maxDailyPerCampaign: number; maxTotalDaily: number }
  ): Promise<void> {
    this.requireWorkspaceAdmin(actor);
    const { platform, maxDailyPerCampaign, maxTotalDaily } = input;
    const { customerId } = actor;
    if (maxTotalDaily < maxDailyPerCampaign) {
      throw new BadRequestError('The total cap cannot be lower than the cap for one campaign.');
    }
    const account = await this.connected(customerId, platform);
    const accessToken = await this.connections.accessToken(customerId, account);
    const { currency } = await this.locale(account, accessToken);
    const previous = await this.findLimit(customerId, platform);
    const data = {
      accountId: account.accountId,
      currency,
      maxDailyPerCampaign,
      maxTotalDaily,
      updatedByUserId: actor.userId,
    };
    await this.getPrisma().adSpendLimit.upsert({
      where: { customerId_platform: { customerId, platform } },
      update: data,
      create: { customerId, platform, ...data },
    });
    await this.audit(
      actor,
      'ad_spend.caps_set',
      platform,
      previous
        ? {
            currency: previous.currency,
            maxDailyPerCampaign: Number(previous.maxDailyPerCampaign),
            maxTotalDaily: Number(previous.maxTotalDaily),
          }
        : null,
      { currency, maxDailyPerCampaign, maxTotalDaily }
    );
  }

  /** Caps and the result of the last check, per platform, for the admin's screen. */
  async overview(customerId: string) {
    const rows = await this.getPrisma().adSpendLimit.findMany({ where: { customerId } });
    const result: Record<string, unknown> = {};
    for (const row of rows) {
      result[row.platform] = {
        accountId: row.accountId,
        currency: row.currency,
        maxDailyPerCampaign: Number(row.maxDailyPerCampaign),
        maxTotalDaily: Number(row.maxTotalDaily),
        lastCheckAt: row.lastCheckAt,
        lastCheckError: row.lastCheckError,
        breaches: (row.lastBreaches as unknown as Breach[] | null) ?? [],
      };
    }
    return result;
  }

  /** The caps that apply to this account and currency, if any are set. */
  async limitFor(customerId: string, platform: AdPlatform, account: { accountId: string; currency: string }) {
    return this.usableLimit(await this.findLimit(customerId, platform), account);
  }

  /** The record of a campaign the CRM created (or tried to), for this account. */
  private createdBy(customerId: string, campaignId: string) {
    return this.getPrisma().adOperation.findFirst({
      where: { customerId, platform: 'meta', kind: 'CREATE', campaignId },
    });
  }

  // --- Prepare and confirm ---

  async prepare(
    actor: SpendActor,
    input: { platform: AdPlatform; campaignId: string; action: 'RESUME' | 'SET_BUDGET'; dailyBudget?: number }
  ) {
    this.requireWorkspaceAdmin(actor);
    const { customerId } = actor;
    const { platform, action } = input;
    const live = await this.liveOrRefuse(customerId, platform);
    // Ownership: only campaigns of the connected account are in this list
    const target = live.campaigns.find((c) => c.id === input.campaignId);
    if (!target) throw new NotFoundError('This campaign is not in your connected ad account.');

    const newDaily = action === 'SET_BUDGET' ? round(input.dailyBudget ?? 0) : target.daily;
    const limit = this.usableLimit(await this.findLimit(customerId, platform), live);
    assertAllowed({ kind: action, target, newDaily }, live.campaigns, platform, live.currency, limit);
    const own = platform === 'meta' ? await this.createdBy(customerId, target.id) : null;
    if (own && action === 'RESUME' && own.status !== 'SUCCEEDED') {
      throw new BadRequestError(`"${target.name}" was not fully created, so it cannot be switched on here.`);
    }

    const expiresAt = new Date(Date.now() + CONFIRM_MINUTES * 60 * 1000);
    const op = await this.getPrisma().adOperation.create({
      data: {
        customerId,
        platform,
        accountId: live.accountId,
        kind: action,
        campaignId: target.id,
        campaignName: target.name.slice(0, 255),
        userId: actor.userId,
        currency: live.currency,
        timeZone: live.timeZone,
        oldDailyBudget: target.daily,
        newDailyBudget: newDaily,
        expiresAt,
      },
    });
    await this.audit(actor, 'ad_spend.prepared', target.id, this.state(target), {
      operationId: op.id,
      action,
      platform,
      currency: live.currency,
      newDailyBudget: newDaily,
    });

    const over = OVERSPEND[platform];
    return {
      id: op.id,
      action,
      platform,
      accountId: live.accountId,
      campaignId: target.id,
      campaignName: target.name,
      currency: live.currency,
      timeZone: live.timeZone,
      currentDailyBudget: target.daily,
      newDailyBudget: newDaily,
      maxSpendInOneDay: round(newDaily * over.day),
      maxSpendPerPeriod: round(newDaily * over.period),
      period: over.periodName,
      lifetimeSpendCap: (own && createDetails(own)?.spendCap) || null,
      runsAfterwards: action === 'RESUME' || target.active,
      caps: limit
        ? { maxDailyPerCampaign: Number(limit.maxDailyPerCampaign), maxTotalDaily: Number(limit.maxTotalDaily) }
        : null,
      expiresAt,
    };
  }

  async confirm(
    actor: SpendActor,
    operationId: string,
    echo: { amount: number; currency: string }
  ): Promise<{ operation: AdOperation; repeated: boolean }> {
    this.requireWorkspaceAdmin(actor);
    const prisma = this.getPrisma();
    const { customerId } = actor;
    const op = await prisma.adOperation.findUnique({ where: { id: operationId } });
    if (!op || op.customerId !== customerId || op.userId !== actor.userId) {
      throw new NotFoundError('This confirmation was not found. Start the change again.');
    }
    if (echo.currency !== op.currency || Math.abs(echo.amount - Number(op.newDailyBudget)) >= 0.005) {
      throw new BadRequestError('The confirmed amount or currency does not match what was shown.');
    }
    // A double click or retry gets the first result and changes nothing
    if (op.status === 'SUCCEEDED') return { operation: op, repeated: true };
    if (op.status === 'RUNNING') throw new ConflictError('This change is already being applied.');
    if (op.status !== 'PENDING') {
      throw new ConflictError(op.error || 'This confirmation can no longer be used. Start the change again.');
    }
    if (!op.expiresAt || op.expiresAt.getTime() <= Date.now()) {
      await prisma.adOperation.updateMany({ where: { id: op.id, status: 'PENDING' }, data: { status: 'EXPIRED' } });
      throw new ConflictError('This confirmation has expired. Start the change again.');
    }

    await this.claim(op);
    let live: LiveAccount;
    let target: LiveCampaign;
    try {
      live = await this.liveOrRefuse(customerId, op.platform);
      const found = live.campaigns.find((c) => c.id === op.campaignId);
      if (
        live.accountId !== op.accountId ||
        live.currency !== op.currency ||
        !found ||
        Math.abs(found.daily - Number(op.oldDailyBudget)) >= 0.005
      ) {
        throw new ConflictError('The campaign or ad account changed since you reviewed it. Start the change again.');
      }
      target = found;
      const limit = this.usableLimit(await this.findLimit(customerId, op.platform), live);
      assertAllowed(
        { kind: op.kind as Change['kind'], target, newDaily: Number(op.newDailyBudget) },
        live.campaigns,
        op.platform,
        live.currency,
        limit
      );
    } catch (err) {
      // Nothing was sent to the platform
      await this.finish(actor, op, 'FAILED', err instanceof Error ? err.message : 'Check failed');
      throw err;
    }

    try {
      await this.apply(op, live, target);
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      const rejected =
        (err instanceof MetaGraphError || err instanceof GoogleAdsError) && status !== undefined && status < 500;
      const message = err instanceof Error ? err.message : 'The platform call failed';
      if (rejected) {
        await this.finish(actor, op, 'FAILED', message);
        throw new BadRequestError(`${PLATFORM_NAME[op.platform]} refused the change: ${message}`);
      }
      await this.finish(actor, op, 'UNKNOWN', message);
      throw new AppError(
        502,
        'AD_CHANGE_UNKNOWN',
        `${PLATFORM_NAME[op.platform]} did not answer, so it is unknown whether the change was applied. Sync campaigns and check before trying again.`
      );
    }
    const done = await this.finish(actor, op, 'SUCCEEDED');
    await this.patchSnapshot(
      customerId,
      op.campaignId,
      op.kind === 'RESUME' ? { status: 'ACTIVE', switchedOn: true } : { dailyBudget: Number(op.newDailyBudget) }
    );
    return { operation: done, repeated: false };
  }

  /** Marks the operation as running. Only one change per workspace and platform runs at a time. */
  async claim(op: AdOperation): Promise<void> {
    await this.getPrisma().$transaction(async (tx) => {
      // Locks the caps row, so two confirmations cannot both fit under the same cap
      await tx.adSpendLimit.updateMany({
        where: { customerId: op.customerId, platform: op.platform },
        data: { updatedAt: new Date() },
      });
      const scope = { customerId: op.customerId, platform: op.platform, status: 'RUNNING' as const };
      await tx.adOperation.updateMany({
        where: { ...scope, updatedAt: { lt: new Date(Date.now() - STALE_RUNNING_MS) } },
        data: { status: 'UNKNOWN', error: 'Interrupted before the result was saved' },
      });
      if (await tx.adOperation.findFirst({ where: scope, select: { id: true } })) {
        throw new ConflictError('Another ad change is being applied. Try again in a moment.');
      }
      const claimed = await tx.adOperation.updateMany({
        where: { id: op.id, status: 'PENDING' },
        data: { status: 'RUNNING' },
      });
      if (claimed.count !== 1) throw new ConflictError('This change is already being applied.');
    });
  }

  private async apply(op: AdOperation, live: LiveAccount, target: LiveCampaign): Promise<void> {
    const amount = Number(op.newDailyBudget);
    if (op.platform === 'meta') {
      if (op.kind === 'RESUME') await this.switchOnNewAd(op.customerId, live.accessToken, target.id);
      await this.meta.updateAdCampaign({
        campaignId: target.id,
        accessToken: live.accessToken,
        ...(op.kind === 'RESUME'
          ? { status: 'ACTIVE' as const }
          : { dailyBudgetCents: metaToMinor(amount, live.currency) }),
      });
      return;
    }
    const call = this.googleCall(live, live.accessToken);
    if (op.kind === 'RESUME') {
      await this.google.updateCampaignStatus({ ...call, campaignId: target.id, status: 'ENABLED' });
      return;
    }
    await this.google.updateCampaignBudget({
      ...call,
      budgetResourceName: target.budgetKey ?? '',
      dailyBudgetAmount: amount,
    });
  }

  /**
   * A campaign the CRM created also has its ad set and ad paused. The first confirmed resume
   * switches them on while the campaign is still paused, so nothing spends until the last step.
   * Later resumes leave them alone, in case someone paused one on purpose.
   */
  private async switchOnNewAd(customerId: string, accessToken: string, campaignId: string): Promise<void> {
    const own = await this.createdBy(customerId, campaignId);
    const details = own && createDetails(own);
    if (!own || !details || details.activatedAt) return;
    for (const id of [details.ids.ad, details.ids.adSet]) {
      if (id) await this.meta.updateAdCampaign({ campaignId: id, accessToken, status: 'ACTIVE' });
    }
    await this.getPrisma().adOperation.update({
      where: { id: own.id },
      data: { details: { ...details, activatedAt: new Date().toISOString() } as unknown as Prisma.InputJsonValue },
    });
  }

  private async finish(
    actor: SpendActor,
    op: AdOperation,
    status: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN',
    error?: string
  ): Promise<AdOperation> {
    const saved = await this.getPrisma().adOperation.update({
      where: { id: op.id },
      data: { status, error: error ?? null },
    });
    await this.audit(
      actor,
      `ad_spend.${op.kind.toLowerCase()}.${status.toLowerCase()}`,
      op.campaignId,
      { dailyBudget: Number(op.oldDailyBudget), ...(op.kind === 'RESUME' ? { status: 'PAUSED' } : {}) },
      {
        operationId: op.id,
        platform: op.platform,
        currency: op.currency,
        dailyBudget: Number(op.newDailyBudget),
        ...(op.kind === 'RESUME' ? { status: 'ACTIVE' } : {}),
        ...(error ? { error } : {}),
      }
    );
    return saved;
  }

  // --- Pause ---

  private async ownsCampaign(
    customerId: string,
    account: ResolvedAdAccount,
    accessToken: string,
    campaignId: string
  ): Promise<boolean> {
    try {
      if (account.platform === 'google') {
        return await this.google.hasCampaign(this.googleCall(account, accessToken), campaignId);
      }
      const owner = await this.meta.getCampaignAccountId({ campaignId, accessToken });
      return owner !== '' && owner === account.accountId.replace(/^act_/, '');
    } catch {
      // The platform could not be read: accept a campaign seen in the last sync of this account,
      // because a pause must not wait for it
      const ws = await this.getPrisma().metaAdsWorkspace.findUnique({ where: { customerId } });
      const snapshot = (Array.isArray(ws?.campaignsSnapshot) ? ws.campaignsSnapshot : []) as Array<
        Record<string, unknown>
      >;
      return snapshot.some(
        (c) => String(c.id) === campaignId && (c.platform === 'google' ? 'google' : 'meta') === account.platform
      );
    }
  }

  async pause(actor: SpendActor, platform: AdPlatform, campaignId: string): Promise<void> {
    const { customerId } = actor;
    const account = await this.connected(customerId, platform);
    const accessToken = await this.connections.accessToken(customerId, account);
    if (!(await this.ownsCampaign(customerId, account, accessToken, campaignId))) {
      await this.audit(actor, 'ad_spend.pause.refused', campaignId, null, { platform });
      throw new NotFoundError('This campaign is not in your connected ad account.');
    }
    try {
      await this.pauseOnPlatform(account, accessToken, campaignId);
    } catch (err) {
      const error = err instanceof Error ? err.message : 'The platform call failed';
      await this.audit(actor, 'ad_spend.pause.failed', campaignId, null, { platform, error });
      throw err;
    }
    await this.audit(actor, 'ad_spend.pause.succeeded', campaignId, null, { platform, status: 'PAUSED' });
    await this.patchSnapshot(customerId, campaignId, { status: 'PAUSED', switchedOn: false });
  }

  private async pauseOnPlatform(
    account: { platform?: AdPlatform; accountId: string; loginCustomerId: string | null },
    accessToken: string,
    campaignId: string,
    platform = account.platform
  ): Promise<void> {
    if (platform === 'meta') {
      await this.meta.updateAdCampaign({ campaignId, accessToken, status: 'PAUSED' });
      return;
    }
    await this.google.updateCampaignStatus({
      ...this.googleCall(account, accessToken),
      campaignId,
      status: 'PAUSED',
    });
  }

  // --- Changes made outside the CRM ---

  /**
   * Compares live data with the caps. Run after each sync and after caps change.
   * `preread` avoids reading the platform twice.
   */
  async check(customerId: string, platform: AdPlatform, preread?: LiveRead): Promise<void> {
    const limit = await this.findLimit(customerId, platform);
    if (!limit) return;

    let read = preread;
    if (!read) {
      try {
        const account = await this.connected(customerId, platform);
        read = { account: await this.readAccount(customerId, account) };
      } catch (err) {
        read = { error: err instanceof Error ? err.message : 'unknown error' };
      }
    }
    if ('error' in read) {
      await this.recordCheckFailure(customerId, platform, read.error);
      return;
    }
    const live = read.account;
    if (!this.usableLimit(limit, live)) {
      await this.recordCheckFailure(
        customerId,
        platform,
        'The caps were set for a different ad account or currency. Set them again.'
      );
      return;
    }

    const perCampaign = Number(limit.maxDailyPerCampaign);
    const maxTotal = Number(limit.maxTotalDaily);
    const breaches: Breach[] = [];
    for (const c of live.campaigns) {
      if (!c.active) continue;
      if (c.budgetType === 'lifetime') {
        breaches.push({ type: 'CANNOT_CHECK', campaignId: c.id, name: c.name });
      } else if (c.daily > perCampaign) {
        breaches.push({ type: 'CAMPAIGN_OVER_CAP', campaignId: c.id, name: c.name, daily: c.daily, cap: perCampaign });
      }
    }
    const { total } = activeDailyTotal(live.campaigns);
    if (total > maxTotal) breaches.push({ type: 'TOTAL_OVER_CAP', daily: total, cap: maxTotal });

    await this.pauseOverCap(customerId, platform, live, breaches, maxTotal);
    await this.saveCheck(customerId, platform, null, breaches);
  }

  /** Pauses only campaigns the CRM created, newest first until the total fits again. */
  private async pauseOverCap(
    customerId: string,
    platform: AdPlatform,
    live: LiveAccount,
    breaches: Breach[],
    maxTotal: number
  ): Promise<void> {
    if (breaches.length === 0) return;
    const created = await this.getPrisma().adOperation.findMany({
      // Also half-created ones: they are ours, and someone may switch them on in Ads Manager
      where: { customerId, platform, accountId: live.accountId, kind: 'CREATE', campaignId: { not: '' } },
      orderBy: { createdAt: 'desc' },
      select: { campaignId: true },
    });
    const ours = created
      .map((op) => live.campaigns.find((c) => c.id === op.campaignId))
      .filter((c): c is LiveCampaign => Boolean(c?.active));

    const flagged = new Set(breaches.map((b) => b.campaignId).filter(Boolean));
    const toPause = ours.filter((c) => flagged.has(c.id));
    for (const c of ours) {
      const remaining = activeDailyTotal(live.campaigns.filter((x) => !toPause.includes(x))).total;
      if (remaining <= maxTotal) break;
      if (!toPause.includes(c)) toPause.push(c);
    }

    for (const c of toPause) {
      let error: string | null = null;
      try {
        await this.pauseOnPlatform(live, live.accessToken, c.id, platform);
        await this.patchSnapshot(customerId, c.id, { status: 'PAUSED', switchedOn: false });
      } catch (err) {
        // Still active, so the next check tries again
        error = err instanceof Error ? err.message : 'The platform call failed';
      }
      await this.getPrisma().adOperation.create({
        data: {
          customerId,
          platform,
          accountId: live.accountId,
          kind: 'AUTO_PAUSE',
          status: error ? 'FAILED' : 'SUCCEEDED',
          campaignId: c.id,
          campaignName: c.name.slice(0, 255),
          currency: live.currency,
          timeZone: live.timeZone,
          oldDailyBudget: c.daily,
          error,
        },
      });
      const own = breaches.find((b) => b.campaignId === c.id);
      if (own) own.paused = !error;
      else breaches.push({ type: 'TOTAL_OVER_CAP', campaignId: c.id, name: c.name, daily: c.daily, paused: !error });
    }
  }

  async recordCheckFailure(customerId: string, platform: AdPlatform, reason: string): Promise<void> {
    await this.saveCheck(customerId, platform, reason.slice(0, 500));
  }

  /** Stores the result and notifies the admin when it is new. Breaches are kept if a read fails. */
  private async saveCheck(
    customerId: string,
    platform: AdPlatform,
    error: string | null,
    breaches?: Breach[]
  ): Promise<void> {
    const limit = await this.findLimit(customerId, platform);
    if (!limit) return;
    await this.getPrisma().adSpendLimit.update({
      where: { customerId_platform: { customerId, platform } },
      data: {
        lastCheckAt: new Date(),
        lastCheckError: error,
        ...(breaches ? { lastBreaches: breaches as unknown as Prisma.InputJsonValue } : {}),
      },
    });

    const name = PLATFORM_NAME[platform];
    const key = (list: Breach[]) =>
      list
        .map((b) => `${b.type}:${b.campaignId ?? ''}`)
        .sort()
        .join('|');
    let notice: { title: string; message: string } | null = null;
    if (error && !limit.lastCheckError) {
      notice = { title: `${name} spend cap check did not run`, message: error };
    } else if (
      breaches?.length &&
      key(breaches) !== key((limit.lastBreaches as unknown as Breach[] | null) ?? [])
    ) {
      const paused = breaches.filter((b) => b.paused).length;
      notice = {
        title: `${name} spend is over your caps`,
        message: `${breaches.length} issue(s) found; ${paused} campaign(s) paused. Open the ads page to review.`,
      };
    }
    if (!notice) return;
    await this.getPrisma().notification.create({
      data: {
        customerId,
        userId: null,
        targetRole: 'CUSTOMER_ADMIN',
        type: 'AD_SPEND_CAP',
        ...notice,
        route: '/meta-ads',
      },
    });
  }

  // --- Internals ---

  private state(c: LiveCampaign): Prisma.InputJsonValue {
    return { status: c.active ? 'ACTIVE' : 'PAUSED', dailyBudget: c.daily, budgetType: c.budgetType };
  }

  private async patchSnapshot(customerId: string, campaignId: string, patch: Record<string, unknown>) {
    const prisma = this.getPrisma();
    const ws = await prisma.metaAdsWorkspace.findUnique({ where: { customerId } });
    if (!Array.isArray(ws?.campaignsSnapshot)) return;
    const campaigns = (ws.campaignsSnapshot as Array<Record<string, unknown>>).map((c) =>
      String(c.id) === campaignId ? { ...c, ...patch, updatedAt: new Date().toISOString() } : c
    );
    await prisma.metaAdsWorkspace.update({
      where: { customerId },
      data: { campaignsSnapshot: campaigns as Prisma.InputJsonValue },
    });
  }

  private async audit(
    actor: SpendActor,
    action: string,
    resourceId: string,
    beforeState: Prisma.InputJsonValue | null,
    afterState: Prisma.InputJsonValue
  ): Promise<void> {
    await this.getPrisma().auditLog?.create({
      data: {
        customerId: actor.customerId,
        actorUserId: actor.userId,
        action,
        resourceType: 'AdSpend',
        resourceId: resourceId.slice(0, 64),
        ...(beforeState === null ? {} : { beforeState }),
        afterState,
      },
    });
  }
}
