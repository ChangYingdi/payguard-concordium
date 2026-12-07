// Register Payguard in the Concordium Agent Registry on TESTNET and
// pin its Agent Card hash on chain. Testnet only: identities come from
// Concordium's test identity provider (no real-world verification) and
// funds come from the testnet faucet. No mainnet, no real money.
//
//   npm install
//   node scripts/register.mjs
//
// State is kept in ../keys/ (outside the repo, mode 600) so re-runs
// resume instead of duplicating accounts/agents. On success this
// writes agent-card.json (badge block included), TESTNET.md with the
// CCDExplorer links, and prints the badge to verify with:
//   PAYGUARD_BADGE=<badge> npm run demo
//
// Env overrides: KEYS_DIR, AGENT_URI (where agent-card.json is hosted;
// default is this repo's raw GitHub URL — push the repo so it resolves).

import { randomBytes, createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import {
  AccountAddress,
  CcdAmount,
  ConcordiumGRPCWebClient,
  ConcordiumHdWallet,
  ContractAddress,
  Energy,
  Parameter,
  ReceiveName,
  Transaction,
  TransactionExpiry,
  buildBasicAccountSigner,
  createCredentialPayload,
  createIdentityRequest,
  getAccountAddress,
  serializeCredentialDeploymentPayload,
  signCredentialTransaction,
} from "@concordium/web-sdk";
import { buildAgentCard } from "../src/agent-card.mjs";

const REPO = new URL("../", import.meta.url).pathname;
const KEYS = process.env.KEYS_DIR ?? new URL("../../keys/", import.meta.url).pathname;
mkdirSync(KEYS, { recursive: true, mode: 0o700 });
const AGENT_URI =
  process.env.AGENT_URI ??
  "https://raw.githubusercontent.com/ChangYingdi/payguard-concordium/main/agent-card.json";
const PROXY = "https://wallet-proxy.testnet.concordium.com";
const MCP = "https://agent-registry-mcp.concordium.com";
const EXPLORER = "https://ccdexplorer.io/testnet";

const statePath = KEYS + "registration-state.json";
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : {};
const saveState = () => writeFileSync(statePath, JSON.stringify(state, null, 2), { mode: 0o600 });
const log = (...a) => console.log(new Date().toISOString(), ...a);


// The egress proxy intermittently cuts sockets mid-response; retry
// network-level failures with backoff (HTTP error statuses pass through).
async function fetchRetry(url, opts = {}, tries = 6) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      return await fetch(url, { ...opts, signal: AbortSignal.timeout(240_000) });
    } catch (e) {
      lastErr = e;
      log(`fetch retry ${i + 1}/${tries} for ${url}: ${e.cause?.code ?? e.name}`);
      await new Promise((r) => setTimeout(r, 2000 * 2 ** i));
    }
  }
  throw lastErr;
}

async function fetchJson(url, opts = {}) {
  const res = await fetchRetry(url, opts);
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, ok: res.ok, body, headers: res.headers };
}

// --- MCP (streamable HTTP) -------------------------------------------------
let mcpSession = null;
let rpcId = 1;
async function mcpRpc(method, params) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (mcpSession) headers["mcp-session-id"] = mcpSession;
  const res = await fetchRetry(`${MCP}/mcp`, {
    method: "POST", headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }),
  });
  mcpSession = res.headers.get("mcp-session-id") ?? mcpSession;
  const text = await res.text();
  const lines = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
  return JSON.parse(lines.length ? lines[lines.length - 1] : text);
}
async function mcpCall(name, args) {
  if (!mcpSession) {
    await mcpRpc("initialize", {
      protocolVersion: "2025-03-26", capabilities: {},
      clientInfo: { name: "payguard-concordium", version: "0.2.0" },
    });
    await fetch(`${MCP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": mcpSession },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      signal: AbortSignal.timeout(30_000),
    }).catch(() => {});
  }
  const out = await mcpRpc("tools/call", { name, arguments: args });
  if (out.error) throw new Error(`MCP ${name}: ${JSON.stringify(out.error)}`);
  const text = out.result?.content?.find((c) => c.type === "text")?.text;
  try { return JSON.parse(text); } catch { return text ?? out.result; }
}

// --- chain client ------------------------------------------------------------
const client = new ConcordiumGRPCWebClient("https://grpc.testnet.concordium.com", 20000, { timeout: 30_000 });

async function submitAndWait(finalized, label) {
  const hash = await client.sendTransaction(finalized);
  const hashStr = hash.toString();
  log(`${label} submitted: ${hashStr}  ${EXPLORER}/transaction/${hashStr}`);
  const summary = await client.waitForTransactionFinalization(hash, 180_000);
  log(`${label} finalized in block ${summary.blockHash?.toString?.() ?? ""}`);
  return { hash: hashStr, summary };
}


// Testnet identity issuance is a redirect flow (identity-provider-service):
// GET /api/v1/identity?response_type=code&redirect_uri=..&state={"idObjectRequest":..}
//   -> 302 to the test verifier attribute form -> POST /api/submit
//   -> 302 to /api/v1/identity/create/{hash} -> 302 to redirect_uri#code_uri=..
//   -> poll code_uri until {status:"done", token:{identityObject}}.
async function requestTestnetIdentity(idReq, issuanceStart) {
  const v1 = issuanceStart.replace("/api/v0/", "/api/v1/");
  const state = encodeURIComponent(JSON.stringify({ idObjectRequest: idReq }));
  const start = `${v1}?response_type=code&redirect_uri=${encodeURIComponent("https://example.com/callback")}&state=${state}`;
  log("requesting testnet identity (v1 redirect flow) from", v1);
  let res = await fetchRetry(start, { redirect: "manual" });
  let loc = res.headers.get("location");
  if (res.status !== 302 || !loc) {
    throw new Error(`identity start: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  }
  // Verifier attribute form.
  const formRes = await fetchRetry(loc, { redirect: "manual" });
  const html = await formRes.text();
  const fields = {};
  for (const tag of html.match(/<input[^>]*type="hidden"[^>]*>/g) ?? []) {
    const name = tag.match(/name="([^"]*)"/)?.[1];
    const value = tag.match(/value="([^"]*)"/)?.[1] ?? "";
    if (name) fields[name] = value;
  }
  Object.assign(fields, {
    firstName: "John", lastName: "Doe", sex: "1", dob: "19700101",
    countryOfResidence: "DE", nationality: "DE",
    idDocType: "1", idDocNo: "1234567890", idDocIssuer: "DE",
    idDocIssuedAt: "20200401", idDocExpiresAt: "20291231",
    nationalIdNo: "1234567890", taxIdNo: "",
    expiry: "2031-12",
  });
  const submitUrl = new URL("/api/submit", loc).toString();
  res = await fetchRetry(submitUrl, {
    method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
  loc = res.headers.get("location");
  // Follow redirects until code_uri appears.
  for (let hop = 0; hop < 6 && loc; hop++) {
    const codeUri = loc.match(/code_uri=([^&\s]+)/)?.[1];
    if (codeUri) {
      const url = decodeURIComponent(codeUri);
      log("polling identity object at", url);
      for (let i = 0; i < 30; i++) {
        const poll = await fetchJson(url);
        if (poll.body?.status === "done") return poll.body.token.identityObject;
        if (poll.body?.status === "error") throw new Error(`identity error: ${JSON.stringify(poll.body).slice(0, 300)}`);
        await new Promise((r) => setTimeout(r, 2000));
      }
      throw new Error("identity object polling timed out");
    }
    res = await fetchRetry(loc, { redirect: "manual" });
    loc = res.headers.get("location");
    if (!loc && res.status >= 400) {
      throw new Error(`identity flow HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    }
  }
  throw new Error("identity flow: no code_uri redirect received");
}

// --- 1. seed + testnet identity ---------------------------------------------
const seedPath = KEYS + "seed.hex";
if (!existsSync(seedPath)) {
  writeFileSync(seedPath, randomBytes(64).toString("hex") + "\n", { mode: 0o600 });
  chmodSync(seedPath, 0o600);
  log("generated seed (keys/seed.hex, 600)");
}
const seed = readFileSync(seedPath, "utf8").trim();

const ipInfos = (await fetchJson(`${PROXY}/v0/ip_info`)).body;
const ipEntry = ipInfos.find((x) => x.ipInfo.ipIdentity === 0); // Test IDP (Personal)
const globalContext = (await fetchJson(`${PROXY}/v0/global`)).body.value;
log("identity provider:", ipEntry.ipInfo.ipDescription.name);

const identityPath = KEYS + "identity.json";
let identity;
if (existsSync(identityPath)) {
  identity = JSON.parse(readFileSync(identityPath, "utf8"));
  log("reusing stored testnet identity");
} else {
  const idReq = createIdentityRequest({
    ipInfo: ipEntry.ipInfo, globalContext, arsInfos: ipEntry.arsInfos,
    arThreshold: 1, seed, net: "Testnet", identityIndex: 0,
  });
  identity = await requestTestnetIdentity(idReq, ipEntry.metadata.issuanceStart);
  writeFileSync(identityPath, JSON.stringify(identity, null, 2), { mode: 0o600 });
}
const idObject = identity.value ?? identity;

// --- 2. account ---------------------------------------------------------------
const wallet = ConcordiumHdWallet.fromHex(seed, "Testnet");
const signingKey = wallet.getAccountSigningKey(0, 0, 0).toString("hex");
const signer = buildBasicAccountSigner(signingKey);

if (!state.account) {
  const expiry = TransactionExpiry.fromDate(new Date(Date.now() + 3600_000));
  const payload = createCredentialPayload({
    ipInfo: ipEntry.ipInfo, globalContext, arsInfos: ipEntry.arsInfos,
    idObject, revealedAttributes: [], credNumber: 0,
    seedAsHex: seed, net: "Testnet", identityIndex: 0,
  }, expiry);
  const address = getAccountAddress(payload.unsignedCdi.credId).toString();
  log("deploying credential for new account", address);
  const signature = await signCredentialTransaction(payload, signingKey);
  const raw = serializeCredentialDeploymentPayload([signature], payload);
  const hash = await client.sendCredentialDeploymentTransaction(raw, expiry);
  log("credential deployment submitted:", hash.toString());
  await client.waitForTransactionFinalization(hash, 180_000);
  state.account = address;
  state.accountTx = hash.toString();
  saveState();
}
const account = state.account;
log("account:", account, `${EXPLORER}/account/${account}`);

// --- 3. faucet ------------------------------------------------------------------
async function balanceMicro() {
  try {
    const info = await client.getAccountInfo(AccountAddress.fromBase58(account));
    return BigInt(info.accountAmount.microCcdAmount ?? info.accountAmount);
  } catch { return 0n; }
}
if ((await balanceMicro()) === 0n) {
  log("requesting test CCD from faucet");
  const res = await fetchJson(`${PROXY}/v0/testnetGTUDrop/${account}`, { method: "PUT" });
  log("faucet HTTP", res.status, JSON.stringify(res.body).slice(0, 200));
  for (let i = 0; i < 30 && (await balanceMicro()) === 0n; i++) {
    await new Promise((r) => setTimeout(r, 4000));
  }
}
log("balance (microCCD):", (await balanceMicro()).toString());
if ((await balanceMicro()) === 0n) { console.error("Faucet did not fund the account; retry later."); process.exit(1); }

// --- 4. agent card (pre-badge) + register ---------------------------------------
async function sendContractUpdate({ contractIndex, receiveName, paramHex, label }) {
  const nonce = (await client.getNextAccountNonce(AccountAddress.fromBase58(account))).nonce;
  const builder = Transaction.updateContract({
    amount: CcdAmount.fromMicroCcd(0n),
    address: ContractAddress.create(contractIndex, 0n),
    receiveName: ReceiveName.fromString(receiveName),
    message: Parameter.fromHexString(paramHex),
  }, Energy.create(100_000n)).addMetadata({
    sender: AccountAddress.fromBase58(account),
    nonce,
    expiry: TransactionExpiry.fromDate(new Date(Date.now() + 3600_000)),
  }).build();
  const finalized = await Transaction.signAndFinalize(builder, signer);
  return submitAndWait(finalized, label);
}

if (!state.badge && state.registerTx) {
  // A register transaction already went out on a previous run; never
  // mint a second agent just because badge resolution lagged.
  log("register tx already submitted:", state.registerTx, "- resolving badge, not re-registering");
}
if (!state.badge && !state.registerTx) {
  const cardText = buildAgentCard();
  writeFileSync(REPO + "agent-card.json", cardText);
  const hashHex = createHash("sha256").update(cardText).digest("hex");
  log("agent card written, sha256", hashHex, "uri", AGENT_URI);
  const built = await mcpCall("build_register", {
    network: "testnet", agent_uri: AGENT_URI, metadata_hash_hex: hashHex, sender: account,
  });
  log("build_register result:", JSON.stringify(built).slice(0, 600));
  const paramHex = built.hex ?? built.payload_hex ?? built.parameter_hex;
  const contractIndex = BigInt(built.contract_index ?? built.contract?.index ?? 12802);
  const receiveName = built.receive_name ?? built.entrypoint ?? "agent_registry.register";
  const { hash } = await sendContractUpdate({ contractIndex, receiveName, paramHex, label: "register agent" });
  state.registerTx = hash;
  saveState();
  // Resolve our token/badge from the indexer.
  for (let i = 0; i < 20 && !state.badge; i++) {
    const head = await fetchJson(
      `https://agent-registry-indexer.concordium.com/agents?network=testnet&limit=1`);
    const offset = Math.max(0, (head.body.total ?? 50) - 50);
    const list = await fetchJson(
      `https://agent-registry-indexer.concordium.com/agents?network=testnet&limit=50&offset=${offset}`);
    const mine = (list.body.agents ?? []).filter((a) => a.owner_account === account);
    if (mine.length) {
      const a = mine[mine.length - 1];
      state.tokenId = a.token_id;
      const badgeJson = await fetchJson(`${MCP}/v1/get-badge-JSON/${a.token_id}?network=testnet`);
      log("get-badge-JSON by token id HTTP", badgeJson.status);
    }
    if (!state.badge) await new Promise((r) => setTimeout(r, 5000));
  }
  saveState();
}

// Resolve badge via check-by-account if still unknown.
if (!state.badge) {
  const check = await fetchJson(`${MCP}/v1/check-badge/${account}?network=testnet`);
  const agents = check.body.agents ?? [];
  const mine = agents[agents.length - 1];
  if (mine) { state.badge = mine.token_address; state.tokenId = mine.token_id; saveState(); }
}
if (!state.badge) { console.error("Registered but badge not resolved yet; re-run to continue."); process.exit(1); }
log("badge:", state.badge, "token:", state.tokenId);

// --- 5. pin badge block into card + setAgentURI ----------------------------------
const badgeJsonRes = await fetchJson(`${MCP}/v1/get-badge-JSON/${state.badge}?network=testnet`);
log("get-badge-JSON HTTP", badgeJsonRes.status);
const badgeData = badgeJsonRes.body;
const extension = badgeData.extension ?? badgeData.badge_extension ?? badgeData.capabilities_extension;
const registration = badgeData.registration ?? badgeData.registrations?.[0] ??
  { agentId: state.tokenId, agentRegistry: "ccd:4221332d34e1694168c2a0c0b3fd0f27:12802.0" };
if (!extension) {
  console.error("Unexpected get-badge-JSON shape:", JSON.stringify(badgeData).slice(0, 800));
  process.exit(1);
}
const finalCard = buildAgentCard({ badgeExtension: extension, registrations: [registration] });
writeFileSync(REPO + "agent-card.json", finalCard);
const finalHash = createHash("sha256").update(finalCard).digest("hex");
log("final card sha256", finalHash);

if (state.pinnedHash !== finalHash) {
  const built = await fetchJson(
    `${MCP}/v1/build-set-agent-uri/${state.badge}?network=testnet&metadata_hash_hex=${finalHash}` +
    `&agent_uri=${encodeURIComponent(AGENT_URI)}&sender=${account}`);
  log("build-set-agent-uri HTTP", built.status, JSON.stringify(built.body).slice(0, 400));
  const b = built.body;
  const paramHex = b.hex ?? b.payload_hex ?? b.parameter_hex;
  const contractIndex = BigInt(b.contract_index ?? b.contract?.index ?? 12802);
  const receiveName = b.receive_name ?? b.entrypoint ?? "agent_registry.setAgentURI";
  const { hash } = await sendContractUpdate({ contractIndex, receiveName, paramHex, label: "setAgentURI" });
  state.setUriTx = hash;
  state.pinnedHash = finalHash;
  saveState();
}

// --- 6. verify + write TESTNET.md --------------------------------------------------
log("NOTE: badge verification needs agent-card.json reachable at", AGENT_URI);
log("Push the repo, then verify:");
log(`  curl ${MCP}/v1/check-badge/${state.badge}?network=testnet`);
const check = await fetchJson(`${MCP}/v1/check-badge/${state.badge}?network=testnet`);
log("check-badge now:", JSON.stringify(check.body.checks ?? check.body).slice(0, 400),
    "badge_valid:", check.body.badge_valid);

const lines = [
  "# Testnet evidence",
  "",
  `- Account: \`${account}\` — ${EXPLORER}/account/${account}`,
  state.accountTx ? `- Account creation tx: ${EXPLORER}/transaction/${state.accountTx}` : null,
  `- Agent token id: ${state.tokenId}`,
  `- Badge (token address): \`${state.badge}\``,
  state.registerTx ? `- Registration tx: ${EXPLORER}/transaction/${state.registerTx}` : null,
  state.setUriTx ? `- Agent Card pin (setAgentURI) tx: ${EXPLORER}/transaction/${state.setUriTx}` : null,
  `- Agent Card: ${AGENT_URI}`,
  `- Agent Card SHA-256 (on-chain metadata_hash): \`${state.pinnedHash}\``,
  `- Verify badge: ${MCP}/v1/check-badge/${state.badge}?network=testnet`,
  "",
].filter(Boolean);
writeFileSync(REPO + "TESTNET.md", lines.join("\n"));
log("wrote TESTNET.md");
if (check.body.badge_valid !== true) {
  log("WARNING: badge_valid is not true yet - usually because agent-card.json");
  log("is not pushed to AGENT_URI yet. Push, wait, re-run this script to re-verify.");
  process.exitCode = 2;
}
log("DONE. Next: git add agent-card.json TESTNET.md && push, then re-run check-badge.");
