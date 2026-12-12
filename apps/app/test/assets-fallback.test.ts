import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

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
