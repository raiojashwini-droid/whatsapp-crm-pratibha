import type { AppEnv } from '../../config/env';

export class GoogleAdsError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly googleErrorCode?: string
  ) {
    super(message);
    this.name = 'GoogleAdsError';
  }
}

export interface GoogleAdsCampaignMetric {
  id: string;
  name: string;
  status: string;
  dailyBudget: number;
  budgetResourceName?: string;
  sharedBudget?: boolean;
  spent: number;
  impressions: number;
  clicks: number;
}

export interface GoogleOAuthTokens {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
}

export interface GoogleAdsCampaign {
  id: string;
  name: string;
  enabled: boolean;
  dailyBudget: number;
  budgetResourceName: string;
  sharedBudget: boolean;
  dailyPeriod: boolean;
}

export interface GoogleAdsAccount {
  id: string;
  name?: string;
  currency?: string;
  timeZone?: string;
  /** Manager account to send as login-customer-id. Absent when the user has direct access. */
  loginCustomerId?: string;
}

/** Which account to call, and through which manager. */
export interface GoogleAdsCallContext {
  googleCustomerId: string;
  accessToken: string;
  loginCustomerId?: string | null;
}

const MAX_ROOT_ACCOUNTS = 50;
const MAX_PAGES = 20;

export const GOOGLE_ADS_OAUTH_SCOPE = 'https://www.googleapis.com/auth/adwords';

export class GoogleAdsClient {
  private readonly apiBase = 'https://googleads.googleapis.com/v26';

  constructor(
    private readonly env: AppEnv,
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  buildOAuthUrl(params: { clientId: string; redirectUri: string; state: string }): string {
    const query = new URLSearchParams({
      client_id: params.clientId,
      redirect_uri: params.redirectUri,
      response_type: 'code',
      scope: GOOGLE_ADS_OAUTH_SCOPE,
      access_type: 'offline',
      prompt: 'consent',
      state: params.state,
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${query.toString()}`;
  }

  async exchangeOAuthCode(params: {
    code: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
  }): Promise<GoogleOAuthTokens> {
    const res = await this.fetchImpl('https://oauth2.googleapis.com/token', {
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: params.code,
        client_id: params.clientId,
        client_secret: params.clientSecret,
        redirect_uri: params.redirectUri,
        grant_type: 'authorization_code',
      }).toString(),
    });
    const data = (await res.json().catch(() => ({}))) as GoogleOAuthTokens & {
      error?: string;
      error_description?: string;
    };
    if (!res.ok || !data.access_token) {
      throw new GoogleAdsError(
        data.error_description || data.error || 'Failed to exchange Google Ads OAuth code',
        res.status || 400,
        data.error
      );
    }
    return data;
  }

  async refreshAccessToken(params: {
    refreshToken: string;
    clientId: string;
    clientSecret: string;
  }): Promise<GoogleOAuthTokens> {
    const res = await this.fetchImpl('https://oauth2.googleapis.com/token', {
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        refresh_token: params.refreshToken,
        client_id: params.clientId,
        client_secret: params.clientSecret,
        grant_type: 'refresh_token',
      }).toString(),
    });
    const data = (await res.json().catch(() => ({}))) as GoogleOAuthTokens & {
      error?: string;
      error_description?: string;
    };
    if (!res.ok || !data.access_token) {
      throw new GoogleAdsError(
        data.error_description || data.error || 'Failed to refresh Google Ads access token',
        res.status || 401,
        data.error
      );
    }
    return data;
  }

  private headers(accessToken: string, loginCustomerId?: string | null): Record<string, string> {
    return {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      ...(loginCustomerId ? { 'login-customer-id': loginCustomerId.replace(/-/g, '') } : {}),
    };
  }

  private async request<T>(url: string, init: RequestInit, fallback: string): Promise<T> {
    const res = await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(15_000) });
    const data = (await res.json().catch(() => ({}))) as T & {
      error?: { message?: string; status?: string };
    };
    if (!res.ok) {
      throw new GoogleAdsError(
        data.error?.message || `${fallback} (${res.status})`,
        res.status,
        data.error?.status
      );
    }
    return data;
  }

  /** v26 pages are fixed at 10,000 rows; sending pageSize is an error. */
  private async search<T>(context: GoogleAdsCallContext, query: string): Promise<T[]> {
    const customerId = context.googleCustomerId.replace(/-/g, '').trim();
    const rows: T[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const data = await this.request<{ results?: T[]; nextPageToken?: string }>(
        `${this.apiBase}/customers/${customerId}/googleAds:search`,
        {
          method: 'POST',
          headers: this.headers(context.accessToken, context.loginCustomerId),
          body: JSON.stringify({ query, ...(pageToken ? { pageToken } : {}) }),
        },
        'Google Ads query error'
      );
      rows.push(...(data.results ?? []));
      pageToken = data.nextPageToken;
      if (!pageToken) break;
    }
    // Spend totals must not be computed from a partial list
    if (pageToken) throw new GoogleAdsError('Too many results to read completely', 502);
    return rows;
  }

  async listAccessibleCustomers(params: { accessToken: string }): Promise<string[]> {
    const data = await this.request<{ resourceNames?: string[] }>(
      `${this.apiBase}/customers:listAccessibleCustomers`,
      { method: 'GET', headers: { Authorization: `Bearer ${params.accessToken}` } },
      'Google Ads API error'
    );
    return (data.resourceNames ?? []).map((r) => r.replace(/^customers\//, ''));
  }

  /**
   * Accounts the user can advertise from, including accounts under manager accounts.
   * Manager accounts themselves are left out: they hold no campaigns.
   */
  async listSelectableAccounts(params: { accessToken: string }): Promise<GoogleAdsAccount[]> {
    const roots = (await this.listAccessibleCustomers(params)).slice(0, MAX_ROOT_ACCOUNTS);
    const found = new Map<string, GoogleAdsAccount>();
    let lastError: unknown = null;
    let failures = 0;

    for (const root of roots) {
      try {
        const rows = await this.search<{
          customerClient?: {
            id?: string | number;
            descriptiveName?: string;
            manager?: boolean;
            currencyCode?: string;
            timeZone?: string;
          };
        }>(
          { googleCustomerId: root, accessToken: params.accessToken, loginCustomerId: root },
          "SELECT customer_client.id, customer_client.descriptive_name, customer_client.manager, customer_client.currency_code, customer_client.time_zone, customer_client.status FROM customer_client WHERE customer_client.status = 'ENABLED'"
        );
        for (const { customerClient: client } of rows) {
          const id = String(client?.id ?? '');
          if (!id || client?.manager) continue;
          const direct = id === root;
          if (found.has(id) && !direct) continue;
          found.set(id, {
            id,
            name: client?.descriptiveName,
            currency: client?.currencyCode,
            timeZone: client?.timeZone,
            ...(direct ? {} : { loginCustomerId: root }),
          });
        }
      } catch (err) {
        // One closed or restricted account must not hide the others
        lastError = err;
        failures += 1;
      }
    }

    if (roots.length > 0 && failures === roots.length) throw lastError;
    return [...found.values()];
  }

  /** Currency and time zone set on the Google Ads account. */
  async getAccountLocale(context: GoogleAdsCallContext): Promise<{ currency?: string; timeZone?: string }> {
    const rows = await this.search<{ customer?: { currencyCode?: string; timeZone?: string } }>(
      context,
      'SELECT customer.currency_code, customer.time_zone FROM customer'
    );
    const account = rows[0]?.customer;
    return { currency: account?.currencyCode, timeZone: account?.timeZone };
  }

  /**
   * Every campaign that is not removed, with its budget. No date filter and no metrics, so
   * campaigns without any activity are included.
   */
  async listCampaigns(context: GoogleAdsCallContext): Promise<GoogleAdsCampaign[]> {
    const rows = await this.search<{
      campaign?: { id?: string; name?: string; status?: string };
      campaignBudget?: {
        resourceName?: string;
        amountMicros?: string | number;
        explicitlyShared?: boolean;
        period?: string;
      };
    }>(
      context,
      "SELECT campaign.id, campaign.name, campaign.status, campaign_budget.resource_name, campaign_budget.amount_micros, campaign_budget.explicitly_shared, campaign_budget.period FROM campaign WHERE campaign.status != 'REMOVED'"
    );
    return rows.map((row) => ({
      id: String(row.campaign?.id ?? ''),
      name: row.campaign?.name || 'Google Ads Campaign',
      enabled: row.campaign?.status === 'ENABLED',
      dailyBudget: Number(row.campaignBudget?.amountMicros ?? 0) / 1_000_000,
      budgetResourceName: row.campaignBudget?.resourceName ?? '',
      sharedBudget: row.campaignBudget?.explicitlyShared === true,
      // Anything but a daily budget cannot be compared with a daily cap
      dailyPeriod: !row.campaignBudget?.period || row.campaignBudget.period === 'DAILY',
    }));
  }

  /** Whether this account has a campaign with this numeric id. */
  async hasCampaign(context: GoogleAdsCallContext, campaignId: string): Promise<boolean> {
    if (!/^\d+$/.test(campaignId)) return false;
    const rows = await this.search<{ campaign?: { id?: string } }>(
      context,
      `SELECT campaign.id FROM campaign WHERE campaign.id = ${campaignId}`
    );
    return rows.some((row) => String(row.campaign?.id ?? '') === campaignId);
  }

  /** Without a period, the last 30 days. Null asks for all time. */
  async searchCampaignMetrics(
    context: GoogleAdsCallContext,
    window?: { since: string; until: string } | null
  ): Promise<GoogleAdsCampaignMetric[]> {
    const during =
      window === undefined
        ? ' WHERE segments.date DURING LAST_30_DAYS'
        : window === null
          ? ''
          : ` WHERE segments.date BETWEEN '${window.since}' AND '${window.until}'`;
    const campaigns = await this.listCampaigns(context);
    const rows = await this.search<{
      campaign?: { id?: string };
      metrics?: {
        costMicros?: string | number;
        impressions?: string | number;
        clicks?: string | number;
      };
    }>(
      context,
      `SELECT campaign.id, metrics.cost_micros, metrics.impressions, metrics.clicks FROM campaign${during}`
    );
    const metrics = new Map(rows.map((row) => [String(row.campaign?.id ?? ''), row.metrics]));

    return campaigns.map((c) => {
      const m = metrics.get(c.id);
      return {
        id: c.id,
        name: c.name,
        status: c.enabled ? 'Active' : 'Paused',
        dailyBudget: Number(c.dailyBudget.toFixed(2)),
        ...(c.budgetResourceName ? { budgetResourceName: c.budgetResourceName } : {}),
        sharedBudget: c.sharedBudget,
        spent: Number((Number(m?.costMicros ?? 0) / 1_000_000).toFixed(2)),
        impressions: Number(m?.impressions ?? 0),
        clicks: Number(m?.clicks ?? 0),
      };
    });
  }

  async updateCampaignStatus(
    params: GoogleAdsCallContext & { campaignId: string; status: 'ENABLED' | 'PAUSED' }
  ): Promise<void> {
    const customerId = params.googleCustomerId.replace(/-/g, '').trim();
    await this.request(
      `${this.apiBase}/customers/${customerId}/campaigns:mutate`,
      {
        method: 'POST',
        headers: this.headers(params.accessToken, params.loginCustomerId),
        body: JSON.stringify({
          operations: [
            {
              update: {
                resourceName: `customers/${customerId}/campaigns/${params.campaignId}`,
                status: params.status,
              },
              updateMask: 'status',
            },
          ],
        }),
      },
      'Google Ads mutate error'
    );
  }

  async updateCampaignBudget(
    params: GoogleAdsCallContext & { budgetResourceName: string; dailyBudgetAmount: number }
  ): Promise<void> {
    const customerId = params.googleCustomerId.replace(/-/g, '').trim();
    const amountMicros = String(Math.round(params.dailyBudgetAmount * 1_000_000));
    await this.request(
      `${this.apiBase}/customers/${customerId}/campaignBudgets:mutate`,
      {
        method: 'POST',
        headers: this.headers(params.accessToken, params.loginCustomerId),
        body: JSON.stringify({
          operations: [
            {
              update: { resourceName: params.budgetResourceName, amountMicros },
              updateMask: 'amount_micros',
            },
          ],
        }),
      },
      'Google Ads budget mutate error'
    );
  }
}
