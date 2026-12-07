// Pay a badge-verified agent on Concordium testnet, gated by Payguard.
//
//   BADGE=<seller badge> AMOUNT_CCD=0.12 node scripts/pay-verified.mjs
//
// The guard first verifies the seller's Verified by Concordium badge
// against the live Agent Registry (Active + card hash + badge shape,
// card re-hashed locally). Only on APPROVED does it sign and submit a
// testnet CCD transfer to the seller's registered agentWallet, with a
// memo naming the badge. The decision and the transaction hash are
// appended to data/accountability-log.jsonl either way.
//
// Requires the account created by scripts/register.mjs (keys in
// ../keys/). Testnet only; the CCD is faucet money.

import { existsSync, readFileSync } from "node:fs";
import {
  AccountAddress, CcdAmount, ConcordiumGRPCWebClient, ConcordiumHdWallet,
  DataBlob, Transaction, TransactionExpiry, buildBasicAccountSigner,
} from "@concordium/web-sdk";
import { createGuard } from "../src/guard.mjs";
import { createRegistryBadgeChecker } from "../src/registry.mjs";

const KEYS = process.env.KEYS_DIR ?? new URL("../../keys/", import.meta.url).pathname;
const badge = process.env.BADGE ?? "JyP9V3CJYAncq6bSBPp3h";
const amountMicro = Math.round(Number(process.env.AMOUNT_CCD ?? "0.12") * 1_000_000);
const state = JSON.parse(readFileSync(KEYS + "registration-state.json", "utf8"));
const seed = readFileSync(KEYS + "seed.hex", "utf8").trim();
const account = state.account;
if (!account) { console.error("No account yet — run scripts/register.mjs first."); process.exit(1); }

const logPath = new URL("../data/accountability-log.jsonl", import.meta.url).pathname;
const guard = createGuard({
  badgeChecker: createRegistryBadgeChecker({ network: "testnet" }),
  policy: {
    agentName: "Payguard (Trusted Edition)",
    accountableOwner: "concordium-testnet-owner (test identity; mainnet Concordium ID pending)",
    asset: "CCD", perPaymentCapMicro: 500_000, dailyCapMicro: 2_000_000,
  },
  logPath,
});

const verdict = await guard.checkPayment({
  counterparty: { badge }, amountMicro, asset: "CCD",
  purpose: process.env.PURPOSE ?? "data snapshot from a badge-carrying seller",
});
console.log(`guard verdict for ${badge}: ${verdict.approved ? "APPROVED" : `REFUSED (${verdict.reason})`}`);
if (!verdict.approved) process.exit(2);

const payTo = verdict.badge.agentWallet ?? verdict.badge.ownerAccount;
const payToSource = verdict.badge.agentWallet ? "agentWallet" : "ownerAccount (no agentWallet registered)";
console.log(`paying ${amountMicro} microCCD to ${payToSource}: ${payTo}`);

const client = new ConcordiumGRPCWebClient("https://grpc.testnet.concordium.com", 20000, { timeout: 30_000 });
const wallet = ConcordiumHdWallet.fromHex(seed, "Testnet");
const signer = buildBasicAccountSigner(wallet.getAccountSigningKey(0, 0, 0).toString("hex"));
const nonce = (await client.getNextAccountNonce(AccountAddress.fromBase58(account))).nonce;
const memo = new DataBlob(Buffer.from(`payguard:badge:${badge}`, "utf8"));
const tx = Transaction.transfer(
  { toAddress: AccountAddress.fromBase58(payTo), amount: CcdAmount.fromMicroCcd(BigInt(amountMicro)) },
  memo,
).addMetadata({
  sender: AccountAddress.fromBase58(account), nonce,
  expiry: TransactionExpiry.fromDate(new Date(Date.now() + 3600_000)),
}).build();
const finalized = await Transaction.signAndFinalize(tx, signer);
const hash = await client.sendTransaction(finalized);
console.log(`transfer submitted: https://ccdexplorer.io/testnet/transaction/${hash}`);
await client.waitForTransactionFinalization(hash, 180_000);
console.log("transfer finalized");

import { appendFileSync } from "node:fs";
appendFileSync(logPath, JSON.stringify({
  at: new Date().toISOString(), actor: "Payguard (Trusted Edition)",
  action: "testnet-ccd-transfer", counterparty: { badge }, payTo, payToSource,
  amountMicro, asset: "CCD", txHash: hash.toString(),
  explorer: `https://ccdexplorer.io/testnet/transaction/${hash}`,
}) + "\n");
console.log("settlement recorded in data/accountability-log.jsonl");
