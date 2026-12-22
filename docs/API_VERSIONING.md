# API versioning, deprecation and webhook signatures

## 1. Versioning policy

All public HTTP routes live under `/api/v1`. The `v1` prefix is a stability contract:

**Allowed in v1 at any time (additive, non-breaking):**

- new endpoints, new optional request fields, new query parameters with defaults
- new fields in response bodies (clients must ignore unknown fields)
- new enum values in fields documented as open-ended (event kinds, statuses marked "may grow")
- new response headers, new webhook event types, new optional webhook payload fields
- looser validation (accepting input that used to be rejected)

**Breaking, and therefore never done in place in v1:**

- removing or renaming an endpoint, field, query parameter or enum value
- changing a field's type or meaning, or making an optional request field required
- tighter validation of input that used to be accepted
- changing the error `code` for an existing failure (messages may change; codes do not)
- changing auth, permission or scope requirements in a way that rejects existing callers

A breaking change ships as a new major version (`/api/v2/...`) served side by side with `v1`.
The old route is then deprecated (section 2) and kept for the full deprecation window.

Error responses always use the envelope `{ "error": { "code", "message", "details"? } }`.
Clients should branch on `code`, never on `message`.

## 2. Deprecation

- **Minimum window: 6 months** between a route's deprecation date and its removal (`Sunset`).
- Deprecated routes keep working unchanged until the sunset date.
- Every deprecation is listed in the changelog (section 4) with the replacement route.

A deprecated route sends these headers on every response:

| Header | Format | Example |
| --- | --- | --- |
| `Deprecation` | RFC 9745: `@` + Unix seconds of the deprecation date | `Deprecation: @1790812800` |
| `Sunset` | RFC 8594: HTTP-date after which it may be removed | `Sunset: Thu, 01 Apr 2027 00:00:00 GMT` |
| `Link` | migration notes, `rel="deprecation"` | `Link: <https://docs.example.com/migrate>; rel="deprecation"` |

The OpenAPI document (`/api/v1/openapi.json`) marks the operation `deprecated: true`.

Clients should log or alert when they see a `Deprecation` header.

### For backend developers

Mark a route with its route config, and `src/plugins/deprecation.ts` does the rest:

```ts
app.get('/old-thing', {
  preHandler: read,
  config: { deprecated: { since: '2026-11-01', sunset: '2027-05-01', link: 'https://…/migrate-old-thing' } },
}, handler)
```

Dates are ISO strings and are checked at boot, so a typo fails startup.

## 3. Idempotency

Every mutating request (`POST`/`PUT`/`PATCH`/`DELETE`) accepts an `Idempotency-Key` header (any unique
string, a UUID works). A retry with the same key and the same payload gets the original response back for
24 hours. The same key with a different payload gets `409 idempotency_key_reuse`.

Endpoints that provision infrastructure, deploy, or spend money (deploys, rollbacks, node commands,
cluster apply/helm/ops, pipeline runs, app installs, cloud-account creation and others) are marked
`requireIdempotency`. When the server runs with `IDEMPOTENCY_ENFORCE=true`, calling them without the
header returns:

```http
HTTP/1.1 428 Precondition Required
{ "error": { "code": "idempotency_key_required", "message": "…" } }
```

New integrations should always send the header on these endpoints. Enforcement is currently opt-in per
deployment and will become the default after notice through the changelog.

## 4. Changelog

Changes to the API are recorded here, newest first. Additive changes are listed when they are notable.
Deprecations and removals are always listed.

| Date | Change |
| --- | --- |
| 2026-10-23 | Added: outbound webhook signing headers (`X-Ibrahim-Signature`, `X-Ibrahim-Delivery`, `X-Ibrahim-Event`). |
| 2026-10-23 | Added: `requireIdempotency` on infra and money endpoints, enforced when `IDEMPOTENCY_ENFORCE=true`. |
| 2026-10-23 | Added: deprecation headers (`Deprecation`, `Sunset`, `Link`). No routes are deprecated yet. |

## 5. Outbound webhook signatures

Ibrahim makes HTTP requests to URLs you configure in three places:

| Sender | Event (`X-Ibrahim-Event`) | Signing key |
| --- | --- | --- |
| Alert channel using a **Bearer / HTTP** connector | `alert.fire`, `alert.escalate`, `alert.resolve`, `alert.warn` | the connector's `signingSecret` secret |
| Workflow `webhook` action | `workflow.action` | `signingSecret` of the bearer connector named in `signingSourceId` |
| State-machine `webhook` action | `state_machine.action` | `signingSecret` of the bearer connector named in `signingSourceId` |

Every delivery carries:

- `X-Ibrahim-Delivery`: a unique id for the delivery. **Retries of the same delivery reuse it**, so you can
  use it to drop duplicates. Alert notifications retry up to 3 times with exponential backoff.
  State-machine actions retry up to 5 times. Workflow actions retry according to the task's `retries`
  setting, and each retry gets a new id.
- `X-Ibrahim-Event`: the event type above.
- `X-Ibrahim-Signature`: `t=<unix seconds>,v1=<hex>`, sent only when a signing secret is configured.

Signing is opt-in. Add a `signingSecret` secret to the bearer connector, for example a random 32-byte hex
string. Without one, deliveries are unsigned (only the delivery and event headers are sent), which matches
how they worked before. A workflow or state-machine action that names a `signingSourceId` whose connector
has no `signingSecret` fails instead of sending unsigned.

Slack, Teams, PagerDuty, Telegram, email and WhatsApp channels use those vendors' own formats and are not
signed.

### Verifying

`v1` is `HMAC-SHA256(signingSecret, "<t>.<raw request body>")` in lowercase hex. To verify:

1. Use the **raw** body bytes exactly as received. Parsing the JSON and serialising it again changes the
   bytes and breaks the signature.
2. Recompute the HMAC with the `t` from the header, and compare it to each `v1` value in constant time.
   There can be more than one `v1` during a secret rotation.
3. Reject the request if `t` is more than 5 minutes from your clock. This stops replays.

```js
// Node 18+, Express
import crypto from 'node:crypto'
import express from 'express'

const SECRET = process.env.IBRAHIM_WEBHOOK_SECRET

function verify(secret, header, rawBody, toleranceSec = 300) {
  if (!header) return false
  let t = null
  const sigs = []
  for (const part of header.split(',')) {
    const [k, v] = part.split('=', 2).map((s) => s.trim())
    if (k === 't' && /^\d+$/.test(v)) t = Number(v)
    if (k === 'v1' && /^[0-9a-f]{64}$/i.test(v)) sigs.push(v.toLowerCase())
  }
  if (t === null || sigs.length === 0) return false
  if (Math.abs(Math.floor(Date.now() / 1000) - t) > toleranceSec) return false
  const expected = crypto.createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest()
  return sigs.some((s) => crypto.timingSafeEqual(expected, Buffer.from(s, 'hex')))
}

const app = express()
app.post('/ibrahim-webhook', express.raw({ type: '*/*' }), (req, res) => {
  if (!verify(SECRET, req.get('X-Ibrahim-Signature'), req.body)) return res.status(401).end()
  const deliveryId = req.get('X-Ibrahim-Delivery') // dedupe on this
  const event = req.get('X-Ibrahim-Event')
  const payload = JSON.parse(req.body.toString('utf8'))
  // …handle
  res.status(204).end()
})
```

The service ships the same check as `verifyWebhookSignature(secret, header, rawBody, toleranceSec)` in
`src/lib/webhook-signing.ts`.

Answer with a 2xx quickly and do the work asynchronously. Alert deliveries treat any status of 400 or
higher, or a network error, as a failure and retry.
