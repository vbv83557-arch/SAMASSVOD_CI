const encoder = new TextEncoder();
const SOURCE_REPOSITORY = "vbv83557-arch/SAMASSVOD";
const CONTROLLER_REPOSITORY = "vbv83557-arch/SAMASSVOD_CI";
const CONTROLLER_WORKFLOW = "private-source-android-ci.yml";
const ALLOWED_BRANCH_PREFIXES = [
  "ai/ali/",
  "ai/khaled/",
  "ai/saud/",
  "ai/salem/",
];

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function isAllowedBranch(branch) {
  return branch === "main" ||
    ALLOWED_BRANCH_PREFIXES.some((prefix) =>
      branch.startsWith(prefix) && branch.length > prefix.length
    );
}

function constantTimeEqual(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let i = 0; i < left.length; i += 1) {
    difference |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return difference === 0;
}

function toHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function verifySignature(rawBody, suppliedHeader, secret) {
  if (!suppliedHeader || !/^sha256=[a-f0-9]{64}$/i.test(suppliedHeader)) {
    return false;
  }
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign("HMAC", key, rawBody);
  const expected = "sha256=" + toHex(new Uint8Array(digest));
  return constantTimeEqual(expected, suppliedHeader.toLowerCase());
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return json({
        service: "samassvod-ci-relay",
        status: "ready",
        configured: {
          webhookSecret: Boolean(env.WEBHOOK_SECRET),
          dispatchToken: Boolean(env.CI_DISPATCH_TOKEN),
          deliveryStore: Boolean(env.DELIVERIES),
        },
      });
    }

    if (request.method !== "POST") {
      return json({ error: "method_not_allowed" }, 405);
    }

    if (!env.WEBHOOK_SECRET || !env.CI_DISPATCH_TOKEN || !env.DELIVERIES) {
      return json({ error: "worker_configuration_incomplete" }, 503);
    }

    const declaredLength = Number(request.headers.get("content-length") || "0");
    if (declaredLength > 1_000_000) {
      return json({ error: "payload_too_large" }, 413);
    }

    const rawBody = await request.arrayBuffer();
    if (rawBody.byteLength > 1_000_000) {
      return json({ error: "payload_too_large" }, 413);
    }

    const valid = await verifySignature(
      rawBody,
      request.headers.get("x-hub-signature-256"),
      env.WEBHOOK_SECRET,
    );
    if (!valid) {
      return json({ error: "invalid_signature" }, 401);
    }

    if (request.headers.get("x-github-event") !== "push") {
      return json({ error: "unsupported_event" }, 202);
    }

    const deliveryId = request.headers.get("x-github-delivery") || "";
    if (!/^[A-Za-z0-9-]{8,128}$/.test(deliveryId)) {
      return json({ error: "invalid_delivery_id" }, 400);
    }

    let payload;
    try {
      payload = JSON.parse(new TextDecoder().decode(rawBody));
    } catch {
      return json({ error: "invalid_json" }, 400);
    }

    if (payload?.repository?.full_name !== SOURCE_REPOSITORY) {
      return json({ error: "repository_not_allowed" }, 403);
    }

    if (payload.deleted === true) {
      return json({ status: "ignored", reason: "branch_deleted" }, 202);
    }

    const ref = typeof payload.ref === "string" ? payload.ref : "";
    if (!ref.startsWith("refs/heads/")) {
      return json({ error: "invalid_ref" }, 400);
    }

    const branch = ref.slice("refs/heads/".length);
    if (!isAllowedBranch(branch)) {
      return json({ status: "ignored", reason: "branch_not_allowlisted" }, 202);
    }

    const sourceSha = typeof payload.after === "string" ? payload.after : "";
    if (!/^[a-f0-9]{40}$/i.test(sourceSha)) {
      return json({ error: "invalid_source_sha" }, 400);
    }

    const deliveryKey = "github-delivery:" + deliveryId;
    const priorDelivery = await env.DELIVERIES.get(deliveryKey);
    if (priorDelivery) {
      return json({ status: "duplicate", deliveryId }, 202);
    }

    const dispatchUrl =
      `https://api.github.com/repos/${CONTROLLER_REPOSITORY}/actions/workflows/${CONTROLLER_WORKFLOW}/dispatches`;

    let dispatchResponse;
    try {
      dispatchResponse = await fetch(dispatchUrl, {
        method: "POST",
        headers: {
          "accept": "application/vnd.github+json",
          "authorization": `Bearer ${env.CI_DISPATCH_TOKEN}`,
          "content-type": "application/json",
          "user-agent": "SAMASSVOD-CI-Relay",
          "x-github-api-version": "2022-11-28",
        },
        body: JSON.stringify({
          ref: "main",
          inputs: { source_ref: sourceSha, source_branch: branch },
        }),
      });
    } catch {
      return json({ error: "controller_unreachable" }, 502);
    }

    if (dispatchResponse.status !== 204) {
      return json({
        error: "controller_dispatch_failed",
        upstreamStatus: dispatchResponse.status,
      }, 502);
    }

    await env.DELIVERIES.put(deliveryKey, sourceSha, {
      expirationTtl: 86400,
    });

    return json({
      status: "dispatched",
      branch,
      sourceSha,
      deliveryId,
    }, 202);
  },
};
