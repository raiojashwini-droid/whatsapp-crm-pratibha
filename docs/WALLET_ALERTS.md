# Low-balance alerts and campaign pause (WL-5)

"Balance" means what can be spent: the wallet balance less money held for sent messages.

## Alert

- The workspace admin sets the level on the wallet page. Empty means no alert.
- A once-a-minute sweep raises one in-app notification per drop below the level.
- The next alert is armed only by a recharge, an admin credit or a level change that leaves the
  balance at or above the level, or by turning the alert off. A released hold or a refund does not.
- Email goes to the active Customer Admin users, with up to 5 attempts.

## Email

Off until `SMTP_HOST` and `SMTP_FROM` are set (`SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` optional).
Alerts raised while it is off are not emailed later.

## Campaign pause

- A WhatsApp campaign that cannot pay for its next message is paused. Its recipients stay Pending.
- Scheduled campaigns in the same workspace are paused as soon as the shortfall is found.
- Nothing resumes by itself. Send and Resume are refused while one message cannot be paid for.
- A campaign paused before it started, whose time has passed, asks for a new time.
- If an earlier attempt was cut off while a message was being sent, the recipient is marked Failed
  so that a person checks the chat before retrying. Retrying charges again.

## Limitation: workflows and automation rules

These do **not** wait for a recharge.

- A workflow run whose send cannot be paid for ends as Failed, and that contact does not get the
  step later.
- A scheduled rule or recipe records the send as "not retried" and drops that message.
- Inbox and AI replies fail visibly in the chat.

Making them wait needs an expiry, so that old reminders are not sent late.

## Deploy

Run migration `0031_wallet_low_balance` (adds columns and a table only).
