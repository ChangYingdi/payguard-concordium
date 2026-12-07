# Payguard — Trusted Edition (Concordium)

**An agent that only pays agents it can hold accountable.**

Payguard started life as a payment-policy guard for AI agents on Celo
([payguard-celo](https://github.com/ChangYingdi/payguard-celo)): it
checked every x402 payment against allowlists and caps before anything was
signed, and kept an append-only spend ledger. This edition rebuilds the
gate around identity instead of lists. Before Payguard pays another agent,
it verifies that agent's **Verified by Concordium** badge in the CIS-8004
Agent Registry on Concordium testnet: the agent must be Active on chain,
its published Agent Card must hash to the `metadata_hash` committed on
chain, and the badge block in the card must be well-formed. Payguard also
re-hashes the card itself instead of trusting the registry service's flag.
Caps stay as a second line of defence, and every decision — approval or
refusal, with the badge evidence — is appended to an accountability log
shaped for EU AI Act Article 12 record keeping.

## Run it

```
npm test            # 16 tests: guard decisions, caps, registry verdict mapping
npm run demo        # LIVE testnet registry reads: verified seller approved,
                    # broken-card agent and revoked agent refused
npm run demo:offline  # same flow against a local snapshot, no network
```

The demo needs no keys and no funds: badge checks are read-only calls to
Concordium's hosted Agent Registry service
(`GET https://agent-registry-mcp.concordium.com/v1/check-badge/{badge}?network=testnet`)
plus a local SHA-256 re-hash of the counterparty's Agent Card.

## Register this agent on testnet

```
npm install
npm run register    # testnet identity -> account -> faucet -> CIS-8004 mint
                    # -> badge block pinned into agent-card.json (setAgentURI)
git add agent-card.json TESTNET.md && git commit && git push
PAYGUARD_BADGE=<badge from TESTNET.md> npm run demo
```

Registration uses Concordium's test identity provider (testnet identities
are issued without real-world verification) and the testnet faucet, so it
costs nothing and touches no mainnet. Keys live in `../keys/` outside the
repo. The card is hosted from this repo
(`agent-card.json` via raw GitHub URL), and its SHA-256 is pinned on chain,
so the badge only verifies while the hosted card matches the chain.

## Pay a verified agent

```
BADGE=<seller badge> AMOUNT_CCD=0.12 npm run pay
```

The guard verifies the seller's badge first; only on approval does it sign
a testnet CCD transfer to the seller's registered `agentWallet`, with a
memo naming the badge. The decision and the transaction hash land in
`data/accountability-log.jsonl` either way.

## How it works

- `src/registry.mjs` — live Agent Registry client: `checkBadge()` verdicts
  (fail-closed on unknown, revoked, invalid, incomplete, or unreachable),
  independent card re-hash, indexer discovery (`listAgents`).
- `src/guard.mjs` — the payment gate: badge first, then asset and caps;
  every decision logged with badge evidence.
- `src/agent-card.mjs` — ERC-8004 / A2A Agent Card builder, including the
  Verified by Concordium badge extension.
- `src/badge.mjs` + `src/fixtures.mjs` — offline snapshot checker used by
  the unit tests and `demo:offline`.
- `scripts/register.mjs` — testnet identity, account, faucet, CIS-8004
  registration via the Agent Registry MCP `build_register` payload,
  badge pinning via `setAgentURI`.
- `scripts/pay-verified.mjs` — badge-gated testnet CCD settlement.

Concordium components used: Agent Registry (CIS-8004) and the Verified by
Concordium badge, the Agent Registry MCP server (registration payloads and
badge checks), Concordium ID (testnet identity behind the owner account),
and testnet CCD payments. The x402 surface is the guard itself: it wraps
the payment decision an x402 client makes before signing, and the
settlement script is the testnet payment leg.

## Path to production

1. Mainnet identity: the accountable human verifies with a real Concordium
   ID provider; the same seed-derived account flow registers the agent in
   the mainnet CIS-8004 registry and the badge becomes a mainnet badge.
2. x402 settlement: swap the plain transfer leg for `@x402/concordium`
   sponsored transactions so buyers never handle fees, keeping the guard
   verdict in front of signing exactly as here.
3. Counterparty discovery over A2A/MCP: resolve sellers by badge or CIS-8
   external reference (Ethereum/Solana keys linked to a Concordium owner),
   so the same check covers agents that never migrated chains.
4. Accountability log anchoring: hash-chain the log entries and
   periodically anchor the chain head on chain (register-data), so the
   audit trail cannot be rewritten after the fact.
5. Policy per accountable human, not per agent: aggregate caps across all
   agents sharing one verified owner, so minting more agents buys nothing.

## Testnet evidence

Registration generates `TESTNET.md` and `agent-card.json` in this repo
(account, agent token id, badge, registration and card-pin transactions
on CCDExplorer, badge verification URL). Until that first registration
run completes, the live evidence is the demo above: real badge checks
against agents already in the testnet registry.
