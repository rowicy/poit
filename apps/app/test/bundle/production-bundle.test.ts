import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createTestHarness } from "wrangler";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateTestKeypair, signTestJwt } from "../helpers/jwt";

const APP_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const DIST_INDEX = join(APP_ROOT, "dist/index.js");
const DIST_WASM = join(APP_ROOT, "dist/suzume.wasm");

const TEAM = "test-team";
const AUD = "test-aud";
const EMAIL = "alice@example.com";
const ORIGIN = "https://poit.example.com";

// Heading-less Japanese Markdown. A fenced block is enough for detectMime to
// return "md"; there is no ATX heading, so the Worker must run Suzume for the title.
const HEADINGLESS_MD = [
  "会議の議事録です。議事録に決定事項を書きます。決定事項は来週の会議で確認します。",
  "",
  "```",
  "ignored",
  "```",
  "",
].join("\n");

describe("production bundle heading-less markdown", () => {
  let restoreFetch: (() => void) | undefined;
  let token: string;
  let server: ReturnType<typeof createTestHarness>;

  beforeAll(async () => {
    execFileSync(process.execPath, ["esbuild.worker.mjs"], { cwd: APP_ROOT, stdio: "inherit" });
    expect(existsSync(DIST_INDEX)).toBe(true);
    expect(existsSync(DIST_WASM)).toBe(true);

    const { privateKey, jwk } = await generateTestKeypair("kid-bundle");
    token = await signTestJwt(privateKey, jwk.kid, {
      email: EMAIL,
      sub: EMAIL,
      aud: [AUD],
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === `https://${TEAM}.cloudflareaccess.com/cdn-cgi/access/certs`) {
        return new Response(JSON.stringify({ keys: [jwk] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return originalFetch(input, init);
    }) as typeof fetch;
    restoreFetch = () => {
      globalThis.fetch = originalFetch;
    };

    server = createTestHarness({
      root: APP_ROOT,
      workers: [
        {
          config: {
            name: "poit-bundle-test",
            main: "./dist/index.js",
            compatibility_date: "2026-08-01",
            compatibility_flags: ["nodejs_compat"],
            kv_namespaces: [{ binding: "METADATA", id: "bundle-test-metadata" }],
            r2_buckets: [{ binding: "ARTIFACTS", bucket_name: "poit-artifacts-bundle-test" }],
            vars: {
              CF_ACCESS_TEAM_DOMAIN: TEAM,
              CF_ACCESS_AUD: AUD,
            },
            rules: [{ type: "CompiledWasm", globs: ["**/*.wasm"], fallthrough: true }],
          },
        },
      ],
    });
    await server.listen();
  });

  afterAll(async () => {
    restoreFetch?.();
    await server?.close();
  });

  it("saves heading-less Japanese Markdown with a generated title", async () => {
    const res = await server.fetch(`${ORIGIN}/api/v1/artifact`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Cf-Access-Jwt-Assertion": token,
      },
      body: JSON.stringify({
        content: HEADINGLESS_MD,
        slug: "bundle-headingless-md",
        visibility: "private",
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { artifact: { mime: string; title?: string } };
    expect(body.artifact.mime).toBe("md");
    expect(body.artifact.title).toBe("会議 議事録 決定事項");
  });
});
