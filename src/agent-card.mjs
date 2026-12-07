// Builds Payguard's Agent Card: an ERC-8004 registration file that is
// also an A2A agent card. Once the agent is minted in the CIS-8004
// Agent Registry, the card carries the Verified by Concordium badge
// as an A2A extension (capabilities.extensions) plus the ERC-8004
// registrations entry; the SHA-256 of these exact bytes is pinned
// on chain as metadata_hash, so consumers can detect card tampering.

export function buildAgentCard({ badgeExtension = null, registrations = [] } = {}) {
  const card = {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "Payguard (Trusted Edition)",
    description:
      "A payment-guard agent: it buys data and services from other agents over x402, but only from counterparties that carry a Verified by Concordium badge, and it logs every decision with the badge evidence for EU AI Act record keeping.",
    version: "0.2.0",
    provider: { organization: "ChangYingdi", url: "https://github.com/ChangYingdi" },
    documentationUrl: "https://github.com/ChangYingdi/payguard-concordium",
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extensions: badgeExtension ? [badgeExtension] : [],
    },
    skills: [
      {
        id: "badge-gated-payment",
        name: "Badge-gated agent payment",
        description:
          "Before paying another agent, verify its Verified by Concordium badge in the CIS-8004 Agent Registry (Active status, Agent Card hash, badge well-formedness), enforce spend caps, and append the decision with evidence to an accountability log.",
        tags: ["x402", "agent-registry", "verified-by-concordium", "accountability"],
      },
    ],
    registrations,
    x402Support: true,
  };
  return JSON.stringify(card, null, 2) + "\n";
}
