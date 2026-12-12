import { SELF, createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

const ORIGIN = "https://poit.example.com";
const IMMUTABLE = "public, max-age=31536000, immutable";

// SELF.fetch invokes this Worker directly. It does not simulate asset-first
// routing, so existing files are checked on env.ASSETS (what production
// serves without calling the Worker).

async function call(path: string, init?: RequestInit, assets?: Fetcher): Promise<Response> {
  const request = new Request(`${ORIGIN}${path}`, init);
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, assets ? { ...env, ASSETS: assets } : env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

describe("assets binding", () => {
  it("serves an existing /assets/* file with the immutable header", async () => {
    const response = await env.ASSETS.fetch(new Request(`${ORIGIN}/assets/probe.txt`));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("probe\n");
    expect(response.headers.get("cache-control")).toBe(IMMUTABLE);
  });

  it("serves /index.html for a non-HTML Accept, and HEAD has an empty body", async () => {
    const html = await env.ASSETS.fetch(
      new Request(`${ORIGIN}/index.html`, { headers: { accept: "application/json" } }),
    );
    expect(html.status).toBe(200);
    expect(html.headers.get("content-type")).toContain("text/html");
    expect(await html.text()).toContain("SPA-INDEX-SENTINEL");

    const head = await env.ASSETS.fetch(new Request(`${ORIGIN}/index.html`, { method: "HEAD" }));
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toContain("text/html");
    expect((await head.arrayBuffer()).byteLength).toBe(0);
  });

  it("maps / to the index document", async () => {
    const response = await env.ASSETS.fetch(new Request(`${ORIGIN}/`));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("SPA-INDEX-SENTINEL");
  });
});

describe("worker", () => {
  it("answers a missing /assets/* with a no-store 404 and does not ask Assets", async () => {
    const assets = {
      fetch: async () => {
        throw new Error("assets should not be fetched");
      },
    } as Fetcher;

    const response = await call("/assets/index-missing.css", undefined, assets);

    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect((await response.text()).toLowerCase()).not.toContain("<html");
  });

  it("requests /index.html for GET and HEAD without cloning the navigation", async () => {
    const seen: { pathname: string; method: string; accept: string | null }[] = [];
    const assets = {
      fetch: async (input: RequestInfo) => {
        const request = input instanceof Request ? input : new Request(input);
        seen.push({
          pathname: new URL(request.url).pathname,
          method: request.method,
          accept: request.headers.get("accept"),
        });
        return new Response("<!doctype html><html><body>index</body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    } as Fetcher;

    const html = await call("/artifact/demo", { headers: { accept: "application/json" } }, assets);
    expect(html.status).toBe(200);
    expect(await html.text()).toContain("<html");

    const head = await call("/artifact/demo", { method: "HEAD" }, assets);
    expect(head.status).toBe(200);

    expect(seen).toEqual([
      { pathname: "/index.html", method: "GET", accept: null },
      { pathname: "/index.html", method: "HEAD", accept: null },
    ]);
  });
});

describe("routes that reach the worker", () => {
  it.each([
    ["GET", "/api/v1/artifacts", 403, "unauthorized"],
    ["POST", "/api/v1/artifact", 403, "unauthorized"],
    ["PUT", "/api/v1/artifact/demo", 403, "unauthorized"],
    ["DELETE", "/api/v1/artifact/demo", 403, "unauthorized"],
    ["GET", "/artifact/demo/json", 404, "not found"],
    ["GET", "/artifact/demo/raw", 404, "not found"],
    ["GET", "/artifact/raw/demo", 404, "not found"],
  ])("%s %s is Worker JSON (%i %s), not index.html", async (method, path, status, error) => {
    const response = await SELF.fetch(`${ORIGIN}${path}`, { method, redirect: "manual" });
    const body = await response.text();

    expect(response.status).toBe(status);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(body).toBe(JSON.stringify({ error }));
    expect(body).not.toContain("SPA-INDEX-SENTINEL");
  });

  it("serves index.html for an SPA route instead of redirecting at the shell", async () => {
    const response = await SELF.fetch(`${ORIGIN}/artifact/demo`, {
      redirect: "manual",
      headers: { accept: "application/json" },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(await response.text()).toContain("SPA-INDEX-SENTINEL");
  });

  it("serves index.html for HEAD /artifact/<id> with an empty body", async () => {
    const response = await SELF.fetch(`${ORIGIN}/artifact/demo`, { method: "HEAD", redirect: "manual" });

    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("content-type")).toContain("text/html");
    expect((await response.arrayBuffer()).byteLength).toBe(0);
  });
});
