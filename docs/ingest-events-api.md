# Ingest events API

`POST /api/v1/ingest/events` takes one event from your own software.

```json
{ "externalEventId": "evt_1001", "eventType": "payment.due", "data": { } }
```

Send your API key in `x-api-key` (or `Authorization: Bearer`). Keys issued with signing also need the
timestamp and signature headers. A repeated `externalEventId` is answered `200` with `duplicate: true`
and changes nothing. A new event is answered `201`.

The key is refused when the workspace is suspended, its subscription has expired, the integration
license is inactive or the key lacks `events:write`.

Event types: `customer.upsert`, `customer.updated`, `lead.created`, `lead.updated`,
`appointment.booked`, `appointment.rescheduled`, `appointment.cancelled`, `payment.due`,
`payment.received`, `subscription.upsert`. Every event needs `data.phone`.

## Payments (`payment.due`, `payment.received`)

| Field | Notes |
|---|---|
| `externalId` | Your ID for the invoice. Used to find it and for write-back. |
| `invoiceNumber` or `invoiceId` | The invoice number. With neither, `externalId` (up to 64 characters) is used. |
| `amount` or `totalAmount` | Needed for a new invoice and for `payment.received`. |
| `dueDate` | `YYYY-MM-DD`. A time part is ignored; the date is stored as written. |
| `currency`, `paidAmount` | Optional. Currency defaults to `INR`. |

- **`dueDate` is required for a new invoice that still owes money.** It is never assumed to be today.
  A new invoice that is already fully paid may omit it.
- Always send `externalId` or an invoice number. With neither, every event creates a new invoice.
- An existing invoice is matched by number or `externalId`, inside your workspace only. If they point
  to two different invoices the event is rejected.
- `payment.due` on an existing invoice changes only the total and due date you send. Recorded payments
  are never reduced. A changed due date cancels the queued reminder and raises `payment.due` again for
  the new date, which may message the customer.
- `payment.received` adds `amount` to what was paid.

## Appointments

Send `externalAppointmentId` (or `appointmentId`), `scheduledDate` and `scheduledTime`. Sending
`appointment.booked` again for the same ID updates that booking, moves its reminders if the date or
time changed, and sends no second confirmation.

## Subscriptions (`subscription.upsert`)

```json
{ "name": "Asha", "phone": "+919876500001", "consentStatus": "Opted_In",
  "externalId": "SUB-1", "planName": "Gold", "expiryDate": "2027-04-20", "status": "ACTIVE" }
```

`name`, `phone`, `externalId` and `planName` are required. Validation and saving match `memberships[]`
in `/external/contacts`. The same `externalId` updates one plan. No lead or message is created by the
event; renewal reminders follow the saved plan and need opt-in.

## Google Ads lead forms

`POST /ingest/google-ads/:customerId`, checked against the workspace's `google_key`.

- A lead is `Consent_Pending` unless the form answers a WhatsApp consent question. The question is
  recognised when its column id or name mentions WhatsApp together with "opt" or "consent", or when
  the lead source's field mapping maps it to `whatsappOptIn`.
- A test lead (`is_test`) creates nothing; it only marks the lead source as tested.
- Success is `200` with `{}`, as
  [Google's documentation](https://developers.google.com/google-ads/webhook/docs/implementation)
  asks. Google does not retry a `4XX` and does retry a `5XX`.
- A lead without a usable phone number is saved with an empty phone and no contact or message.
