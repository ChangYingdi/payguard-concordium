// Offline fixtures for unit tests and `npm run demo:offline` only.
// The live path (src/registry.mjs) reads the real Concordium testnet
// Agent Registry; these entries never leave the test suite.
// One counterparty is badged, one is registered without a badge, and any
// other address is simply unknown to the registry.
export const registrySnapshot = [
  {
    chain: "concordium-testnet",
    address: "3kBx2h5YwR7exampleDataSellerAcct1111111111",
    badge: { attestationRef: "zk-att-9f31c2", revoked: false },
  },
  {
    chain: "concordium-testnet",
    address: "4mQp8s1Kd6exampleUnbadgedAcct2222222222222",
    badge: null,
  },
];

export const verifiedSeller = {
  chain: "concordium-testnet",
  address: "3kBx2h5YwR7exampleDataSellerAcct1111111111",
};
export const unbadgedAgent = {
  chain: "concordium-testnet",
  address: "4mQp8s1Kd6exampleUnbadgedAcct2222222222222",
};
export const unknownAgent = {
  chain: "concordium-testnet",
  address: "5zXw3n7Vb2exampleUnknownAcct33333333333333",
};
