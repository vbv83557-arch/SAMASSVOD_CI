# SAMASSVOD CI Webhook Relay — Cloudflare Worker

This Worker receives authenticated GitHub **push** webhooks from the private
`vbv83557-arch/SAMASSVOD` repository and dispatches the existing
`Private Source Android CI` workflow in `vbv83557-arch/SAMASSVOD_CI`
using the exact pushed commit SHA as `inputs.source_ref`.

It does not run GitHub Actions in the private repository and does not replace
the scheduled polling fallback or the private signed-release workflow.

## Required Cloudflare configuration

### Secrets

Configure these as **Worker Secrets**, never as plaintext variables or source:

- `WEBHOOK_SECRET`: a high-entropy random secret shared with the GitHub webhook.
- `CI_DISPATCH_TOKEN`: the fine-grained GitHub token restricted to
  `SAMASSVOD_CI` with Actions read/write permission.

Rotate any webhook secret that has been exposed in chat, tickets, logs, or
screenshots before enabling production delivery.

### KV binding

Create a Cloudflare Workers KV namespace, then bind it to this Worker with:

- Variable name: `DELIVERIES`
- KV namespace: the namespace you created

The Worker stores only a delivery identifier and source SHA for 24 hours to
suppress ordinary GitHub webhook retries. No webhook body or secret is stored.
The KV check/write is best-effort deduplication; it is not a transactional lock
against two simultaneous deliveries.

## Deploy

1. Open the `samassvod-ci-relay` Worker in Cloudflare.
2. Open **Edit code** and replace the starter code with
   `src/index.js` from this directory.
3. Save and deploy.
4. Confirm the GET health response at the Worker root reports all three
   configuration flags as `true`. It reports presence only, never values.

## GitHub webhook

Only after deployment and health verification, add a webhook in the private
SAMASSVOD repository:

- Payload URL: the deployed Worker URL.
- Content type: `application/json`.
- Secret: exactly the same value as the Cloudflare `WEBHOOK_SECRET`.
- Events: **Just the push event**.

GitHub signs the raw request body using HMAC-SHA256. The Worker validates
`X-Hub-Signature-256` before parsing or acting on the payload.

## Accepted events

The Worker accepts only:

- Repository `vbv83557-arch/SAMASSVOD`.
- Event `push`.
- Non-deleted branch pushes to `main`, `ai/ali/**`, `ai/khaled/**`,
  `ai/saud/**`, or `ai/salem/**`.
- A 40-character hexadecimal `after` commit SHA.

All other branches are ignored. Invalid signatures are rejected. The Worker
dispatches the controller workflow on its default branch `main`, passing the
pushed SHA as `source_ref`. The controller workflow must remain enabled and
continue to accept that input.

## Security and operations

- Never log tokens, webhook secrets, or raw webhook bodies.
- The health endpoint reveals only whether required configuration is present.
- GitHub API failures return a generic error code and upstream HTTP status;
  credentials and response bodies are not returned.
- A successful workflow-dispatch API response is HTTP 204.
- GitHub webhook delivery and CI start times are event-driven, not guaranteed
  to occur within a fixed number of seconds.
- Keep the scheduled polling workflow as a fallback until the relay has been
  observed operating reliably.
- Do not put a production webhook secret in a public issue, PR, commit, or
  screenshot.
