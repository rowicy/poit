import { createRequire } from "node:module";
import { copyFileSync, mkdirSync } from "node:fs";
import { build } from "esbuild";

// Production bundle for infra/main.tf. Wrangler is not the deploy path.
// @libraz/suzume's patched entry imports ./suzume.wasm. workerd only accepts
// that import when the bytes were compiled at deploy time, so the wasm stays
// an external module named ./suzume.wasm and is copied next to the bundle.
// Terraform uploads it as the module "suzume.wasm" (resolved from index.js).
const require = createRequire(import.meta.url);

await build({
  entryPoints: ["src/index.ts"],
  bundle: true,
  format: "esm",
  platform: "neutral",
  outfile: "dist/index.js",
  external: ["node:*"],
  plugins: [
    {
      name: "suzume-wasm-module",
      setup(b) {
        b.onResolve({ filter: /\.wasm$/ }, () => ({
          path: "./suzume.wasm",
          external: true,
        }));
      },
    },
  ],
});

mkdirSync("dist", { recursive: true });
copyFileSync(require.resolve("@libraz/suzume/wasm"), "dist/suzume.wasm");
