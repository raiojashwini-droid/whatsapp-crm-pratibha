# Wallet ledger (WL-2, WL-3)

`WalletTransaction` is the ledger: the application only appends to it. Pending and failed gateway
payments live in `RechargeOrder`, which is mutable.

## Entry types

| `entryType` | `type` of new rows | Old rows (`entryType` NULL) are read as |
|---|---|---|
| Recharge | Recharge | Recharge, whatever the status |
| Hold (WL-3) | Hold | Hold |
| Debit | Deduction | Deduction, or a non-admin Debit |
| Release (WL-3) | Release | Release |
| Refund | Credit | a non-admin Credit |
| Adjustment | Credit or Debit | `paymentMethod = 'Admin Adjustment'` |

A message hold is only ever `type = 'Hold'`. Old pending recharges have `type = 'Recharge'` and
`status = 'Held'`: never treat `status = 'Held'` as a hold.

## Recharge rules

A success is credited only when a `RechargeOrder` (or an old `Held` recharge row) matches the order
reference, the amount and the currency. An order is credited once. Anything else captured is recorded
as a follow-up.

## Release 2: block UPDATE, DELETE and TRUNCATE

Not in `prisma/migrations` yet, on purpose: deploys run `prisma migrate deploy`. After release 1 has
taken real recharges, add this as migration `0026_wallet_ledger_append_only`.

<!-- sql:append-only -->
```sql
CREATE FUNCTION wallet_ledger_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'WalletTransaction is append-only: % is not allowed', TG_OP;
END $$;
CREATE TRIGGER "WalletTransaction_no_change" BEFORE UPDATE OR DELETE ON "WalletTransaction"
  FOR EACH ROW EXECUTE FUNCTION wallet_ledger_append_only();
CREATE TRIGGER "WalletTransaction_no_truncate" BEFORE TRUNCATE ON "WalletTransaction"
  FOR EACH STATEMENT EXECUTE FUNCTION wallet_ledger_append_only();
ALTER TABLE "WalletTransaction" ADD CONSTRAINT "WalletTransaction_debit_link_check" CHECK (
  "entryType" IS DISTINCT FROM 'Debit' OR "messageId" IS NOT NULL OR "usageReference" IS NOT NULL
) NOT VALID;
```

The last statement makes every new debit name its message or usage record. `NOT VALID` leaves
older rows unchecked. Apply this only after the WL-3 code is deployed and stable, because older
code writes debits without a link.

To remove it (required before rolling back to code older than release 1, which updates rows):

<!-- sql:drop-append-only -->
```sql
DROP TRIGGER "WalletTransaction_no_change" ON "WalletTransaction";
DROP TRIGGER "WalletTransaction_no_truncate" ON "WalletTransaction";
DROP FUNCTION wallet_ledger_append_only();
ALTER TABLE "WalletTransaction" DROP CONSTRAINT IF EXISTS "WalletTransaction_debit_link_check";
```

## Rolling back release 1

1. Redeploy the old code. Leave migration `0023` applied: old code ignores the new table and column.
2. Then, once no release-1 instance is running, run the statement below. It appends an old-style
   pending row for every unpaid `RechargeOrder`, so old code has its order to match. It only inserts,
   moves no money, and is safe to run twice.

<!-- sql:rollback-pending-orders -->
```sql
INSERT INTO "WalletTransaction"
  ("id", "customerId", "type", "amount", "balanceAfter", "status", "paymentMethod",
   "gatewayReference", "note", "createdAt")
SELECT gen_random_uuid(), o."customerId", 'Recharge', o."amount", c."walletBalance", 'Held',
       o."paymentMethod", o."orderReference",
       'Pending recharge order (currency: ' || o."currency" || ')', o."createdAt"
FROM "RechargeOrder" o
JOIN "Customer" c ON c."id" = o."customerId"
WHERE o."status" = 'Pending'
  AND o."settledManuallyAt" IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM "WalletTransaction" t
    WHERE t."gatewayReference" = o."orderReference"
       OR (t."customerId" = o."customerId" AND t."status" = 'Success'
           AND position('[order:' || o."orderReference" || ']' IN t."note") > 0)
  );
```

Between steps 1 and 2, old code still credits a signed Razorpay webhook or a verified checkout for an
order it has no row for. It does not check the amount or currency against the order in that window.

Old code does not double credit orders that release 1 paid: their ledger note carries
`[order:<id>]`, which old code treats as already credited.

One exception, test gateway only (`NODE_ENV=test`): an old pending row that release 1 paid with a
payment reference equal to the order reference stays `Held`, and old code could credit it again.
Razorpay payment ids never equal order ids.

## Undoing migration 0023

Not needed for a rollback. It loses `entryType` and the order records, so export `RechargeOrder`
first.

<!-- sql:undo-0023 -->
```sql
DROP TABLE "RechargeOrder";
ALTER TABLE "WalletTransaction"
  DROP CONSTRAINT "WalletTransaction_adjustment_check",
  DROP CONSTRAINT "WalletTransaction_hold_check",
  DROP COLUMN "entryType",
  DROP CONSTRAINT "WalletTransaction_customerId_fkey",
  DROP CONSTRAINT "WalletTransaction_actorUserId_fkey",
  DROP CONSTRAINT "WalletTransaction_category_fkey",
  DROP CONSTRAINT "WalletTransaction_campaignId_fkey",
  ADD CONSTRAINT "WalletTransaction_customerId_fkey" FOREIGN KEY ("customerId")
    REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "WalletTransaction_actorUserId_fkey" FOREIGN KEY ("actorUserId")
    REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "WalletTransaction_category_fkey" FOREIGN KEY ("category")
    REFERENCES "MessagePricing"("category") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "WalletTransaction_campaignId_fkey" FOREIGN KEY ("campaignId")
    REFERENCES "Campaign"("id") ON DELETE SET NULL ON UPDATE CASCADE;
DROP TYPE "LedgerEntryType";
DROP TYPE "RechargeOrderStatus";
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '0023_wallet_ledger_entry_types';
```

## Recharge through Razorpay (WL-1)

Only the signed Razorpay webhook credits a wallet. Browser verify and
`GET /wallet/recharge-orders/:orderId` report `credited`, `pending` or `needs_review`.
The workspace comes from `RechargeOrder`, never from payment notes.

| Event | Action |
|---|---|
| `order.paid`, `payment.captured` | credit once |
| `payment.failed` | recorded on the order |
| `refund.processed`, `payment.dispute.created` | follow-up item, no debit |
| other | acknowledged, ignored |

A payment that cannot be credited becomes a `PaymentFollowUp`, listed for the super admin
(`GET /billing/payment-followups`, `POST /billing/payment-followups/:id/resolve`). Resolving moves no
money. Before manually crediting a payment for an order, tick "Settled by hand" so that a later
webhook cannot credit it as well.

## Deploy checklist

The code that was live before this release credits twice when `order.paid` and browser verify run
together (29 of 30 parallel trials on a test database). **It must not receive a webhook.**

1. Razorpay (Test mode first, then Live): Account & Settings, Payments Capture, Automatic Capture.
   Check that UPI, cards and net banking are enabled.
2. If a webhook already points at this server, disable it, and run the double-credit check below.
3. Confirm nothing sends to the generic `x-webhook-signature` webhook.
4. Railway: set `RAZORPAY_WEBHOOK_SECRET` to a new random value (not the API key secret).
5. Pause recharges: remove `RAZORPAY_KEY_ID` from Railway and let it restart. Customers see
   "not configured" if they try to recharge. Wait 30 minutes for open checkouts to finish.
6. Deploy the frontend.
7. Deploy the backend. It applies migrations 0023 and 0024. Check that it started.
8. Razorpay: Account & Settings, Webhooks, Add New Webhook (or enable the old one).
   URL `https://<backend-domain>/api/v1/wallet/webhook`, the secret from step 4, an alert email,
   events `order.paid`, `payment.captured`, `payment.failed`, `refund.processed`,
   `payment.dispute.created`.
9. Restore `RAZORPAY_KEY_ID`.
10. Make one small payment. Check Developers, Webhooks for a 200, the wallet balance, and that
    Payment Follow-ups is empty.
11. Compare captured payments in Razorpay with the ledger for anything missed in the past.

If the webhook is disabled after 24 hours of failures, re-enable it once fixed. Razorpay support can
replay events up to 15 days old, one at a time.

## Double-credit check (read-only)

Lists workspaces whose balance is higher than their successful ledger rows add up to. A double credit
shows as a difference equal to the recharge. Opening balances set without a ledger row also appear,
so check each line.

<!-- sql:find-double-credits -->
```sql
SELECT c."id", c."companyName", c."walletBalance",
       c."walletBalance" - COALESCE(SUM(CASE
         WHEN t."type" IN ('Recharge', 'Credit') THEN t."amount"
         WHEN t."type" IN ('Deduction', 'Debit') THEN -t."amount"
       END), 0) AS difference
FROM "Customer" c
LEFT JOIN "WalletTransaction" t ON t."customerId" = c."id" AND t."status" = 'Success'
GROUP BY c."id"
HAVING c."walletBalance" - COALESCE(SUM(CASE
         WHEN t."type" IN ('Recharge', 'Credit') THEN t."amount"
         WHEN t."type" IN ('Deduction', 'Debit') THEN -t."amount"
       END), 0) > 0.0001
ORDER BY difference DESC;
```

## Holds (WL-3)

With `WALLET_HOLDS_ENABLED=true` a WhatsApp send holds the price instead of debiting it.

| Event | Ledger | Balance |
|---|---|---|
| Send | `Hold`, key `<k>:hold` | reserved + price |
| Meta `delivered` or `read` | `Debit`, key `<k>` | wallet − price, reserved − price |
| Send or delivery failed, `billable: false`, or expired | `Release`, key `<k>:release` | reserved − price |

- `<k>` is `wa_msg_<messageId>`, then `:r1`, `:r2` for later attempts. It is sent to Meta as
  `biz_opaque_callback_data`; statuses without it are matched by the provider message id.
- A hold with no final status is settled after `WALLET_HOLD_EXPIRY_DAYS` (default 30) by the
  60-second scheduler: debited if the message is marked delivered or read, otherwise released.
- A delivery that arrives after a release is debited if the available balance covers it. If not, it
  is listed as an `UncollectedDelivery` payment follow-up. A release for `billable: false` is final.
- Messages debited before holds were switched on keep their debit and are not charged again.
- Telegram sends are free and never held.

### Deploy

1. Deploy releases WL-1 and WL-2 first, and confirm they work.
2. Check that every workspace that sends also receives `delivered` statuses. One that does not
   would have all its holds released after expiry, so its messages would go free.
3. Check for leftover reservations, which would reduce available balance:
   `SELECT "id", "reservedBalance" FROM "Customer" WHERE "reservedBalance" <> 0;`
4. Deploy this release with `WALLET_HOLDS_ENABLED=false` (migration `0025_message_holds` runs on
   start). Then deploy the frontend.
5. Set `WALLET_HOLDS_ENABLED=true`.

### Rollback

Normal: set `WALLET_HOLDS_ENABLED=false`. New sends debit as before and open holds still settle.

Back to code older than WL-3:

1. Set `WALLET_HOLDS_ENABLED=false`.
2. If the 0026 triggers are applied, drop the debit link constraint (in the block above).
3. Stop the app, so nothing settles while the script runs.
4. Release every open hold with the script below. **Those messages are then free.**

<!-- sql:release-open-holds -->
```sql
BEGIN;
SELECT "id" FROM "Customer" WHERE "id" IN (SELECT "customerId" FROM "MessageHold" WHERE "status" = 'Held') FOR UPDATE;
INSERT INTO "WalletTransaction"
  ("id", "customerId", "messageId", "campaignId", "type", "entryType", "category", "amount", "balanceAfter", "status", "gatewayReference", "note")
SELECT gen_random_uuid(), h."customerId", h."messageId", t."campaignId", 'Release', 'Release', t."category",
  h."amount", c."walletBalance", 'Released', h."chargeKey" || ':release', 'Hold released: rollback'
FROM "MessageHold" h
JOIN "Customer" c ON c."id" = h."customerId"
LEFT JOIN "WalletTransaction" t ON t."gatewayReference" = h."chargeKey" || ':hold'
WHERE h."status" = 'Held';
UPDATE "Customer" c SET "reservedBalance" = GREATEST(0, c."reservedBalance" - x.total)
FROM (SELECT "customerId", SUM("amount") AS total FROM "MessageHold" WHERE "status" = 'Held' GROUP BY "customerId") x
WHERE c."id" = x."customerId";
UPDATE "MessageHold" SET "status" = 'Released', "releaseReason" = 'rollback', "updatedAt" = now()
WHERE "status" = 'Held';
COMMIT;
```

5. Old code cannot read the `UncollectedDelivery` reason. Save these rows, then delete them:

<!-- sql:remove-uncollected -->
```sql
SELECT * FROM "PaymentFollowUp" WHERE "reason" = 'UncollectedDelivery';
DELETE FROM "PaymentFollowUp" WHERE "reason" = 'UncollectedDelivery';
```

6. Deploy the old code. Leave migration `0025` applied.
