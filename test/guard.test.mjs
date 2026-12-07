import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAgentCard } from "../src/agent-card.mjs";
import { createBadgeChecker } from "../src/badge.mjs";
import { createGuard } from "../src/guard.mjs";
import { registrySnapshot, verifiedSeller, unbadgedAgent, unknownAgent } from "../src/fixtures.mjs";

const policy = {
  agentName: "Payguard (Trusted Edition)",
  accountableOwner: "concordium-id:verified-human (identity not revealed)",
  asset: "CCD",
  perPaymentCapMicro: 500_000,
  dailyCapMicro: 900_000,
};
const mkGuard = () => createGuard({ badgeChecker: createBadgeChecker(registrySnapshot), policy });

test("badge checker: badged counterparty verifies", () => {
  const r = createBadgeChecker(registrySnapshot).check(verifiedSeller);
  assert.equal(r.verified, true);
});

test("badge checker: registered but unbadged fails", () => {
  const r = createBadgeChecker(registrySnapshot).check(unbadgedAgent);
  assert.equal(r.verified, false);
  assert.equal(r.reason, "no-badge");
});

test("badge checker: unknown address fails closed", () => {
  const r = createBadgeChecker(registrySnapshot).check(unknownAgent);
  assert.equal(r.verified, false);
});

test("guard approves a payment to a verified counterparty", async () => {
  const r = await mkGuard().checkPayment({ counterparty: verifiedSeller, amountMicro: 100_000, asset: "CCD", purpose: "data" });
  assert.equal(r.approved, true);
});

test("guard refuses an unbadged counterparty before any signing", async () => {
  const r = await mkGuard().checkPayment({ counterparty: unbadgedAgent, amountMicro: 100_000, asset: "CCD", purpose: "data" });
  assert.equal(r.approved, false);
  assert.match(r.reason, /counterparty-not-verified/);
});

test("guard still enforces caps for verified counterparties", async () => {
  const g = mkGuard();
  assert.equal((await g.checkPayment({ counterparty: verifiedSeller, amountMicro: 600_000, asset: "CCD", purpose: "x" })).approved, false);
  assert.equal((await g.checkPayment({ counterparty: verifiedSeller, amountMicro: 500_000, asset: "CCD", purpose: "x" })).approved, true);
  assert.equal((await g.checkPayment({ counterparty: verifiedSeller, amountMicro: 500_000, asset: "CCD", purpose: "x" })).approved, false); // daily cap
});

test("agent card carries the badge extension and registration", () => {
  const extension = { uri: "https://docs.concordium.com/a2a-extensions/concordium-badge/v1", params: {} };
  const card = JSON.parse(buildAgentCard({
    badgeExtension: extension,
    registrations: [{ agentId: 1, agentRegistry: "ccd:test:12802.0" }],
  }));
  assert.equal(card.capabilities.extensions[0].uri, extension.uri);
  assert.equal(card.registrations.length, 1);
  assert.equal(card.x402Support, true);
  assert.equal(card.skills[0].id, "badge-gated-payment");
});

test("invalid amounts are refused before any cap math", async () => {
  const guard = mkGuard();
  for (const amountMicro of [0, -5, Number.NaN, 1.5]) {
    const v = await guard.checkPayment({ counterparty: verifiedSeller, amountMicro, asset: "CCD", purpose: "x" });
    assert.equal(v.approved, false);
    assert.equal(v.reason, "invalid-amount");
  }
});

test("badge checker throwing still logs a refusal", async () => {
  const guard = createGuard({
    badgeChecker: { async check() { throw new Error("boom"); } }, policy,
  });
  const v = await guard.checkPayment({ counterparty: verifiedSeller, amountMicro: 100, asset: "CCD", purpose: "x" });
  assert.equal(v.approved, false);
  assert.match(v.reason, /badge-check-error/);
});
