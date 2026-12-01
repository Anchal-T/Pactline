import { defineConfig } from "vitest/config";

// Postgres-gated tests talk to Neon (us-east-2); the persisted demo replay runs six paths over the network.
export default defineConfig({ test: { testTimeout: 600_000, hookTimeout: 180_000 } });
