import { defineConfig } from "vitest/config";

// Node-side tests that load the production esbuild bundle (dist/index.js),
// not Worker source. The default vitest.config.ts runs inside workerd and
// never sees that bundle, which is why the Suzume 500 was missed.
export default defineConfig({
  test: {
    include: ["test/bundle/**/*.test.ts"],
    environment: "node",
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
