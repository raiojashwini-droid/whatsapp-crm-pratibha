# Click-to-WhatsApp attribution and Meta conversion feedback

## What is sent

| Milestone | Meta event | Trigger |
| --- | --- | --- |
| Qualified | `QualifiedLead` | A lead's stage changes to Qualified |
| Booked | `LeadSubmitted` | An appointment is created |

Each event carries: event name, event time, our event ID, the WhatsApp Business Account ID and
the ad click ID (`ctwa_clid`). No name, phone, email or message text. Meta only; nothing goes to Google.

## Rules

- The admin must switch conversion feedback on and accept the notice. A switch saved as on
  before this release counts as off.
- The event is credited to the latest ad click before it, no older than `CAPI_CLICK_MAX_AGE_DAYS`
  (default 90; Meta documents no limit).
- Opt-out (lead, contact or WhatsApp chat) and the switch are checked when queuing and when sending.
- One event per lead and event name, ever. A skipped event is not queued again.
- Meta rejects events older than 7 days (by event time).
- Retried (up to 5 attempts) only when Meta certainly did not accept it: rate limit or connection
  refused. A rejection is `Failed`. A timeout or server error is `Unknown` and is not resent.
- `Failed` and `Unknown` events are listed on the Meta Ads page.

## Setup

1. In the Meta app, request Advanced Access to `whatsapp_business_manage_events` (with
   `whatsapp_business_management`).
2. After approval, add the permission to the Embedded Signup configuration. Meta does not document
   what signup does with a permission that is not approved yet, so do not add it to the live
   configuration before approval. To try it earlier, use a copy of the configuration with a test app user.
3. Existing customers reconnect WhatsApp so their token includes the permission. Without it,
   events show as Failed.

## Deploy and rollback

Migration `0029_ad_conversions` only adds tables and columns. The sender runs on the existing
60-second scheduler. Rollback: redeploy the previous code and leave the tables; nothing is sent.
Clicks received while the old code runs are not recorded.
