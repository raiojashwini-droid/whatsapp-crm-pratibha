/**
 * Meta and Google ad account connections.
 *
 * OAuth flow: the admin starts it (single-use state bound to user + workspace), the public
 * callback only hands code and state back to the frontend, and the signed-in admin exchanges
 * them. A link sent to someone else therefore cannot attach their ad account to the sender.
 *
 * Accounts connected earlier by pasting a token still live on LeadSource; they are read as a
 * fallback while no AdConnection row exists for that platform.
 */
import crypto from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { BadRequestError, ConflictError, ForbiddenError, UnauthorizedError } from '../../common/errors/AppError';
import { GoogleAdsError, type GoogleAdsClient } from '../../common/services/googleAdsClient';
import type { MetaGraphClient } from '../../common/services/metaGraphClient';
import { decryptSecret, encryptSecret } from '../../common/utils/crypto';
import { DEFAULT_META_GRAPH_API_VERSION, type AppEnv } from '../../config/env';

export type AdPlatform = 'meta' | 'google';

export interface AdActor {
  userId: string;
  customerId: string;
}

export interface ResolvedAdAccount {
  platform: AdPlatform;
  method: 'oauth' | 'token';
  accountId: string;
  accountName: string | null;
  loginCustomerId: string | null;
  currency?: string;
  timeZone?: string;
  accessToken: string;
  refreshToken: string;
  tokenExpiresAt: Date | null;
  lastSyncAt: Date | null;
  lastSyncStatus: string | null;
  needsReconnect: boolean;
}

interface ListedAccount {
  id: string;
  name?: string;
  currency?: string;
  timeZone?: string;
  loginCustomerId?: string;
}

interface PendingTokens {
  use: 'ad-pending';
  customerId: string;
  platform: AdPlatform;
  accessToken: string;
  refreshToken: string;
  tokenExpiresAt: string;
  accounts: ListedAccount[];
}

const SESSION_MINUTES = 15;
const DEFAULT_META_TOKEN_DAYS = 60;
export const EXPIRY_WARNING_DAYS = 7;
const PLATFORM_NAME: Record<AdPlatform, string> = { meta: 'Meta Ads', google: 'Google Ads' };
const SOURCE_KEY: Record<AdPlatform, string> = { meta: 'meta_ads', google: 'google_ads' };

const hashState = (state: string) => crypto.createHash('sha256').update(state).digest('hex');

export class AdConnectionService {
  constructor(
    private readonly getPrisma: () => PrismaClient,
    private readonly env: AppEnv,
    private readonly metaClient: MetaGraphClient,
    private readonly googleClient: GoogleAdsClient
  ) {}

  // --- OAuth flow ---

  async start(platform: AdPlatform, actor: AdActor): Promise<{ url: string }> {
    const config = this.oauthConfig(platform);
    const state = crypto.randomBytes(32).toString('base64url');
    const prisma = this.getPrisma();
    await prisma.adConnectSession.deleteMany({
      where: { customerId: actor.customerId, expiresAt: { lt: new Date() } },
    });
    await prisma.adConnectSession.create({
      data: {
        stateHash: hashState(state),
        customerId: actor.customerId,
        userId: actor.userId,
        platform,
        expiresAt: new Date(Date.now() + SESSION_MINUTES * 60 * 1000),
      },
    });

    if (platform === 'google') {
      return {
        url: this.googleClient.buildOAuthUrl({
          clientId: config.clientId,
          redirectUri: config.redirectUri,
          state,
        }),
      };
    }
    const query = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: config.redirectUri,
      state,
      // ads_management is needed to pause campaigns and change budgets. The Page permissions
      // are only for creating campaigns: everything else works if they are not granted.
      scope: 'ads_read,ads_management,pages_show_list,pages_read_engagement,pages_manage_ads',
      // Asks again for a permission declined earlier
      auth_type: 'rerequest',
      response_type: 'code',
    });
    const version = this.env.META_GRAPH_API_VERSION || DEFAULT_META_GRAPH_API_VERSION;
    return { url: `https://www.facebook.com/${version}/dialog/oauth?${query.toString()}` };
  }

  /** Exchanges the code, only for the user and workspace that started the flow. */
  async exchange(input: { code: string; state: string }, actor: AdActor) {
    const prisma = this.getPrisma();
    const session = await prisma.adConnectSession.findUnique({
      where: { stateHash: hashState(input.state) },
    });
    this.assertOwnSession(session, actor);
    if (session.expiresAt.getTime() <= Date.now() || session.consumedAt) {
      throw new BadRequestError('This sign-in link has expired or was already used. Start the connection again.');
    }
    const claimed = await prisma.adConnectSession.updateMany({
      where: { id: session.id, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    if (claimed.count !== 1) {
      throw new BadRequestError('This sign-in link was already used. Start the connection again.');
    }

    const platform = session.platform as AdPlatform;
    const pending =
      platform === 'meta' ? await this.exchangeMeta(input.code) : await this.exchangeGoogle(input.code);
    if (pending.accounts.length === 0) {
      throw new BadRequestError(`No ${PLATFORM_NAME[platform]} account was found for this login.`);
    }

    const payload: PendingTokens = { use: 'ad-pending', customerId: actor.customerId, platform, ...pending };
    await prisma.adConnectSession.update({
      where: { id: session.id },
      data: { tokensEncrypted: encryptSecret(JSON.stringify(payload), this.env) },
    });

    const accounts = [];
    for (const account of pending.accounts) {
      accounts.push({
        id: account.id,
        name: account.name ?? account.id,
        currency: account.currency ?? null,
        timeZone: account.timeZone ?? null,
        inUseElsewhere: await this.isAccountTaken(platform, account.id, actor.customerId),
      });
    }
    return { sessionId: session.id, platform, accounts };
  }

  /** Saves the account the admin picked. */
  async confirm(input: { sessionId: string; accountId: string }, actor: AdActor): Promise<AdPlatform> {
    const prisma = this.getPrisma();
    const session = await prisma.adConnectSession.findUnique({ where: { id: input.sessionId } });
    this.assertOwnSession(session, actor);
    if (session.expiresAt.getTime() <= Date.now() || !session.tokensEncrypted) {
      throw new BadRequestError('This sign-in has expired. Start the connection again.');
    }
    const platform = session.platform as AdPlatform;
    const pending = JSON.parse(decryptSecret(session.tokensEncrypted, this.env)) as PendingTokens;
    if (pending.use !== 'ad-pending' || pending.customerId !== actor.customerId || pending.platform !== platform) {
      throw new ForbiddenError('This sign-in does not belong to this workspace.');
    }
    const account = pending.accounts.find((a) => a.id === input.accountId);
    if (!account) {
      throw new BadRequestError('Choose one of the accounts from this login.');
    }
    await this.assertAccountFree(platform, account.id, actor.customerId);

    const data = {
      status: 'Connected' as const,
      externalAccountId: account.id,
      loginCustomerId: account.loginCustomerId ?? null,
      accountName: account.name?.slice(0, 191) ?? null,
      currency: account.currency ?? null,
      timeZone: account.timeZone ?? null,
      tokensEncrypted: encryptSecret(
        JSON.stringify({
          customerId: actor.customerId,
          accessToken: pending.accessToken,
          refreshToken: pending.refreshToken,
        }),
        this.env
      ),
      tokenExpiresAt: new Date(pending.tokenExpiresAt),
      connectedByUserId: actor.userId,
      lastSyncAt: null,
      lastSyncStatus: 'Connected',
    };

    try {
      await prisma.$transaction(async (tx) => {
        const claimed = await tx.adConnectSession.updateMany({
          where: { id: session.id, tokensEncrypted: { not: null } },
          data: { tokensEncrypted: null },
        });
        if (claimed.count !== 1) throw new BadRequestError('This sign-in was already used.');

        const previous = await tx.adConnection.findUnique({
          where: { customerId_platform: { customerId: actor.customerId, platform } },
        });
        await tx.adConnection.upsert({
          where: { customerId_platform: { customerId: actor.customerId, platform } },
          update: data,
          create: { customerId: actor.customerId, platform, ...data },
        });
        await this.removeTokenPasteData(tx, actor.customerId, platform);
        await this.updateWorkspace(tx, actor.customerId, platform, {
          accountId: account.id,
          accountName: account.name ?? null,
          dropCampaigns: previous?.externalAccountId !== account.id,
        });
        await this.audit(tx, actor, 'ad_connection.connected', platform, { accountId: account.id });
      });
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002') throw this.takenError(platform);
      throw err;
    }
    return platform;
  }

  /**
   * Deletes our tokens. The grant is not revoked at Meta or Google, because that would also
   * break Page lead capture and Google Sheets for the same login.
   */
  async disconnect(platform: AdPlatform, actor: AdActor): Promise<void> {
    const cleared = {
      status: 'Disconnected' as const,
      externalAccountId: null,
      loginCustomerId: null,
      accountName: null,
      tokensEncrypted: null,
      tokenExpiresAt: null,
      lastSyncStatus: null,
    };
    await this.getPrisma().$transaction(async (tx) => {
      await tx.adConnection.upsert({
        where: { customerId_platform: { customerId: actor.customerId, platform } },
        update: cleared,
        create: { customerId: actor.customerId, platform, ...cleared },
      });
      await tx.adConnectSession.deleteMany({ where: { customerId: actor.customerId, platform } });
      await this.removeTokenPasteData(tx, actor.customerId, platform);
      await this.updateWorkspace(tx, actor.customerId, platform, {
        accountId: null,
        accountName: null,
        dropCampaigns: true,
      });
      await this.audit(tx, actor, 'ad_connection.disconnected', platform, {});
    });
  }

  // --- Using a connection ---

  async resolve(customerId: string, platform: AdPlatform): Promise<ResolvedAdAccount | null> {
    const prisma = this.getPrisma();
    const row = await prisma.adConnection?.findUnique({
      where: { customerId_platform: { customerId, platform } },
    });
    if (row) {
      if (row.status === 'Disconnected' || !row.externalAccountId) return null;
      const tokens = this.openTokens(row.tokensEncrypted, customerId);
      const expired =
        platform === 'meta' && Boolean(row.tokenExpiresAt && row.tokenExpiresAt.getTime() <= Date.now());
      return {
        platform,
        method: 'oauth',
        accountId: row.externalAccountId,
        accountName: row.accountName,
        loginCustomerId: row.loginCustomerId,
        currency: row.currency ?? undefined,
        timeZone: row.timeZone ?? undefined,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        tokenExpiresAt: row.tokenExpiresAt,
        lastSyncAt: row.lastSyncAt,
        lastSyncStatus: row.lastSyncStatus,
        needsReconnect: row.status === 'NeedsReconnect' || expired,
      };
    }
    return this.resolvePastedToken(customerId, platform);
  }

  private async resolvePastedToken(customerId: string, platform: AdPlatform): Promise<ResolvedAdAccount | null> {
    const prisma = this.getPrisma();
    const source = await prisma.leadSource.findUnique({
      where: { customerId_sourceKey: { customerId, sourceKey: SOURCE_KEY[platform] } },
    });
    if (!source?.connected) return null;
    const creds = this.readSourceCredentials(source.credentialsEncrypted);
    const metadata = (source.metadata ?? {}) as Record<string, unknown>;
    const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

    let accountId = '';
    let accessToken = '';
    if (platform === 'meta') {
      const ws = await prisma.metaAdsWorkspace.findUnique({ where: { customerId } });
      const external = text(source.externalAccountId);
      // externalAccountId holds the Page id when a Page is connected
      accountId =
        text(ws?.adAccountId) || text(metadata.adAccountId) || (external.startsWith('act_') ? external : '');
      accessToken = text(creds.marketingAccessToken) || text(creds.accessToken);
    } else {
      // A webhook key alone marks the lead source connected but is not an ad account
      if (!text(creds.accessToken) && !text(creds.refreshToken)) return null;
      accountId = text(source.externalAccountId);
      accessToken = text(creds.accessToken);
    }
    if (!accountId) return null;

    const expired =
      platform === 'meta' && Boolean(source.tokenExpiresAt && source.tokenExpiresAt.getTime() <= Date.now());
    return {
      platform,
      method: 'token',
      accountId,
      accountName: text(metadata.accountName) || null,
      loginCustomerId: null,
      currency: text(metadata.currency) || undefined,
      timeZone: text(metadata.timeZone) || undefined,
      accessToken,
      refreshToken: text(creds.refreshToken),
      tokenExpiresAt: source.tokenExpiresAt ?? null,
      lastSyncAt: source.lastSyncAt ?? null,
      lastSyncStatus: source.lastTestStatus ?? null,
      needsReconnect: expired,
    };
  }

  /** A token that can be used now. Refreshes Google tokens; throws when a reconnect is needed. */
  async accessToken(customerId: string, account: ResolvedAdAccount): Promise<string> {
    const name = PLATFORM_NAME[account.platform];
    if (account.platform === 'meta') {
      if (account.tokenExpiresAt && account.tokenExpiresAt.getTime() <= Date.now()) {
        await this.markNeedsReconnect(customerId, account);
        throw new UnauthorizedError(`${name} token has expired. Please reconnect ${name}.`);
      }
      if (account.needsReconnect || !account.accessToken) {
        throw new UnauthorizedError(`${name} access token is missing or no longer valid. Please reconnect ${name}.`);
      }
      return account.accessToken;
    }

    if (account.needsReconnect) {
      throw new UnauthorizedError(`${name} access was withdrawn. Please reconnect ${name}.`);
    }
    const fresh = account.tokenExpiresAt && account.tokenExpiresAt.getTime() > Date.now() + 60_000;
    if (fresh && account.accessToken) return account.accessToken;
    if (!account.refreshToken) {
      throw new UnauthorizedError(`${name} token expired and no refresh token is stored. Please reconnect ${name}.`);
    }
    const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: clientSecret } = this.env;
    if (!clientId || !clientSecret) {
      throw new BadRequestError('Google Ads OAuth client credentials are not configured');
    }

    let refreshed;
    try {
      refreshed = await this.googleClient.refreshAccessToken({
        refreshToken: account.refreshToken,
        clientId,
        clientSecret,
      });
    } catch (err) {
      if (err instanceof GoogleAdsError && err.googleErrorCode === 'invalid_grant') {
        await this.markNeedsReconnect(customerId, account);
        throw new UnauthorizedError(`${name} access was withdrawn or has expired. Please reconnect ${name}.`);
      }
      throw err;
    }
    const tokenExpiresAt = new Date(Date.now() + (refreshed.expires_in ?? 3600) * 1000);
    await this.saveRefreshedGoogleToken(customerId, account, refreshed.access_token, tokenExpiresAt);
    account.accessToken = refreshed.access_token;
    account.tokenExpiresAt = tokenExpiresAt;
    return refreshed.access_token;
  }

  private async saveRefreshedGoogleToken(
    customerId: string,
    account: ResolvedAdAccount,
    accessToken: string,
    tokenExpiresAt: Date
  ): Promise<void> {
    const prisma = this.getPrisma();
    if (account.method === 'oauth') {
      await prisma.adConnection.update({
        where: { customerId_platform: { customerId, platform: 'google' } },
        data: {
          tokensEncrypted: encryptSecret(
            JSON.stringify({ customerId, accessToken, refreshToken: account.refreshToken }),
            this.env
          ),
          tokenExpiresAt,
        },
      });
      return;
    }
    const where = { customerId_sourceKey: { customerId, sourceKey: 'google_ads' } };
    const source = await prisma.leadSource.findUnique({ where });
    // Keep the lead-form webhook key stored alongside the tokens
    const creds = this.readSourceCredentials(source?.credentialsEncrypted);
    const encrypted = encryptSecret(
      JSON.stringify({ ...creds, accessToken, refreshToken: account.refreshToken }),
      this.env
    );
    await prisma.leadSource.update({
      where,
      data: { credentialsEncrypted: { encrypted } as Prisma.InputJsonValue, tokenExpiresAt },
    });
  }

  async markNeedsReconnect(customerId: string, account: ResolvedAdAccount): Promise<void> {
    account.needsReconnect = true;
    if (account.method !== 'oauth') return;
    await this.getPrisma().adConnection.update({
      where: { customerId_platform: { customerId, platform: account.platform } },
      data: { status: 'NeedsReconnect' },
    });
  }

  async recordSync(customerId: string, account: ResolvedAdAccount, status: string, succeeded: boolean): Promise<void> {
    const prisma = this.getPrisma();
    const lastSyncAt = succeeded ? { lastSyncAt: new Date() } : {};
    if (account.method === 'oauth') {
      await prisma.adConnection.update({
        where: { customerId_platform: { customerId, platform: account.platform } },
        data: { lastSyncStatus: status, ...lastSyncAt },
      });
      return;
    }
    await prisma.leadSource.update({
      where: { customerId_sourceKey: { customerId, sourceKey: SOURCE_KEY[account.platform] } },
      data: { lastTestStatus: status, ...lastSyncAt },
    });
  }

  // --- Ownership of ad accounts ---

  private async isAccountTaken(platform: AdPlatform, accountId: string, customerId: string): Promise<boolean> {
    const prisma = this.getPrisma();
    const connected = await prisma.adConnection?.findFirst({
      where: {
        platform,
        externalAccountId: accountId,
        status: { not: 'Disconnected' },
        customerId: { not: customerId },
      },
      select: { customerId: true },
    });
    if (connected) return true;
    // Accounts connected by pasted token
    if (platform === 'meta') {
      return Boolean(
        await prisma.metaAdsWorkspace.findFirst?.({
          where: { adAccountId: accountId, connected: true, customerId: { not: customerId } },
          select: { customerId: true },
        })
      );
    }
    return Boolean(
      await prisma.leadSource.findFirst?.({
        where: {
          sourceKey: 'google_ads',
          externalAccountId: accountId,
          connected: true,
          customerId: { not: customerId },
        },
        select: { customerId: true },
      })
    );
  }

  private takenError(platform: AdPlatform) {
    return new ConflictError(
      platform === 'meta'
        ? 'This Meta Ad Account is already connected to another workspace'
        : 'This Google Ads account is already connected to another workspace'
    );
  }

  async assertAccountFree(platform: AdPlatform, accountId: string, customerId: string): Promise<void> {
    if (await this.isAccountTaken(platform, accountId, customerId)) throw this.takenError(platform);
  }

  // --- Internals ---

  private assertOwnSession<T extends { userId: string; customerId: string }>(
    session: T | null,
    actor: AdActor
  ): asserts session is T {
    if (!session || session.userId !== actor.userId || session.customerId !== actor.customerId) {
      throw new ForbiddenError(
        'This sign-in was not started by you for this workspace. Start the connection again.'
      );
    }
  }

  private oauthConfig(platform: AdPlatform): { clientId: string; clientSecret: string; redirectUri: string } {
    const [clientId, clientSecret, redirectUri] =
      platform === 'meta'
        ? [this.env.META_APP_ID, this.env.META_APP_SECRET, this.env.META_ADS_REDIRECT_URI]
        : [this.env.GOOGLE_CLIENT_ID, this.env.GOOGLE_CLIENT_SECRET, this.env.GOOGLE_ADS_REDIRECT_URI];
    if (!clientId || !clientSecret || !redirectUri) {
      const names =
        platform === 'meta'
          ? 'META_APP_ID, META_APP_SECRET and META_ADS_REDIRECT_URI'
          : 'GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_ADS_REDIRECT_URI';
      throw new BadRequestError(`${PLATFORM_NAME[platform]} OAuth is not configured. Set ${names}.`);
    }
    return { clientId, clientSecret, redirectUri };
  }

  private async exchangeMeta(code: string) {
    const { redirectUri } = this.oauthConfig('meta');
    const exchanged = await this.metaClient.exchangeOAuthCode({ code, redirectUri });
    let accessToken = exchanged.access_token;
    let expiresIn = exchanged.expires_in;
    try {
      const longLived = await this.metaClient.exchangeLongLivedToken({ accessToken });
      accessToken = longLived.access_token;
      expiresIn = longLived.expires_in ?? expiresIn;
    } catch {
      // the short token still works; its own expiry applies
    }
    const accounts = await this.metaClient.getAdAccounts({ accessToken });
    return {
      accessToken,
      refreshToken: '',
      tokenExpiresAt: new Date(
        Date.now() + (expiresIn ? expiresIn * 1000 : DEFAULT_META_TOKEN_DAYS * 86_400_000)
      ).toISOString(),
      accounts: accounts.map((a) => ({
        id: a.id,
        name: a.name,
        currency: a.currency,
        timeZone: a.timezone_name,
      })),
    };
  }

  private async exchangeGoogle(code: string) {
    const config = this.oauthConfig('google');
    const tokens = await this.googleClient.exchangeOAuthCode({ code, ...config });
    if (!tokens.refresh_token) {
      throw new BadRequestError('Google did not return offline access. Start the connection again and allow it.');
    }
    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      tokenExpiresAt: new Date(Date.now() + (tokens.expires_in ?? 3600) * 1000).toISOString(),
      accounts: await this.googleClient.listSelectableAccounts({ accessToken: tokens.access_token }),
    };
  }

  private openTokens(cipher: string | null, customerId: string): { accessToken: string; refreshToken: string } {
    const empty = { accessToken: '', refreshToken: '' };
    if (!cipher) return empty;
    try {
      const data = JSON.parse(decryptSecret(cipher, this.env)) as Record<string, string>;
      // Tokens are bound to their workspace, so a copied row is useless
      if (data.customerId !== customerId) return empty;
      return { accessToken: data.accessToken || '', refreshToken: data.refreshToken || '' };
    } catch {
      return empty;
    }
  }

  private readSourceCredentials(value: unknown): Record<string, string> {
    const cipher = (value as { encrypted?: unknown } | null | undefined)?.encrypted;
    if (typeof cipher !== 'string' || !cipher) return {};
    try {
      return JSON.parse(decryptSecret(cipher, this.env)) as Record<string, string>;
    } catch {
      return {};
    }
  }

  /**
   * Removes ad tokens and ad account fields from the lead source. The Facebook Page
   * connection and the Google Ads lead-form webhook key share that record and stay.
   */
  private async removeTokenPasteData(
    tx: Prisma.TransactionClient,
    customerId: string,
    platform: AdPlatform
  ): Promise<void> {
    const where = { customerId_sourceKey: { customerId, sourceKey: SOURCE_KEY[platform] } };
    const source = await tx.leadSource.findUnique({ where });
    if (!source) return;
    const creds = this.readSourceCredentials(source.credentialsEncrypted);
    const metadata = { ...((source.metadata ?? {}) as Record<string, unknown>) };
    for (const key of ['currency', 'timeZone', 'localeAccountId']) delete metadata[key];

    let connected: boolean;
    let externalAccountId = source.externalAccountId;
    if (platform === 'meta') {
      if (creds.accessToken === creds.marketingAccessToken && !creds.pageAccessToken) delete creds.accessToken;
      delete creds.marketingAccessToken;
      for (const key of ['adAccountId', 'accountName', 'accountStatus']) delete metadata[key];
      if (externalAccountId?.startsWith('act_')) externalAccountId = null;
      connected = source.connected && Boolean(creds.pageAccessToken || creds.accessToken);
    } else {
      delete creds.accessToken;
      delete creds.refreshToken;
      delete metadata.accessibleCustomers;
      externalAccountId = null;
      connected = Boolean(creds.webhookKey);
    }

    await tx.leadSource.update({
      where,
      data: {
        connected,
        externalAccountId,
        tokenExpiresAt: null,
        lastTestStatus: connected ? source.lastTestStatus : null,
        metadata: metadata as Prisma.InputJsonValue,
        ...(source.credentialsEncrypted
          ? {
              credentialsEncrypted: {
                encrypted: encryptSecret(JSON.stringify(creds), this.env),
              } as Prisma.InputJsonValue,
            }
          : {}),
      },
    });
  }

  private async updateWorkspace(
    tx: Prisma.TransactionClient,
    customerId: string,
    platform: AdPlatform,
    change: { accountId: string | null; accountName: string | null; dropCampaigns: boolean }
  ): Promise<void> {
    const ws = await tx.metaAdsWorkspace.findUnique({ where: { customerId } });
    const campaigns = (Array.isArray(ws?.campaignsSnapshot) ? ws.campaignsSnapshot : []) as Array<
      Record<string, unknown>
    >;
    const kept = campaigns.filter((c) => (c.platform === 'google' ? 'google' : 'meta') !== platform);

    let connected = change.accountId !== null;
    if (!connected) {
      const other: AdPlatform = platform === 'meta' ? 'google' : 'meta';
      const row = await tx.adConnection.findUnique({
        where: { customerId_platform: { customerId, platform: other } },
      });
      if (row) {
        connected = row.status !== 'Disconnected';
      } else {
        const source = await tx.leadSource.findUnique({
          where: { customerId_sourceKey: { customerId, sourceKey: SOURCE_KEY[other] } },
        });
        const creds = this.readSourceCredentials(source?.credentialsEncrypted);
        connected = Boolean(
          source?.connected && (creds.marketingAccessToken || creds.refreshToken || creds.accessToken)
        );
      }
    }

    const data = {
      connected,
      ...(platform === 'meta'
        ? { adAccountId: change.accountId, pageName: change.accountName?.slice(0, 191) ?? null }
        : {}),
      ...(change.dropCampaigns ? { campaignsSnapshot: kept as Prisma.InputJsonValue } : {}),
    };
    await tx.metaAdsWorkspace.upsert({
      where: { customerId },
      update: data,
      create: { customerId, ...data },
    });
  }

  async audit(
    tx: Prisma.TransactionClient | PrismaClient,
    actor: AdActor,
    action: string,
    platform: AdPlatform,
    afterState: Record<string, string>
  ): Promise<void> {
    await tx.auditLog?.create({
      data: {
        customerId: actor.customerId,
        actorUserId: actor.userId,
        action,
        resourceType: 'AdConnection',
        resourceId: platform,
        afterState,
      },
    });
  }
}
