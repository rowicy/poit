import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import architectureMd from "../../../ARCHITECTURE.md?raw";
import mainTf from "../../../infra/main.tf?raw";
import worker from "../src/index";
import wranglerJsonc from "../wrangler.jsonc?raw";
import wranglerTestJsonc from "../wrangler.test.jsonc?raw";

const ORIGIN = "https://poit.example.com";

const IMMUTABLE = "public, max-age=31536000, immutable";

function assetsReturning(response: Response): Fetcher {
  return { fetch: async () => response } as Fetcher;
}

async function get(path: string, assets?: Fetcher): Promise<Response> {
  const request = new Request(`${ORIGIN}${path}`);
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, assets ? { ...env, ASSETS: assets } : env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

describe("missing /assets/* must not be cached as the SPA document", () => {
  it("turns an HTML fallback for a missing stylesheet into a no-store 404", async () => {
    const assets = assetsReturning(
      new Response("<!doctype html><html><body>spa</body></html>", {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": IMMUTABLE,
        },
      }),
    );

    const response = await get("/assets/index-doesnotexist.css", assets);
    const cacheControl = response.headers.get("cache-control") ?? "";

    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await response.text()).toBe("Not Found");
    expect(cacheControl).toBe("no-store");
    expect(cacheControl).not.toContain("immutable");
    expect(response.headers.get("content-type")).not.toContain("text/html");
  });

  it("turns an asset 404 into a no-store 404", async () => {
    const assets = assetsReturning(
      new Response("missing", {
        status: 404,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": IMMUTABLE,
        },
      }),
    );

    const response = await get("/assets/index-doesnotexist.css", assets);

    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("cache-control")).not.toContain("immutable");
    expect(await response.text()).toBe("Not Found");
  });

  it.each([
    ["/assets/app.css", "text/css; charset=utf-8", "body{color:#2e3440}"],
    ["/assets/app.js", "application/javascript; charset=utf-8", "export const ready = true;"],
  ])("returns an existing %s unchanged", async (path, contentType, body) => {
    const assets = assetsReturning(
      new Response(body, {
        status: 200,
        headers: { "content-type": contentType, "cache-control": IMMUTABLE },
      }),
    );

    const response = await get(path, assets);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(contentType);
    expect(response.headers.get("cache-control")).toBe(IMMUTABLE);
    expect(await response.text()).toBe(body);
  });

  it("still falls back to index.html for an SPA route", async () => {
    const html = "<!doctype html><html><body>index</body></html>";
    const assets = assetsReturning(
      new Response(html, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
    );

    const response = await get("/artifact/demo", assets);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(await response.text()).toBe(html);
    expect(response.headers.get("cache-control")).not.toBe("no-store");
  });

  it("does not serve the real asset binding's HTML for a missing hashed file", async () => {
    const response = await get("/assets/index-doesnotexist.css");
    const body = await response.text();
    const contentType = response.headers.get("content-type") ?? "";
    const cacheControl = response.headers.get("cache-control") ?? "";

    expect(response.status).toBe(404);
    expect(contentType.startsWith("text/plain")).toBe(true);
    expect(body).toBe("Not Found");
    expect(body.toLowerCase()).not.toContain("<html");
    expect(cacheControl).toBe("no-store");
    expect(cacheControl).not.toContain("immutable");
  });
});

// Distinct from any Worker JSON body, so a fall-through to the asset
// binding is obvious. Production gets this HTML from not_found_handling.
const SPA_HTML = "<!doctype html><html><body>SPA-INDEX-SENTINEL</body></html>";

function spaDocument(): Fetcher {
  return assetsReturning(
    new Response(SPA_HTML, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    }),
  );
}

async function call(path: string, init?: RequestInit): Promise<Response> {
  const request = new Request(`${ORIGIN}${path}`, init);
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, { ...env, ASSETS: spaDocument() }, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

async function expectWorkerJson(response: Response, status: number, error: string) {
  const body = await response.text();
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(body).toBe(JSON.stringify({ error }));
  expect(body).not.toContain("SPA-INDEX-SENTINEL");
  expect(body.toLowerCase()).not.toContain("<html");
}

describe("worker routes are not swallowed by the SPA document", () => {
  it.each([
    ["GET", "/api/v1/artifacts", 403],
    ["POST", "/api/v1/artifact", 403],
    ["PUT", "/api/v1/artifact/demo", 403],
    ["DELETE", "/api/v1/artifact/demo", 403],
    ["GET", "/api/v1/no-such-route", 404],
  ])("%s %s returns Worker JSON (%i), not index.html", async (method, path, status) => {
    const response = await call(path, { method });
    await expectWorkerJson(response, status, status === 403 ? "unauthorized" : "not found");
  });

  it.each(["/artifact/demo/json", "/artifact/demo/raw", "/artifact/raw/demo"])(
    "GET %s returns a Worker JSON response, not index.html",
    async (path) => {
      const response = await call(path);
      await expectWorkerJson(response, 404, "not found");
    },
  );

  it("GET /artifact/<id> still serves the SPA index.html", async () => {
    const response = await call("/artifact/demo");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(await response.text()).toBe(SPA_HTML);
  });

  it.each(["/", "/index.html"])("%s is gated by the Worker, not the SPA document", async (path) => {
    const response = await call(path);
    await expectWorkerJson(response, 403, "unauthorized");
  });
});

// Same order in every file. Cloudflare ignores order; the test does not,
// so a drift in any copy fails.
const RUN_WORKER_FIRST = ["/", "/index.html", "/api/*", "/artifact/*", "/assets/*"];

function runWorkerFirstLists(source: string): string[][] {
  const lists: string[][] = [];
  const re = /run_worker_first(?:"\s*:\s*|\s*=\s*)\[([\s\S]*?)\]/g;
  for (const match of source.matchAll(re)) {
    lists.push([...match[1].matchAll(/"([^"]*)"/g)].map((entry) => entry[1]));
  }
  return lists;
}

describe("run_worker_first allowlist", () => {
  it("is the same list in wrangler, the test config, and terraform", () => {
    expect(runWorkerFirstLists(wranglerJsonc)).toEqual([RUN_WORKER_FIRST]);
    expect(runWorkerFirstLists(wranglerTestJsonc)).toEqual([RUN_WORKER_FIRST]);
    expect(runWorkerFirstLists(mainTf)).toEqual([RUN_WORKER_FIRST]);
  });

  it("is the list documented in ARCHITECTURE.md", () => {
    const documented = `["${RUN_WORKER_FIRST.join('", "')}"]`;
    expect(architectureMd).toContain(documented);
    expect(architectureMd).not.toContain('["/assets/*"]');
  });
});
