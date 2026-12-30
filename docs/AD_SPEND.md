# Ad spend controls (AD-5a) and campaign creation (AD-5b)

Applies to the connected Meta and Google Ads accounts.

## Rules

| Action | Caps needed | Confirmation | Who |
|---|---|---|---|
| Pause | No | No | Workspace admin, super admin |
| Lower a daily budget | No | Yes | Workspace admin |
| Resume, or raise a daily budget | Yes | Yes | Workspace admin |
| Set caps | n/a | No | Workspace admin |

Agents have no access. Caps are per platform: a maximum daily budget per campaign, and a maximum
total of running daily budgets. They are tied to the ad account and currency they were set for.

## API (under `/meta-ads`)

- `PATCH /campaigns/:campaignId` `{ platform, status: "PAUSED" }`
- `PUT /spend-limits` `{ platform, maxDailyPerCampaign, maxTotalDaily }`
- `POST /ad-actions` `{ platform, campaignId, action: "RESUME" | "SET_BUDGET", dailyBudget? }` returns
  what to show the admin. Nothing changes yet.
- `POST /ad-actions/:id/confirm` `{ amount, currency }` applies it. Same user, within 10 minutes, once.
- `GET /` includes `spendGuard`: caps, last check time, last check error and breaches.

Caps and campaign ownership are checked against live platform data at prepare and again at confirm.
If the platform cannot be read, resume and budget changes are refused.

## What is refused

- Lifetime or custom-period budgets: cannot be compared with a daily cap.
- Editing ad set budgets or Google shared budgets: change them on the platform.
- Running campaigns with a lifetime budget block every resume and raise on that account, because
  the total cannot be worked out.

## Changes made in Meta or Google

They cannot be blocked. After each sync (every 15 minutes, needs Redis) the account is compared
with the caps. Over-cap campaigns that the CRM created are paused; others are only reported, on the
ads page and as an admin notification. No campaign created outside the CRM is changed.

Caps limit daily budgets, not actual spend. Meta may spend up to 75% over a daily budget on one day
and Google up to twice it. Set a spending limit on the ad account as the backstop.

## Records

Every prepared change is a row in `AdOperation`, and requests, results, pauses and cap changes are
written to `AuditLog`. Automatic pauses have no user, so they are recorded in `AdOperation` only.
The old `MetaAdsWorkspace.dailySpendCap` column is not used as a cap.

## Creating a Click-to-WhatsApp campaign (AD-5b)

Workspace admin only. One campaign (objective `OUTCOME_ENGAGEMENT`, campaign-level daily budget,
lifetime `spend_cap`), one ad set (destination WhatsApp, optimised for conversations, countries and
age), one image ad. All are created `PAUSED`. Caps must be set first.

- `GET /meta-ads/campaign-creation` says whether creation is possible and why not.
- `POST /meta-ads/campaign-creation` creates. `requestKey` identifies one submission.
- `POST /meta-ads/campaign-creation/:id/resolve` checks an unknown result and deletes what exists.

Resume uses the confirmation above. For a campaign created here, the first resume also switches on
its ad and ad set, before the campaign. A campaign that was not fully created cannot be resumed here.

Meta documents no idempotency key. After an unanswered request nothing is retried, and no further
campaign can be created until the unknown one has been checked. Deleting a campaign is not
documented to delete its ad sets and ads, so each is deleted by id.

### Setup

- The Meta app needs `ads_management`, `pages_manage_ads`, `pages_read_engagement` and
  `pages_show_list` (advanced access through App Review for other businesses' accounts).
- Existing ad connections keep working without the Page permissions. Only creation asks to reconnect.
- The Facebook Page needs a linked WhatsApp number. It cannot be checked in advance; Meta refuses
  the ad set if it is missing, and what was made is deleted.

### Limits (from Meta's documentation)

- Minimum campaign `spend_cap`: USD 100 or the local equivalent. Only the USD figure is checked here.
- Minimum daily budget: per currency, read from `act_<id>/minimum_budgets`.

### Not supported

Cities, interests and custom audiences, video or carousel ads, EU and EEA targeting, and special
ad categories.
