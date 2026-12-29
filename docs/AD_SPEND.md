# Ad spend controls (AD-5a)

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
