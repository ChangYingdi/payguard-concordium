import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { checkBadge, createRegistryBadgeChecker } from "../src/registry.mjs";

// Stubbed fetch: these tests pin the verdict mapping against the shape
// Concordium's hosted check-badge endpoint returns, without network.
const cardBytes = Buffer.from(JSON.stringify({ name: "Seller" }));
const cardHash = createHash("sha256").update(cardBytes).digest("hex");

function stubFetch(badgeBody) {
  return async (url) => {
    if (String(url).includes("/v1/check-badge/")) {
      return { ok: true, status: 200, json: async () => badgeBody };
    }
    return { ok: true, status: 200, arrayBuffer: async () => cardBytes };
  };
}

const validBody = {
  token_id: 42,
  token_address: "BadgeAddr111",
  badge_valid: true,
  network: "testnet",
  on_chain: {
    owner_account: "3OwnerAcct",
    agent_wallet: "3WalletAcct",
    agent_uri: "https://example.com/agent-card.json",
    metadata_hash_hex: cardHash,
    status: "Active",
  },
  checks: { on_chain_agent_found: true, status_active: true, hash_matches_on_chain: true },
  issues: [],
};

test("live checker: valid badge + card re-hash match verifies", async () => {
  const r = await checkBadge("BadgeAddr111", { fetchFn: stubFetch(validBody) });
  assert.equal(r.verified, true);
  assert.equal(r.reason, "badge-ok");
  assert.equal(r.cardRehash.matches, true);
});

test("live checker: revoked agent fails closed", async () => {
  const body = structuredClone(validBody);
  body.on_chain.status = "Revoked";
  body.badge_valid = false;
  const r = await checkBadge("BadgeAddr111", { fetchFn: stubFetch(body) });
  assert.equal(r.verified, false);
  assert.equal(r.reason, "agent-revoked");
});

test("live checker: invalid badge reports the failing field", async () => {
  const body = structuredClone(validBody);
  body.badge_valid = false;
  body.issues = [{ severity: "error", field: "metadata_hash", message: "mismatch" }];
  const r = await checkBadge("BadgeAddr111", { fetchFn: stubFetch(body) });
  assert.equal(r.verified, false);
  assert.equal(r.reason, "badge-invalid:metadata_hash");
});

test("live checker: card bytes that do not re-hash are refused even if service says valid", async () => {
  const body = structuredClone(validBody);
  body.on_chain.metadata_hash_hex = "0".repeat(64);
  const r = await checkBadge("BadgeAddr111", { fetchFn: stubFetch(body) });
  assert.equal(r.verified, false);
  assert.equal(r.reason, "card-hash-mismatch");
});

test("live checker: unknown badge is not-in-registry, network failure fails closed", async () => {
  const notFound = async () => ({ ok: false, status: 404, json: async () => ({}) });
  assert.equal((await checkBadge("Nope", { fetchFn: notFound })).reason, "not-in-registry");
  const down = async () => { throw new Error("boom"); };
  const r = await checkBadge("BadgeAddr111", { fetchFn: down });
  assert.equal(r.verified, false);
  assert.equal(r.reason, "registry-unreachable");
});

test("registry checker accepts badge / account / legacy address shapes", async () => {
  const checker = createRegistryBadgeChecker({ fetchFn: stubFetch(validBody) });
  assert.equal((await checker.check({ badge: "BadgeAddr111" })).verified, true);
  assert.equal((await checker.check({ account: "3OwnerAcct" })).verified, true);
  assert.equal((await checker.check({ chain: "concordium-testnet", address: "BadgeAddr111" })).verified, true);
  assert.equal((await checker.check({})).verified, false);
});

test("live checker: incomplete registry response fails closed", async () => {
  const stub = async () => ({
    ok: true, status: 200,
    json: async () => ({ badge_valid: true, token_id: 1, token_address: "B", on_chain: {} }),
  });
  const v = await checkBadge("B", { fetchFn: stub });
  assert.equal(v.verified, false);
  assert.match(v.reason, /registry-response-incomplete/);
});
