import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.test.jsonc" } })],
  test: {
    // Production-bundle tests start Miniflare from Node against dist/index.js.
    exclude: [...configDefaults.exclude, "test/bundle/**"],
  },
});
