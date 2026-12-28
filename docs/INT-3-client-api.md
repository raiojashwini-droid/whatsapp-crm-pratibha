# INT-3: the API your software provides

The CRM reads contacts, appointments, plans and payments from your software. You provide **one
HTTPS address that answers `GET`**. The CRM only reads: it never writes to your software through this
address, and reading never sends a message to a customer.

## Address

- `https://` only, on port 443, with a public host name. Addresses that resolve to a private,
  loopback or link-local IP are refused.
- At most 255 characters. It may already carry query parameters; they are kept.
- Redirects are not followed. Enter the final address.

## Authentication

One of these, chosen in the CRM, on every request:

| Type in the CRM | Header sent |
| :--- | :--- |
| Bearer | `Authorization: Bearer <token>` |
| X-API-Key | `X-API-Key: <token>` |

Answer `401` or `403` to a wrong token.

## Request

```
GET /your/path?limit=100&cursor=abc&updatedSince=2026-12-27T20:30:00.000Z
Accept: application/json
Accept-Encoding: identity
```

| Parameter | When | Meaning |
| :--- | :--- | :--- |
| `limit` | always | Contacts wanted in this page: `100`, or `1` for the connection test. Never return more than 500. |
| `cursor` | from the second page | Your `nextCursor` from the previous answer, unchanged. |
| `updatedSince` | updates only | ISO 8601, UTC. Return contacts where the contact **or any appointment, plan or payment of theirs** changed since then. Returning more is harmless. |

The first backfill and the dry run send no `updatedSince`: return everything.

## Response

`200` with `Content-Type: application/json`, uncompressed, at most 2 MB per page.

```json
{
  "contacts": [
    {
      "externalId": "PAT-1001",
      "name": "Rahul Sharma",
      "phone": "+919876543210",
      "email": "rahul@example.com",
      "consentStatus": "Opted_In",
      "dateOfBirth": "1995-05-12",
      "appointments": [
        {
          "externalId": "APT-501",
          "serviceName": "Dental Checkup",
          "appointmentDate": "2027-03-22",
          "appointmentTime": "10:30",
          "staffName": "Dr. Sharma",
          "status": "CONFIRMED"
        }
      ],
      "memberships": [
        { "externalId": "MEM-101", "planName": "Premium", "expiryDate": "2027-12-01", "status": "ACTIVE" }
      ],
      "payments": [
        {
          "externalId": "PAY-201",
          "invoiceNo": "INV-1001",
          "amount": 2500,
          "paidAmount": 1000,
          "currency": "INR",
          "dueDate": "2027-03-25",
          "status": "PARTIALLY_PAID"
        }
      ]
    }
  ],
  "nextCursor": "page-2"
}
```

`nextCursor` is text (up to 1000 characters) for the next page, or `null` / absent on the last one. It
must not repeat. At most 1000 pages are read in one run.

## Fields

**Unknown fields make that contact a bad row.** Omit a field you do not have; do not send `null`.

### Contact

| Field | Required | Type |
| :--- | :--- | :--- |
| `name` | yes | text, 1–191 |
| `phone` | yes | with country code, 7–15 digits, e.g. `+919876543210` |
| `externalId` | no (send it) | text, 1–128. Keeps the same person when a number changes. |
| `consentStatus` | no | `Opted_In` or `Opted_Out`. Without `Opted_In` no WhatsApp reminder or birthday wish is sent. |
| `dateOfBirth` | no | `YYYY-MM-DD` |
| `email` | no | email address |
| `organization` | no | text, 1–191 |
| `label` | no | text, 1–64 |
| `source` | no | text, 1–64 |
| `description` | no | text, up to 2000 |
| `preferredLanguage` | no | 2–16, e.g. `en` |
| `timezone` | no | e.g. `Asia/Kolkata`; used for this contact's appointment times |
| `address` | no | text, up to 512 |
| `appointments` | no | up to 100 |
| `memberships` | no | up to 50 |
| `payments` | no | up to 100 |

### `appointments[]`

| Field | Required | Type |
| :--- | :--- | :--- |
| `externalId` | yes | text, 1–128; identifies the appointment |
| `serviceName` | yes | text, 1–128 |
| `appointmentDate` | yes | `YYYY-MM-DD` |
| `appointmentTime` | yes | `HH:MM`, 24 hour, local time |
| `status` | no (send it) | `SCHEDULED`, `CONFIRMED` (default), `COMPLETED`, `MISSED`, `NO_SHOW`, `RESCHEDULED`, `CANCELLED` |
| `bookingId` | no | text, 1–128 |
| `staffName`, `location` | no | text, 1–191 |

Send a cancelled appointment with `CANCELLED`. Leaving it out changes nothing.

### `memberships[]`

| Field | Required | Type |
| :--- | :--- | :--- |
| `externalId` | yes | text, 1–128 |
| `planName` | yes | text, 1–191 |
| `startDate`, `expiryDate` | no | `YYYY-MM-DD` |
| `status` | no | `ACTIVE` (default), `EXPIRED`, `CANCELLED`, `PENDING` |

### `payments[]`

| Field | Required | Type |
| :--- | :--- | :--- |
| `externalId` | yes | text, 1–128 |
| `amount` | yes | number, the invoice total |
| `dueDate` | yes | `YYYY-MM-DD` |
| `paidAmount` | no | number, total paid so far. Send it for part payments, or no balance reminder can be sent. |
| `status` | no | `PENDING` (default), `PAID`, `PARTIALLY_PAID`, `OVERDUE` |
| `invoiceNo` | no | text, 1–64; defaults to `externalId`; required if `externalId` is longer than 64 |
| `currency` | no | 3–16, default `INR` |
| `paymentLink` | no | `http(s)` URL, up to 512 |

## Errors and retries

| Your answer | What the CRM does |
| :--- | :--- |
| `401`, `403` | Stops: "Wrong token" |
| `404`, redirect | Stops: "Bad URL" |
| `408`, `429`, `5xx`, no reply in 15 s | Tries the page 3 times (after 1 s and 4 s), then stops |
| Not JSON, no `contacts` list, over 500 contacts or 2 MB | Stops: "Wrong format" |
| One contact breaks a rule above | Skips that contact, shows the row and reason, carries on |

## What the CRM does with the data

- **Connection test** reads one contact and saves nothing.
- **Dry run** reads everything, counts new and existing records and bad rows, and saves no record.
- **Backfill** saves everything. It sends no confirmation, and nothing that was due or past due
  before the backfill started. Later reminders and birthdays follow the CRM's rules.
- **Nightly update** (between 02:00 and 06:00 workspace time, after a first backfill) and **Sync**
  ask for changes. New appointments get upcoming reminders but no confirmation; a moved appointment
  has its reminders moved; a cancelled one has them removed. No notice is sent for any of these.
  The nightly update is off when "nightly reconciliation" is switched off in the connection's
  settings, and after the address changes until a new backfill.
- **Field mapping** set in the CRM is not applied here: use the field names above.
- **Matching:** contacts by `externalId`, then phone; appointments and plans by `externalId`;
  payments by `externalId` or `invoiceNo`.
- **Nothing is deleted** because it is missing from an answer, and a payment already recorded in the
  CRM is never reduced or removed. An `Opted_Out` contact is never opted back in.
