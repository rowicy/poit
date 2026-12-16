import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { generateTestKeypair, signTestJwt } from "./helpers/jwt";

const ORIGIN = "https://poit.example.com";
const TEAM = env.CF_ACCESS_TEAM_DOMAIN;
const AUD = env.CF_ACCESS_AUD;

let restoreFetch: () => void;
let keypairs: Record<string, Awaited<ReturnType<typeof generateTestKeypair>>>;

// One shared JWKS containing every test user's key, so a single mocked fetch
// serves all identities used across a test file.
async function setupUsers(emails: string[]) {
  keypairs = {};
  for (const email of emails) {
    keypairs[email] = await generateTestKeypair(`kid-${email}-${Math.random()}`);
  }
  const original = globalThis.fetch;
  const jwksUrl = `https://${TEAM}.cloudflareaccess.com/cdn-cgi/access/certs`;
  const keys = Object.values(keypairs).map((k) => k.jwk);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === jwksUrl) {
      return new Response(JSON.stringify({ keys }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return original(input, init);
  }) as typeof fetch;
  restoreFetch = () => {
    globalThis.fetch = original;
  };
}

async function tokenFor(email: string): Promise<string> {
  const { privateKey, jwk } = keypairs[email];
  return signTestJwt(privateKey, jwk.kid, {
    email,
    sub: email,
    aud: [AUD],
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
}

async function authed(email: string, path: string, init: RequestInit = {}): Promise<Response> {
  const token = await tokenFor(email);
  const request = new Request(`${ORIGIN}${path}`, {
    ...init,
    headers: { ...(init.headers ?? {}), "Cf-Access-Jwt-Assertion": token },
  });
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

async function anon(path: string, init: RequestInit = {}): Promise<Response> {
  const request = new Request(`${ORIGIN}${path}`, init);
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

async function createArtifact(
  email: string,
  body: Record<string, unknown>
): Promise<{ status: number; json: any }> {
  const res = await authed(email, "/api/v1/artifact", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
  return { status: res.status, json: await res.json() };
}

describe("poit API security", () => {
  beforeEach(async () => {
    await setupUsers(["alice@example.com", "bob@example.com"]);
  });

  afterEach(() => {
    restoreFetch();
  });

  describe("API1: BOLA on private artifacts", () => {
    it("owner can read their own private artifact via /artifact/:id/json", async () => {
      const created = await createArtifact("alice@example.com", {
        content: "# secret",
        visibility: "private",
        slug: "alice-private-1",
      });
      expect(created.status).toBe(201);

      const res = await authed("alice@example.com", "/artifact/alice-private-1/json");
      expect(res.status).toBe(200);
    });

    it("a different authenticated user cannot read another user's private artifact", async () => {
      const created = await createArtifact("alice@example.com", {
        content: "# secret",
        visibility: "private",
        slug: "alice-private-2",
      });
      expect(created.status).toBe(201);

      const res = await authed("bob@example.com", "/artifact/alice-private-2/json");
      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body).not.toHaveProperty("content");
    });

    it("an unauthenticated caller cannot read a private artifact (401, so the SPA can send it to login)", async () => {
      const created = await createArtifact("alice@example.com", {
        content: "# secret",
        visibility: "private",
        slug: "alice-private-3",
      });
      expect(created.status).toBe(201);

      const res = await anon("/artifact/alice-private-3/json");
      expect(res.status).toBe(401);
    });

    it("a different user cannot PUT another user's artifact", async () => {
      await createArtifact("alice@example.com", {
        content: "# original",
        visibility: "private",
        slug: "alice-put-1",
      });
      const res = await authed("bob@example.com", "/api/v1/artifact/alice-put-1", {
        method: "PUT",
        body: JSON.stringify({ content: "# hijacked" }),
        headers: { "content-type": "application/json" },
      });
      expect(res.status).toBe(403);

      // content must be unchanged
      const raw = await authed("alice@example.com", "/artifact/alice-put-1/json");
      const rawBody = await raw.json<{ content: string }>();
      expect(rawBody.content).toBe("# original");
    });

    it("a different user cannot DELETE another user's artifact", async () => {
      await createArtifact("alice@example.com", {
        content: "# original",
        visibility: "private",
        slug: "alice-delete-1",
      });
      const res = await authed("bob@example.com", "/api/v1/artifact/alice-delete-1", { method: "DELETE" });
      expect(res.status).toBe(403);

      const raw = await authed("alice@example.com", "/artifact/alice-delete-1/json");
      expect(raw.status).toBe(200);
    });

    it("the owner can delete their own artifact, which is then gone", async () => {
      await createArtifact("alice@example.com", {
        content: "# original",
        visibility: "public",
        slug: "alice-delete-success-1",
      });
      const res = await authed("alice@example.com", "/api/v1/artifact/alice-delete-success-1", {
        method: "DELETE",
      });
      expect(res.status).toBe(204);

      const raw = await anon("/artifact/alice-delete-success-1/raw");
      expect(raw.status).toBe(404);
    });
  });

  describe("API2: authentication is enforced on every mutating/gated endpoint", () => {
    it("rejects an unauthenticated POST /api/v1/artifact", async () => {
      const res = await anon("/api/v1/artifact", {
        method: "POST",
        body: JSON.stringify({ content: "# nope" }),
        headers: { "content-type": "application/json" },
      });
      expect(res.status).toBe(403);
    });

    it("rejects an unauthenticated PUT /api/v1/artifact/:id", async () => {
      await createArtifact("alice@example.com", { content: "# original", slug: "anon-put-1" });
      const res = await anon("/api/v1/artifact/anon-put-1", {
        method: "PUT",
        body: JSON.stringify({ content: "# hijacked" }),
        headers: { "content-type": "application/json" },
      });
      expect(res.status).toBe(403);

      const raw = await authed("alice@example.com", "/artifact/raw/anon-put-1");
      expect(await raw.text()).toBe("# original");
    });

    it("rejects an unauthenticated DELETE /api/v1/artifact/:id", async () => {
      await createArtifact("alice@example.com", { content: "# original", slug: "anon-delete-1" });
      const res = await anon("/api/v1/artifact/anon-delete-1", { method: "DELETE" });
      expect(res.status).toBe(403);

      const raw = await authed("alice@example.com", "/artifact/raw/anon-delete-1");
      expect(raw.status).toBe(200);
    });

    it("rejects an unauthenticated GET / (the SPA shell)", async () => {
      const res = await anon("/");
      expect(res.status).toBe(403);
    });

    it("an authenticated caller passes the Access gate on GET / and reaches asset serving", async () => {
      const token = await tokenFor("alice@example.com");
      const request = new Request(`${ORIGIN}/`, { headers: { "Cf-Access-Jwt-Assertion": token } });
      const stubAssets = { fetch: async () => new Response("<html>ok</html>", { status: 200 }) } as Fetcher;
      const ctx = createExecutionContext();
      const response = await worker.fetch(request, { ...env, ASSETS: stubAssets }, ctx);
      await waitOnExecutionContext(ctx);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("<html>ok</html>");
    });
  });

  describe("API1: BOLA on /artifact/raw/:id and its alias /artifact/:id/raw (plain-text raw content)", () => {
    it("owner can read their own private artifact's raw content", async () => {
      const created = await createArtifact("alice@example.com", {
        content: "# secret",
        visibility: "private",
        slug: "alice-rawtext-private-1",
      });
      expect(created.status).toBe(201);

      const res = await authed("alice@example.com", "/artifact/raw/alice-rawtext-private-1");
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("# secret");
      expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    });

    it("a different authenticated user cannot read another user's private raw content", async () => {
      const created = await createArtifact("alice@example.com", {
        content: "# secret",
        visibility: "private",
        slug: "alice-rawtext-private-2",
      });
      expect(created.status).toBe(201);

      const res = await authed("bob@example.com", "/artifact/raw/alice-rawtext-private-2");
      expect(res.status).toBe(404);
      const body = await res.text();
      expect(body).not.toContain("secret");
    });

    it("an unauthenticated caller cannot read a private artifact's raw content (401)", async () => {
      const created = await createArtifact("alice@example.com", {
        content: "# secret",
        visibility: "private",
        slug: "alice-rawtext-private-3",
      });
      expect(created.status).toBe(201);

      const res = await anon("/artifact/raw/alice-rawtext-private-3");
      expect(res.status).toBe(401);
      const body = await res.text();
      expect(body).not.toContain("secret");
    });

    it("anyone (including unauthenticated) can read a public artifact's raw content", async () => {
      const created = await createArtifact("alice@example.com", {
        content: "# public doc",
        visibility: "public",
        slug: "alice-rawtext-public-1",
      });
      expect(created.status).toBe(201);

      const res = await anon("/artifact/raw/alice-rawtext-public-1");
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("# public doc");
    });

    it("returns 404, not a leaked 403, for an artifact that doesn't exist", async () => {
      const res = await anon("/artifact/raw/does-not-exist-xyz");
      expect(res.status).toBe(404);
    });

    it("/artifact/:id/raw is an alias for the same handler as /artifact/raw/:id", async () => {
      const created = await createArtifact("alice@example.com", {
        content: "# aliased",
        visibility: "public",
        slug: "alice-rawtext-alias-1",
      });
      expect(created.status).toBe(201);

      const viaPrefix = await anon("/artifact/raw/alice-rawtext-alias-1");
      const viaSuffix = await anon("/artifact/alice-rawtext-alias-1/raw");
      expect(viaSuffix.status).toBe(200);
      expect(await viaSuffix.text()).toBe(await viaPrefix.text());
      expect(viaSuffix.headers.get("content-type")).toBe(viaPrefix.headers.get("content-type"));
    });

    it("serves an html artifact's raw body in an opaque origin, not this one", async () => {
      await createArtifact("alice@example.com", {
        content: "<html><body><script>fetch('/api/v1/artifacts')</script></body></html>",
        visibility: "public",
        slug: "alice-rawtext-html-1",
      });

      const res = await anon("/artifact/raw/alice-rawtext-html-1");
      expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(res.headers.get("content-security-policy")).toBe("sandbox allow-scripts");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    });

    it("sends the same safety headers on the private raw path", async () => {
      await createArtifact("alice@example.com", {
        content: "<html><body>private</body></html>",
        visibility: "private",
        slug: "alice-rawtext-html-2",
      });

      const res = await authed("alice@example.com", "/artifact/raw/alice-rawtext-html-2");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-security-policy")).toBe("sandbox allow-scripts");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    });

    it("a PUT by the owner invalidates the raw-text cache entry (no stale content served)", async () => {
      await createArtifact("alice@example.com", {
        content: "# original",
        visibility: "public",
        slug: "alice-rawtext-cache-1",
      });
      const first = await anon("/artifact/raw/alice-rawtext-cache-1");
      expect(await first.text()).toBe("# original");

      const put = await authed("alice@example.com", "/api/v1/artifact/alice-rawtext-cache-1", {
        method: "PUT",
        body: JSON.stringify({ content: "# updated" }),
        headers: { "content-type": "application/json" },
      });
      expect(put.status).toBe(200);

      const second = await anon("/artifact/raw/alice-rawtext-cache-1");
      expect(await second.text()).toBe("# updated");
    });
  });

  describe("API2/API5: list scoping (BFLA)", () => {
    it("GET /api/v1/artifacts only returns the caller's own artifacts", async () => {
      await createArtifact("alice@example.com", { content: "alice one", slug: "list-alice-1" });
      await createArtifact("bob@example.com", { content: "bob one", slug: "list-bob-1" });

      const res = await authed("alice@example.com", "/api/v1/artifacts");
      expect(res.status).toBe(200);
      const body = await res.json<{ artifacts: { owner: string }[] }>();
      expect(body.artifacts.length).toBeGreaterThan(0);
      expect(body.artifacts.every((a) => a.owner === "alice@example.com")).toBe(true);
    });

    it("rejects requests with no valid Access identity", async () => {
      const res = await anon("/api/v1/artifacts");
      expect(res.status).toBe(403);
    });
  });

  describe("API3: broken object property level authorization (owner spoofing)", () => {
    it("client-supplied owner field is ignored; server sets owner from the JWT identity", async () => {
      const created = await createArtifact("alice@example.com", {
        content: "spoof attempt",
        slug: "spoof-owner-1",
        owner: "bob@example.com",
      });
      expect(created.status).toBe(201);
      expect(created.json.artifact.owner).toBe("alice@example.com");
    });
  });

  describe("API4: unrestricted resource consumption", () => {
    it("rejects content over the size limit", async () => {
      const huge = "a".repeat(10 * 1024 * 1024 + 1);
      const created = await createArtifact("alice@example.com", { content: huge, slug: "too-big-1" });
      expect(created.status).toBe(413);
    });

    it("accepts content at/under the size limit", async () => {
      const big = "a".repeat(1024 * 1024); // 1MB, comfortably under the cap
      const created = await createArtifact("alice@example.com", { content: big, slug: "big-ok-1" });
      expect(created.status).toBe(201);
    });

    it("rejects an oversized PUT body too", async () => {
      await createArtifact("alice@example.com", { content: "small", slug: "put-too-big-1" });
      const huge = "a".repeat(10 * 1024 * 1024 + 1);
      const res = await authed("alice@example.com", "/api/v1/artifact/put-too-big-1", {
        method: "PUT",
        body: JSON.stringify({ content: huge }),
        headers: { "content-type": "application/json" },
      });
      expect(res.status).toBe(413);
    });

    it("rejects a binary body with 400 instead of blowing up KV's metadata cap (500)", async () => {
      // A PNG as File.text() hands it over: invalid bytes become U+FFFD and
      // the NULs survive. Before the guard this reached kv.put(), whose
      // metadata option is capped at 1024 bytes of *serialized JSON* (every
      // control character escapes to a 6-byte \u00XX), and the throw came
      // back as a bare 500.
      const bytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
      for (let i = 8; i < 4096; i++) bytes.push(i % 7 === 0 ? 0x00 : (i * 31) % 256);
      const content = new TextDecoder().decode(new Uint8Array(bytes));

      const created = await createArtifact("alice@example.com", { content, slug: "binary-1", filename: "x.png" });
      expect(created.status).toBe(400);
      expect(created.json.error).toMatch(/binary/);
    });

    it("stores a quote/control-heavy text body without exceeding KV's metadata cap", async () => {
      // Passes the binary sniff (under the non-text ratio) but each `"` costs
      // 2 JSON bytes and each \u0001 costs 6, so a raw-UTF-8 budget for
      // title/excerpt would still overflow the 1024-byte cap and 500.
      const content = `# ${'"'.repeat(400)}\n${'"'.repeat(2000)}\u0001\n`;
      const created = await createArtifact("alice@example.com", { content, slug: "quote-heavy-1" });
      expect(created.status).toBe(201);
    });

    it("throttles a burst of write requests from the same identity", async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 40; i++) {
        const res = await authed("alice@example.com", "/api/v1/artifact", {
          method: "POST",
          body: JSON.stringify({ content: `burst ${i}`, slug: `burst-${i}` }),
          headers: { "content-type": "application/json" },
        });
        statuses.push(res.status);
      }
      expect(statuses.some((s) => s === 429)).toBe(true);
    });
  });
});
