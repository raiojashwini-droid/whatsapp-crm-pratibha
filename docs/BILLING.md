# Billing (WL-4 and WL-5)

What the billing features do, what has to be configured, and what is still undecided.

## Deploying

1. `npm install` (nodemailer was added for the alert emails).
2. `npx prisma migrate deploy` (migrations 0031 to 0037, plus any earlier ones not yet applied).
3. Set the environment variables below and restart. The frontend needs a new build.

Behaviour that changes on deploy:

- An expired subscription no longer blocks anything (`SUBSCRIPTION_ENFORCEMENT_ENABLED=false`).
- `PUT /billing/pricing` is gone. Prices are changed through the rate card.
- New recharges no longer get an `INV-nnnnnn` reference. A number appears only when a GST invoice is issued.
- Auto-recharge settings are no longer accepted or returned. The database columns stay, unused.
- A low-balance alert level below INR 100 can no longer be saved. Levels already saved keep working.

## Configure in the app (Super Admin, Billing)

| Screen | What to set | Until it is set |
|---|---|---|
| Rate Card | Meta cost and margin per category and currency. Custom rates per client | INR keeps the existing prices. USD, GBP and EUR workspaces cannot send paid messages |
| Subscriptions & Coupons | Monthly price per currency (INR starts at 1999), coupons | No price is shown for USD, GBP, EUR |
| GST & Invoices | GST rate, SAC code, whether the recharge amount includes GST. Seller details are pre-filled | No invoice is issued, and recharges made meanwhile never get one |

Each workspace fills in its own billing details (legal name, GSTIN, state code, address) on its wallet page.

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | none | Recharges and refunds |
| `RAZORPAY_WEBHOOK_SECRET` | none | Signs the webhook; only the webhook credits a wallet |
| `RATE_CARD_NOTICE_DAYS` | 15 | Shortest notice before a changed price takes effect |
| `LOW_BALANCE_MIN_INR` | 100 | Lowest alert level a workspace can set |
| `LOW_BALANCE_MIN_USD`, `_GBP`, `_EUR` | 0 (none) | Same, other currencies |
| `SUBSCRIPTION_ENFORCEMENT_ENABLED` | false | `true` blocks expired workspaces |
| `PLATFORM_WHATSAPP_PHONE_NUMBER_ID`, `PLATFORM_WHATSAPP_ACCESS_TOKEN` | none | The platform's sender for alerts |
| `WHATSAPP_TEMPLATE_LOW_BALANCE`, `_PAYMENT_SUCCESS`, `_PAYMENT_FAILED` | none | Approved template name per alert |
| `WHATSAPP_TEMPLATE_LANGUAGE` | en | Language code of those templates |
| `SMTP_HOST`, `SMTP_FROM`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` | off | Low-balance email |

## Razorpay

Subscribe the webhook (`/api/v1/wallet/webhook`) to: `payment.captured`, `order.paid`, `payment.failed`,
`refund.processed`, `refund.failed`, `payment.dispute.created`.
USD, GBP and EUR recharges need international currencies enabled on the Razorpay account.

## WhatsApp templates

Create these in the platform's WhatsApp Business account, with body variables in this order:

| Alert | {{1}} | {{2}} | {{3}} |
|---|---|---|---|
| Low balance | company name | available balance | alert level |
| Payment success | company name | amount paid | Razorpay payment id |
| Payment failed | company name | amount | |

Alerts go to the workspace's WhatsApp number, or its phone number. Numbers need the country code.
An alert raised while its template is not configured is not sent later.

## Invoices and credit notes

- Numbers look like `INV/26-27/000001` and `CN/26-27/000001`, restart each April (Indian time) and have no gaps.
- GST added on top: the customer pays amount plus GST and the wallet is credited the amount.
  GST included: the wallet is credited what was paid.
- Buyer state 07 (or unknown) gives CGST and SGST; any other state gives IGST.
- A refund of an invoiced recharge issues a credit note. A Super Admin can also issue one by hand; it moves no money.
- The PDF prints Latin characters only. Names in Indian scripts print as `?`.

## Refunds

- Refundable is the smaller of the unused balance (less money held for messages) and what is left of the
  workspace's Razorpay recharges, newest first. Admin credits are not refundable.
- Approval debits the wallet, then calls Razorpay with an idempotency key per item
  ([Razorpay docs](https://razorpay.com/docs/api/refunds/normal-refunds-idempotent)).
  A refusal returns the money to the wallet.
- A refund Razorpay did not answer clearly is retried, then shown as `Review`. Check the Razorpay dashboard
  before choosing "Was refunded" or "Was not refunded".

## Still to decide

- GST rate, SAC code, inclusive or exclusive. Have an accountant check the invoice layout and place-of-supply rule.
- Invoices for USD, GBP and EUR recharges (export of services): none are issued.
- Invoices for subscription payments: none are issued.
- Whether subscription prices include GST.
- Meta's actual cost per category and currency.
- A refund fee, a time limit or a minimum: there is only a 1.00 minimum.
- Subscription prices outside INR.
- When to start blocking expired workspaces.
- Rate change notices are shown in the app only, not emailed.
