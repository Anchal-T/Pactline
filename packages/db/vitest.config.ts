import { defineConfig } from "vitest/config";

// Integration tests talk to Neon (us-east-2); each statement is a network round trip. They share one test
// branch (migrating, truncating and locking tables), so run the files one at a time, not in parallel.
export default defineConfig({ test: { testTimeout: 60_000, hookTimeout: 180_000, fileParallelism: false } });
