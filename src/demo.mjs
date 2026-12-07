// End-to-end demo against the LIVE Concordium testnet Agent Registry.
//
//   1. Pay a counterparty whose Verified by Concordium badge checks out
//      on chain (Active, card hash matches, badge well-formed) -> APPROVED
//   2. Pay an agent whose published card no longer matches its on-chain
//      hash -> REFUSED before anything is signed
//   3. Pay an account whose agent was revoked -> REFUSED
//   4. Every decision, with the badge evidence, lands in the
//      accountability log (data/accountability-log.jsonl).
//
// The three counterparties are real testnet registry entries (observed
// 2026-12-07); override them via env if they ever change:
//   VERIFIED_BADGE, BROKEN_BADGE, REVOKED_ACCOUNT
// Set PAYGUARD_BADGE to also verify this agent's own badge first.
//
// Run: npm run demo         (live testnet reads, no keys, no funds)
//      npm run demo:offline (local snapshot, no network)

import { mkdirSync } from "node:fs";
import { createGuard } from "./guard.mjs";
import { createRegistryBadgeChecker, checkBadge } from "./registry.mjs";
import { createBadgeChecker } from "./badge.mjs";
import { registrySnapshot, verifiedSeller, unbadgedAgent } from "./fixtures.mjs";

const offline = process.argv.includes("--offline");
const policy = {
  agentName: "Payguard (Trusted Edition)",
  accountableOwner: "concordium-testnet-owner (test identity; mainnet Concordium ID pending)",
  asset: "CCD",
  perPaymentCapMicro: 500_000, // 0.5 CCD in micro-CCD
  dailyCapMicro: 2_000_000,
};
const logPath = new URL("../data/accountability-log.jsonl", import.meta.url).pathname;
mkdirSync(new URL("../data/", import.meta.url), { recursive: true });

async function main() {
  if (offline) {
    const guard = createGuard({ badgeChecker: createBadgeChecker(registrySnapshot), policy, logPath });
    const buy = await guard.checkPayment({ counterparty: verifiedSeller, amountMicro: 120_000, asset: "CCD", purpose: "ecosystem social snapshot, one call" });
    console.log("pay verified seller:  ", buy.approved ? "APPROVED" : `REFUSED (${buy.reason})`);
    const shady = await guard.checkPayment({ counterparty: unbadgedAgent, amountMicro: 120_000, asset: "CCD", purpose: "same snapshot, unbadged seller" });
    console.log("pay unbadged agent:   ", shady.approved ? "APPROVED" : `REFUSED (${shady.reason})`);
    console.log("Decisions recorded in data/accountability-log.jsonl");
    return;
  }

  console.log("Payguard - Trusted Edition (Concordium testnet, live Agent Registry)\n");

  if (process.env.PAYGUARD_BADGE) {
    const self = await checkBadge(process.env.PAYGUARD_BADGE, { network: "testnet" });
    console.log(`own badge ${process.env.PAYGUARD_BADGE}: ${self.verified ? "VERIFIED" : `NOT VERIFIED (${self.reason})`} token=${self.tokenId} status=${self.status}\n`);
  }

  const guard = createGuard({
    badgeChecker: createRegistryBadgeChecker({ network: "testnet" }),
    policy,
    logPath,
  });

  const cases = [
    {
      label: "pay verified seller   ",
      counterparty: { badge: process.env.VERIFIED_BADGE ?? "JyP9V3CJYAncq6bSBPp3h" },
      purpose: "data snapshot from a badge-carrying seller",
    },
    {
      label: "pay broken-card agent ",
      counterparty: { badge: process.env.BROKEN_BADGE ?? "JyP9TtQC3HCNrTYR3sc2T" },
      purpose: "same snapshot, card hash does not match chain",
    },
    {
      label: "pay revoked agent     ",
      counterparty: { account: process.env.REVOKED_ACCOUNT ?? "46pKra2XGe9gFbL4SAz3aLApinwJ9mSVJgc4gcLJyQzYjPESFi" },
      purpose: "same snapshot, agent revoked by its owner",
    },
  ];

  for (const c of cases) {
    const verdict = await guard.checkPayment({
      counterparty: c.counterparty,
      amountMicro: 120_000,
      asset: "CCD",
      purpose: c.purpose,
    });
    const id = c.counterparty.badge ?? c.counterparty.account;
    console.log(`${c.label} ${id}`);
    console.log(`  -> ${verdict.approved ? "APPROVED" : `REFUSED (${verdict.reason})`}` +
      (verdict.badge?.tokenId !== undefined ? `  [token ${verdict.badge.tokenId}, status ${verdict.badge.status}]` : ""));
  }
  console.log("\nDecisions + badge evidence recorded in data/accountability-log.jsonl");
}

await main();
