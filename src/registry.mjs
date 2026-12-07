// Live Agent Registry reads on Concordium testnet.
//
// The badge verdict comes from Concordium's hosted Agent Registry MCP
// service (REST twin of the `check_badge` tool), which reads the
// CIS-8004 contract on chain, fetches the agent's published Agent Card,
// and checks that the card carries a well-formed Verified by Concordium
// badge whose SHA-256 matches the metadata_hash committed on chain.
// We additionally re-hash the card ourselves: the service's flag is a
// convenience, not something the guard has to trust blindly.
//
// Docs: https://docs.concordium.com/en/mainnet/technical-reference/agent-registry/mcp-service.html

import { createHash } from "node:crypto";

export const REGISTRY_MCP_BASE = "https://agent-registry-mcp.concordium.com";
export const REGISTRY_INDEXER_BASE = "https://agent-registry-indexer.concordium.com";

// Check one agent by badge (CIS-2 token address) or owner account.
// Returns a verdict shaped like the offline snapshot checker:
// { verified, reason, ...evidence } and never throws on an unknown
// agent — unknown simply means "not verified", and the guard treats
// it so. Network failures also fail closed.
export async function checkBadge(id, { network = "testnet", fetchFn = fetch } = {}) {
  const url = `${REGISTRY_MCP_BASE}/v1/check-badge/${encodeURIComponent(id)}?network=${network}`;
  let res;
  try {
    res = await fetchFn(url, { signal: AbortSignal.timeout(20_000) });
  } catch (err) {
    return { verified: false, reason: "registry-unreachable", detail: String(err?.message ?? err) };
  }
  if (res.status === 404) return { verified: false, reason: "not-in-registry" };
  if (!res.ok) return { verified: false, reason: `registry-http-${res.status}` };
  let body = await res.json();
  // Checking by owner account returns every badge that account owns;
  // the counterparty is verified if any of them is fully valid.
  if (Array.isArray(body.agents)) {
    const valid = body.agents.find((a) => a.badge_valid && a.on_chain?.status === "Active");
    body = valid ?? body.agents[0] ?? { badge_valid: false, issues: [] };
    if (!valid && body.badge_valid === undefined) body.badge_valid = false;
  }
  const onChain = body.on_chain ?? {};
  const evidence = {
    tokenId: body.token_id,
    tokenAddress: body.token_address,
    ownerAccount: onChain.owner_account,
    agentWallet: onChain.agent_wallet ?? null,
    agentUri: onChain.agent_uri ?? body.agent_uri ?? null,
    metadataHashHex: onChain.metadata_hash_hex ?? null,
    status: onChain.status,
    checks: body.checks ?? {},
    issues: body.issues ?? [],
    network: body.network ?? network,
  };
  if (!onChain.status) {
    return { verified: false, reason: "registry-response-incomplete:status", ...evidence };
  }
  if (onChain.status !== "Active") {
    return { verified: false, reason: `agent-${String(onChain.status).toLowerCase()}`, ...evidence };
  }
  if (!evidence.agentUri || !evidence.metadataHashHex) {
    return { verified: false, reason: "registry-response-incomplete:card", ...evidence };
  }
  if (!body.badge_valid) {
    const first = (body.issues ?? []).find((i) => i.severity === "error");
    return { verified: false, reason: first ? `badge-invalid:${first.field}` : "badge-invalid", ...evidence };
  }
  // Independent re-hash of the published card against the on-chain hash.
  const rehash = await verifyCardHash(evidence.agentUri, evidence.metadataHashHex, { fetchFn });
  evidence.cardRehash = rehash;
  if (!rehash.matches) return { verified: false, reason: "card-hash-mismatch", ...evidence };
  return { verified: true, reason: "badge-ok", attestationRef: evidence.tokenAddress, ...evidence };
}

// Fetch an Agent Card and compare its SHA-256 with the expected hash.
export async function verifyCardHash(agentUri, expectedHashHex, { fetchFn = fetch } = {}) {
  try {
    const res = await fetchFn(agentUri, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return { matches: false, httpStatus: res.status };
    const bytes = Buffer.from(await res.arrayBuffer());
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return { matches: sha256 === String(expectedHashHex).toLowerCase(), sha256, bytes: bytes.length };
  } catch (err) {
    return { matches: false, detail: String(err?.message ?? err) };
  }
}

// Recent registry entries from the public indexer (discovery only;
// verdicts always come from checkBadge above).
export async function listAgents({ network = "testnet", limit = 5, offset = 0, fetchFn = fetch } = {}) {
  const url = `${REGISTRY_INDEXER_BASE}/agents?network=${network}&limit=${limit}&offset=${offset}`;
  const res = await fetchFn(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`indexer HTTP ${res.status}`);
  return res.json();
}

// Badge checker backed by the live registry. Counterparties are
// identified by badge (token address) or owner account:
//   { badge: "JyP9..." }  or  { account: "3dt3..." }
// The legacy { chain, address } shape is accepted, with `address`
// interpreted as badge-or-account on the configured network.
export function createRegistryBadgeChecker({ network = "testnet", fetchFn = fetch } = {}) {
  return {
    async check(counterparty) {
      const id = counterparty?.badge ?? counterparty?.account ?? counterparty?.address;
      if (!id) return { verified: false, reason: "no-badge-or-account" };
      return checkBadge(id, { network, fetchFn });
    },
  };
}
