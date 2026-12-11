import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import worker from "../src/index.js";

globalThis.crypto = webcrypto;

const secret = "unit-test-only-secret";
const sha = "a".repeat(40);

function makeEnv() {
  const values = new Map();
  return {
    WEBHOOK_SECRET: secret,
    CI_DISPATCH_TOKEN: "test-token",
    DELIVERIES: {
      async get(key) { return values.get(key) ?? null; },
      async put(key, value) { values.set(key, value); },
    },
  };
}

async function signedRequest({
  branch = "ai/ali/test",
  repository = "vbv83557-arch/SAMASSVOD",
  event = "push",
  delivery = "12345678-1234-1234-1234-123456789abc",
  deleted = false,
  after = sha,
} = {}) {
  const body = JSON.stringify({
    ref: `refs/heads/${branch}`,
    repository: { full_name: repository },
    deleted,
    after,
  });
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(body),
  );
  const hex = Array.from(new Uint8Array(signature),
    (byte) => byte.toString(16).padStart(2, "0")).join("");
  return new Request("https://relay.example/", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": delivery,
      "x-hub-signature-256": `sha256=${hex}`,
    },
    body,
  });
}

test("health endpoint reports presence without exposing secret values", async () => {
  const response = await worker.fetch(
    new Request("https://relay.example/"),
    makeEnv(),
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.configured, {
    webhookSecret: true,
    dispatchToken: true,
    deliveryStore: true,
  });
  assert.equal(JSON.stringify(body).includes(secret), false);
});

test("rejects an invalid signature before dispatch", async () => {
  const env = makeEnv();
  const request = await signedRequest();
  const headers = new Headers(request.headers);
  headers.set("x-hub-signature-256", "sha256=" + "0".repeat(64));
  const forged = new Request(request.url, {
    method: "POST",
    headers,
    body: await request.text(),
  });
  const response = await worker.fetch(forged, env);
  assert.equal(response.status, 401);
});

test("ignores branches outside the allowlist", async () => {
  const response = await worker.fetch(
    await signedRequest({ branch: "feature/untrusted" }),
    makeEnv(),
  );
  assert.equal(response.status, 202);
  assert.equal((await response.json()).reason, "branch_not_allowlisted");
});

test("dispatches exact SHA once and records delivery id", async () => {
  const env = makeEnv();
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(null, { status: 204 });
  };
  try {
    const request = await signedRequest();
    const first = await worker.fetch(request, env);
    assert.equal(first.status, 202);
    assert.equal((await first.json()).status, "dispatched");
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /SAMASSVOD_CI\/actions\/workflows\/private-source-android-ci\.yml\/dispatches$/);
    const dispatch = JSON.parse(calls[0].init.body);
    assert.equal(dispatch.ref, "main");
    assert.equal(dispatch.inputs.source_ref, sha);

    const duplicate = await worker.fetch(
      await signedRequest(),
      env,
    );
    assert.equal(duplicate.status, 202);
    assert.equal((await duplicate.json()).status, "duplicate");
    assert.equal(calls.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("rejects another repository even with a valid signature", async () => {
  const response = await worker.fetch(
    await signedRequest({ repository: "someone/else" }),
    makeEnv(),
  );
  assert.equal(response.status, 403);
});

test("does not dispatch non-push events", async () => {
  const response = await worker.fetch(
    await signedRequest({ event: "issues" }),
    makeEnv(),
  );
  assert.equal(response.status, 202);
  assert.equal((await response.json()).error, "unsupported_event");
});

test("ignores deleted branches", async () => {
  const response = await worker.fetch(
    await signedRequest({ deleted: true }),
    makeEnv(),
  );
  assert.equal(response.status, 202);
  assert.equal((await response.json()).reason, "branch_deleted");
});
