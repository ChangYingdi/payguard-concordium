// Counterparty badge checks against the Agent Registry.
//
// Before this agent pays or takes work from another agent, it looks the
// counterparty up and requires a live "Verified by Concordium" badge:
// proof that a verified human is accountable for that agent too.
//
// This snapshot checker exists for offline tests. The live checker with
// the same verdict shape is createRegistryBadgeChecker in registry.mjs,
// which reads the Concordium testnet Agent Registry.

export function createBadgeChecker(registrySnapshot) {
  const entries = new Map();
  for (const e of registrySnapshot ?? []) {
    entries.set(`${e.chain}:${e.address.toLowerCase()}`, e);
  }
  return {
    // Returns { verified, reason } — never throws on an unknown agent;
    // unknown simply means "not verified", and the guard treats it so.
    check({ chain, address }) {
      const entry = entries.get(`${chain}:${String(address).toLowerCase()}`);
      if (!entry) return { verified: false, reason: "not-in-registry" };
      if (!entry.badge) return { verified: false, reason: "no-badge" };
      if (entry.badge.revoked) return { verified: false, reason: "badge-revoked" };
      return { verified: true, reason: "badge-ok", attestationRef: entry.badge.attestationRef };
    },
  };
}
