// Stripe mode rules (app/lib/stripeMode.ts): when card checkout may run, and
// what the webhook does with Live vs Sandbox events on each deployment.
// Pure - no network, no database. The keys below are placeholders.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkoutBlockReason, stripeKeyMode, webhookModeDecision } from "../app/lib/stripeMode.ts";

const LIVE = "sk_live_placeholder";
const TEST = "sk_test_placeholder";

test("key mode comes from the key prefix; anything else is not a usable key", () => {
  assert.equal(stripeKeyMode(LIVE), "live");
  assert.equal(stripeKeyMode("rk_live_placeholder"), "live");
  assert.equal(stripeKeyMode(TEST), "test");
  assert.equal(stripeKeyMode("rk_test_placeholder"), "test");
  assert.equal(stripeKeyMode("  sk_live_placeholder  "), "live", "surrounding spaces ignored");
  for (const bad of [undefined, null, "", "pk_live_placeholder", "pk_test_placeholder", "whsec_placeholder", "sk_placeholder", "SK_LIVE_placeholder", "live"]) {
    assert.equal(stripeKeyMode(bad), null, String(bad));
  }
});

test("checkout: refused unless the flag is exactly \"true\"", () => {
  for (const flag of [undefined, "", "false", "TRUE", "True", "1", "yes", " true", "true "]) {
    assert.equal(checkoutBlockReason({ stripeEnabledFlag: flag, secretKey: LIVE, vercelEnv: "production" }), "card_checkout_disabled", String(flag));
  }
});

test("checkout: on Production only a Live key may sell; elsewhere a Sandbox key may", () => {
  const on = { stripeEnabledFlag: "true" };
  assert.equal(checkoutBlockReason({ ...on, secretKey: LIVE, vercelEnv: "production" }), null);
  assert.equal(checkoutBlockReason({ ...on, secretKey: "rk_live_placeholder", vercelEnv: "production" }), null);
  assert.equal(checkoutBlockReason({ ...on, secretKey: TEST, vercelEnv: "production" }), "production_requires_live_key");
  assert.equal(checkoutBlockReason({ ...on, secretKey: "rk_test_placeholder", vercelEnv: "production" }), "production_requires_live_key");
  assert.equal(checkoutBlockReason({ ...on, secretKey: undefined, vercelEnv: "production" }), "stripe_key_not_configured");
  assert.equal(checkoutBlockReason({ ...on, secretKey: "garbage", vercelEnv: "production" }), "stripe_key_not_configured");
  assert.equal(checkoutBlockReason({ ...on, secretKey: TEST, vercelEnv: "preview" }), null);
  assert.equal(checkoutBlockReason({ ...on, secretKey: TEST, vercelEnv: undefined }), null, "local development");
  assert.equal(checkoutBlockReason({ ...on, secretKey: LIVE, vercelEnv: undefined }), null);
});

test("webhook on Production: Sandbox events are always ignored; Live events processed only with a Live key, otherwise retried", () => {
  const prod = (secretKey) => ({ secretKey, vercelEnv: "production" });
  for (const key of [LIVE, TEST, undefined, "garbage"]) {
    assert.equal(webhookModeDecision(false, prod(key)).action, "ignore", `Sandbox event, key ${key}`);
  }
  assert.deepEqual(webhookModeDecision(true, prod(LIVE)), { action: "process" });
  assert.deepEqual(webhookModeDecision(true, prod("rk_live_placeholder")), { action: "process" });
  for (const key of [TEST, "rk_test_placeholder", undefined, "garbage"]) {
    assert.equal(webhookModeDecision(true, prod(key)).action, "retry", `Live event, key ${key}: never silently dropped`);
  }
});

test("webhook elsewhere (Preview, local): the event's mode must match the key's", () => {
  for (const vercelEnv of ["preview", "development", undefined]) {
    assert.deepEqual(webhookModeDecision(false, { secretKey: TEST, vercelEnv }), { action: "process" });
    assert.deepEqual(webhookModeDecision(true, { secretKey: LIVE, vercelEnv }), { action: "process" });
    assert.equal(webhookModeDecision(false, { secretKey: LIVE, vercelEnv }).action, "ignore");
    assert.equal(webhookModeDecision(true, { secretKey: TEST, vercelEnv }).action, "retry");
    assert.equal(webhookModeDecision(false, { secretKey: undefined, vercelEnv }).action, "retry");
    assert.equal(webhookModeDecision(true, { secretKey: undefined, vercelEnv }).action, "retry");
  }
});

test("webhook: an event without a boolean livemode is never processed or ignored - it is retried", () => {
  for (const livemode of [undefined, null, "true", "false", 1, 0]) {
    assert.equal(webhookModeDecision(livemode, { secretKey: LIVE, vercelEnv: "production" }).action, "retry", String(livemode));
    assert.equal(webhookModeDecision(livemode, { secretKey: TEST, vercelEnv: undefined }).action, "retry", String(livemode));
  }
});
