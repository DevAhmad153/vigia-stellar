import { defineConfig } from "@caatinga/core";

// Which oracle release to build. Release 1 is the original deployment;
// release 2 (dry-day streaks + drought alerts) is installed with `ctg upgrade`.
// The default is the latest release, so `ctg build` / `ctg upgrade` ship v2.
const release = process.env.ORACLE_RELEASE ?? "2";

export default defineConfig({
  project: "vigia",
  defaultNetwork: "testnet",
  contracts: {
    oracle: {
      path: "./contracts/oracle",
      wasm: "./contracts/oracle/target/wasm32v1-none/release/oracle.wasm",
      // Caatinga passes these straight to `stellar contract build`, so they are CLI flags.
      buildFeatures: release === "1" ? [] : ["--features", "v2"],
      deployArgs: {
        // The deploying identity becomes the admin (upgrades, key rotation).
        admin: "${source.address}",
        // The keeper's hot key: may only write readings. A public key, not a secret.
        reporter: "GABKJ2V5L3IQ3RAJZ6HJJ3L3GF5ZZMBKTAUIT63OJKLAE57YULLBYM4W"
      }
    }
  },
  networks: {
    testnet: {
      rpcUrl: "https://soroban-testnet.stellar.org",
      networkPassphrase: "Test SDF Network ; September 2015"
    },
    mainnet: {
      rpcUrl: "https://mainnet.sorobanrpc.com",
      networkPassphrase: "Public Global Stellar Network ; September 2015"
    }
  }
});
