# Ekush Partner API — developer guide (v1)

For the developers of a sales agent's own system. With this API your system can do, for your own investors, what you do today on the Ekush agent portal: open an account, place buy and sell orders, start a SIP, show a portfolio, and download statements and tax certificates.

Everything you submit goes to the Ekush office for approval, exactly as it does from the agent portal. Nothing is approved or executed by the API itself.

## 1. Basics

| | |
|---|---|
| Base URL | `https://api.ekushwml.com/v1` |
| Authentication | `Authorization: Bearer <your API key>` on every request |
| Format | JSON in, JSON out. Statements, forms and certificates come back as PDF. |
| Rate limit | 120 requests a minute per key. Over that you get `429`; wait and retry. |

**Your API key** is given to you by Ekush once. It identifies your agent account, and it only works for your own investors. Keep it on your server. Never put it in a mobile app, a web page, or source control. If it may have leaked, tell Ekush and it will be replaced.

**Call the API from your server only.** Your investors use your app; your app talks to your server; your server talks to this API.

### Responses

Success:

```json
{ "ok": true, "...": "..." }
```

Failure:

```json
{ "ok": false, "error": { "code": "validation_failed", "message": "…", "fields": [ { "field": "nidNumber", "message": "…" } ] } }
```

Use `error.code` in your program and show `error.message` to a person. Common codes:

| HTTP | `error.code` | Meaning |
|---|---|---|
| 400 | `validation_failed`, `invalid_request`, `file_required` | Something in the request is missing or wrong. `field` / `fields` say what. |
| 400 | `idempotency_key_required` | A creating request had no `Idempotency-Key` header. |
| 401 | `unauthorized` | Key missing or not valid. |
| 403 | `agent_inactive` | Your agent account is not active. Contact Ekush. |
| 404 | `investor_not_found`, `order_not_found`, … | It does not exist, or it is not one of yours. |
| 409 | `email_already_registered`, `nid_already_registered` | This person already has an account or a pending application. |
| 409 | `nav_changed` | The price moved since you showed it. Show the new `nav` and ask again. |
| 409 | `request_in_progress` | The same request is still being processed. Retry in a few seconds. |
| 413 / 415 | `file_rejected` | A file is too large or not an accepted type. |
| 422 | `idempotency_key_reused` | That `Idempotency-Key` was already used for a different request. |
| 429 | `rate_limited` | Too many requests. |
| 503 | `api_disabled` | The API is switched off. |

### Idempotency (required on every request that creates something)

Send a header `Idempotency-Key: <unique value>` with `POST /applications`, `POST /orders/buy`, `POST /orders/sell`, `POST /sips` and `POST /investors/{code}/bank-accounts`.

- Use a **new** value for each new request (a UUID is ideal).
- If you do not get an answer (timeout, dropped connection), send the **same request with the same key** again. You will get the original result and nothing will be created twice. The response then carries the header `Idempotent-Replay: true`.
- If a request **failed** with an error, fix the problem and you may retry with the same key. Upload any files again first (see below): a file can be used once.

### Files

Files are never sent inside an API request. For each file:

1. `POST /uploads` with the file names. You get an `uploadUrl` and a `key` for each.
2. `PUT` the file's raw bytes to its `uploadUrl`, with a `Content-Type` header (`image/jpeg`, `image/png`, `image/webp` or `application/pdf`). No `Authorization` header on this request.
3. Put `{ "key": "<key>", "name": "<file name>" }` in the request that uses the file.

```bash
curl -X POST https://api.ekushwml.com/v1/uploads \
  -H "Authorization: Bearer $EKUSH_KEY" -H "Content-Type: application/json" \
  -d '{"files":[{"name":"nid-front.jpg"},{"name":"nid-back.jpg"}]}'
# → { "ok": true, "uploads": [ { "name": "nid-front.jpg", "key": "kyc-inbox/…/nid-front.jpg", "uploadUrl": "https://…", "method": "PUT" }, … ] }

curl -X PUT "<uploadUrl>" -H "Content-Type: image/jpeg" --data-binary @nid-front.jpg
```

Limits: images up to 5 MB (JPEG, PNG, WEBP), PDFs up to 10 MB. Upload links expire after about two hours. Each uploaded file can be used in one request; once that request has accepted it, the `key` is spent.

## 2. Opening an account

### `POST /applications`

Individuals only. Requires `Idempotency-Key`.

```json
{
  "partnerReference": "your-own-id-123",
  "name": "Rahim Uddin",
  "email": "rahim@example.com",
  "phone": "+8801712345678",
  "nidNumber": "1234567890",
  "dateOfBirth": "1990-05-17",
  "tinNumber": "123456789012",
  "fatherName": "…",
  "motherName": "…",
  "presentAddress": "…",
  "permanentAddress": "…",
  "dividendOption": "CASH",
  "boAccountNo": "1201234567890123",
  "bank": { "bankName": "…", "branchName": "…", "accountNumber": "…", "routingNumber": "…" },
  "nominee": { "name": "…", "relationship": "Spouse", "nidNumber": "…" },
  "documents": {
    "nidFront":  { "key": "kyc-inbox/…", "name": "nid-front.jpg" },
    "nidBack":   { "key": "kyc-inbox/…", "name": "nid-back.jpg" },
    "photo":     { "key": "kyc-inbox/…", "name": "photo.jpg" },
    "signature": { "key": "kyc-inbox/…", "name": "signature.jpg" }
  }
}
```

| Field | Required | Notes |
|---|---|---|
| `name`, `email`, `phone` | Yes | The investor's own email. One account per email. |
| `nidNumber`, `dateOfBirth` | Yes | Date as `YYYY-MM-DD`. One account per NID. |
| `documents.nidFront`, `nidBack`, `photo`, `signature` | Yes | Photo and signature must be images. NID may be an image or PDF. |
| `partnerReference` | No | Your own id for this application. Returned to you in every answer. |
| `tinNumber`, `fatherName`, `motherName`, `presentAddress`, `permanentAddress` | No | |
| `dividendOption` | No | `CASH` (default) or `CIP` (dividends reinvested). |
| `boAccountNo` | No | 16 digits. Only if the investor holds units in a BO account. |
| `bank` | No, but needed before a sell can be paid out or a SIP started | |
| `nominee` | No | |
| `documents.tinCert`, `chequeLeafPhoto`, `boAcknowledgement`, `nomineePhoto`, `nomineeNidFront`, `nomineeNidBack` | No | |

Answer (`201`):

```json
{ "ok": true, "reference": "F00000-K7PQ2", "status": "PENDING", "partnerReference": "your-own-id-123", "message": "…" }
```

Keep `reference`. The Ekush office reviews the documents and assigns the investor code.

### `GET /applications/{reference}`

```json
{ "ok": true, "application": { "reference": "F00000-K7PQ2", "status": "ACTIVE", "investorCode": "A00812", "name": "Rahim Uddin", "partnerReference": "your-own-id-123", "submittedAt": "…" } }
```

`status` is `PENDING` until approved, then `ACTIVE` with the `investorCode`. Use the investor code in every later call. Check a few times a day; approval is done by people during office hours.

`GET /applications` lists all your applications.

## 3. Reading data

| Endpoint | Returns |
|---|---|
| `GET /funds` | Each fund's `code`, `name`, latest `nav`, `navDate`, `minSipAmount`, and `boFund`. |
| `GET /investors` | Your active investors: `investorCode`, `name`. |
| `GET /investors/{code}/portfolio` | Totals, and per fund: `units`, `sellableUnits`, `unitsInOpenSellOrders`, `averageCost`, `costValue`, `nav`, `marketValue`, `unrealizedGain`, `realizedGain`, `dividendsReceived`, `requiresBoWithdrawal`. |
| `GET /investors/{code}/transactions?fundCode=&from=&to=` | Executed buys and sells. Dates as `YYYY-MM-DD`. |
| `GET /investors/{code}/dividends?fundCode=&from=&to=` | Dividends paid. |
| `GET /investors/{code}/orders` | Orders and their status, including ones the investor placed directly with Ekush. |
| `GET /investors/{code}/sips` | SIP plans and their status. |
| `GET /investors/{code}/bank-accounts` | Bank accounts and whether each is approved. |
| `GET /investors/{code}/statements/{type}` | PDF. `type` is `portfolio`, `transactions` or `dividends`. Same query options as above. |
| `GET /investors/{code}/tax-certificates` | The tax certificates for the latest income year. |
| `GET /tax-certificates/{taxCertificateId}` | PDF of the official tax certificate. |

The figures are the same ones the investor sees in the Ekush investor portal. Holdings are updated by Ekush once a day, so an approved order shows in `portfolio` after it settles, not at once. Until then it is in `orders`.

## 4. Buying

### `POST /orders/buy`

Requires `Idempotency-Key`.

```json
{
  "investorCode": "A00812",
  "fundCode": "EFUF",
  "amount": 50000,
  "partnerReference": "your-order-77",
  "documents": {
    "paymentSlip": { "key": "kyc-inbox/…", "name": "deposit.pdf" },
    "instruction": { "key": "kyc-inbox/…", "name": "instruction.pdf" }
  }
}
```

- `paymentSlip`: proof that the money was paid into the fund's bank account. The office checks it before approving.
- `instruction`: the investor's instruction to buy (for example a PDF of their confirmation in your app, with their name, the fund, the amount, date and time).
- The price is the latest NAV at the time we receive the order; `estimatedUnits` in the answer is an estimate.

Answer (`201`): `orderId`, `status: "PENDING"`, `nav`, `estimatedUnits`.

## 5. Selling

### `POST /orders/sell`

Requires `Idempotency-Key`.

```json
{
  "investorCode": "A00812",
  "fundCode": "EFUF",
  "units": 1000,
  "agreedNav": 12.5520,
  "documents": { "instruction": { "key": "kyc-inbox/…", "name": "sell-instruction.pdf" } }
}
```

- Whole units only, and not more than `sellableUnits` from the portfolio.
- `instruction`: the investor's instruction to sell.
- `agreedNav`: **required when `requiresBoWithdrawal` is true** for that fund in the portfolio (the units are held in a BO account). Send the NAV you showed the investor and they accepted. If the NAV has changed you get `409 nav_changed` with the new `nav`; show it and ask again.

Answer (`201`): `orderId`, `status: "PENDING"`, `nav`, `estimatedAmount`, `requiresBoWithdrawal`.

**If `requiresBoWithdrawal` is true**, two more steps:

1. `GET /orders/{orderId}/bo-form` — a PDF (BO Units Withdrawal form) already filled in. The investor prints and signs it.
2. `POST /orders/{orderId}/signed-form` with `{ "documents": { "signedForm": { "key": "…", "name": "…" } } }` — a scan or photo of the signed form. Ekush sends it to the broker and CDBL.

### `GET /orders/{orderId}`

`status` moves `PENDING` → `APPROVED` → `SETTLED`. If the office refuses the order, `status` is `REJECTED` and `rejectionReason` says why. An order cannot be cancelled through the API; contact Ekush.

## 6. SIP (monthly investment)

A SIP can be started for any active investor of yours. The investor does not need to have bought anything first; the one requirement is an approved bank account for the monthly debit.

1. The investor needs an **approved** bank account. List them with `GET /investors/{code}/bank-accounts` (`status: "ACTIVE"`). To add one:

   `POST /investors/{code}/bank-accounts` (requires `Idempotency-Key`)

   ```json
   { "bankName": "…", "branchName": "…", "accountNumber": "…", "routingNumber": "…",
     "documents": { "nidImage": { "key": "…", "name": "nid.jpg" }, "chequeLeaf": { "key": "…", "name": "cheque.jpg" } } }
   ```

   `nidImage` is required. The account is `PENDING_APPROVAL` until the office approves it.

2. `POST /sips` (requires `Idempotency-Key`)

   ```json
   { "investorCode": "A00812", "fundCode": "EGF", "amount": 5000, "tenureYears": 5, "debitDay": 15,
     "bankAccountId": "…", "termsAccepted": true }
   ```

   - `amount`: at least the fund's `minSipAmount`.
   - `tenureYears`: 1 to 30. `debitDay`: 1 to 31 (in a shorter month the debit is on the last day).
   - `termsAccepted`: must be `true`, sent only after the investor has accepted the SIP terms in your app.
   - A second open SIP in the same fund is refused unless you also send `"allowDuplicate": true`.

   Answer (`201`): `sipPlanId`, `status: "PENDING_APPROVAL"`, `startDate`, `endDate`.

3. `GET /sips/{sipPlanId}/ddi-form` — the auto-debit form as a PDF. The investor signs it.
4. `POST /sips/{sipPlanId}/signed-ddi` with `{ "documents": { "signedDdi": { "key": "…", "name": "…" } } }`.

`GET /sips/{sipPlanId}` shows the status. A SIP cannot be paused, changed or cancelled through the API; the investor writes to Ekush at least 5 working days before the next debit.

## 7. A typical first integration

1. `GET /funds` — confirm your key works.
2. Submit one application for a test person agreed with Ekush, then poll `GET /applications/{reference}`.
3. Once it is `ACTIVE`, place one small buy, then read `GET /orders/{orderId}`.
4. Read `GET /investors/{code}/portfolio` after Ekush confirms the order has settled.

Agree the test person and amounts with Ekush before you start: this is the live system, and every request reaches the office.
