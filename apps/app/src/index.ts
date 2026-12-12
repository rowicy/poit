import { isBinaryContent } from "./binary";
import { detectMime } from "./mime";
import { extractInfo, truncateForKvMetadata } from "./metadata";
import { verifyAccess } from "./access";
import {
  type ArtifactMeta,
  deleteArtifact,
  expiresAtFor,
  getArtifact,
  getArtifactMeta,
  listArtifacts,
  putArtifact,
} from "./store";

export interface Env {
  ARTIFACTS: R2Bucket;
  METADATA: KVNamespace;
  ASSETS: Fetcher;
  CF_ACCESS_TEAM_DOMAIN: string;
  CF_ACCESS_AUD: string;
}

interface ArtifactWriteBody {
  content?: string;
  filename?: string;
  slug?: string;
  visibility?: "public" | "private";
  persist?: boolean;
  mime?: "md" | "html" | "txt";
}

const NO_STORE = { "cache-control": "private, no-store" };
// Keep in sync with apps/app/frontend/src/pages/Home.tsx's SLUG_PATTERN and
// cli/poit/cmd/share.go's slugPattern.
const SLUG_PATTERN = /^[a-z0-9_-]{1,64}$/;
const VALID_MIMES = new Set(["md", "html", "txt"]);
const BINARY_REJECTED = "binary content is not supported (text/markdown/html only)";
const MAX_CONTENT_LENGTH = 10 * 1024 * 1024; // 10MB, chars ~= bytes for typical md/html/txt uploads
// Cloudflare KV caps a key's `metadata` option (ArtifactMeta, see
// store.ts's putArtifact) at 1024 bytes total, measured on the serialized
// JSON; filename is client-supplied and otherwise unbounded, so cap it
// defensively too (title/excerpt are bounded the same way in metadata.ts).
// Measured in bytes, not JS string units, since a CJK filename can be up to
// 3 UTF-8 bytes per unit - see truncateForKvMetadata for why the budget is
// counted after JSON escaping rather than on the raw UTF-8 length.
const MAX_FILENAME_BYTES = 160;

function clampFilename(filename: string | undefined, fallback: string): string {
  return truncateForKvMetadata(filename || fallback, MAX_FILENAME_BYTES);
}

// ponytail: per-isolate in-memory fixed-window counter, not shared across
// isolates/colos, so it only blunts a single client hammering a single
// isolate. Upgrade to a KV- or Durable-Object-backed counter if a
// distributed attacker needs to be stopped for real.
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 30;
const rateLimitCounters = new Map<string, { count: number; windowStart: number }>();

function isRateLimited(key: string): boolean {
  const now = Date.now();
  const entry = rateLimitCounters.get(key);
  if (!entry || now - entry.windowStart >= RATE_LIMIT_WINDOW_MS) {
    rateLimitCounters.set(key, { count: 1, windowStart: now });
    return false;
  }
  entry.count++;
  return entry.count > RATE_LIMIT_MAX_REQUESTS;
}

function json(data: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: { "content-type": "application/json", ...NO_STORE, ...(init.headers ?? {}) },
  });
}

function requireAuth(request: Request, env: Env) {
  return verifyAccess(request, env.CF_ACCESS_TEAM_DOMAIN, env.CF_ACCESS_AUD);
}

function jsonCacheKey(origin: string, id: string): Request {
  return new Request(`${origin}/artifact/${id}/json`);
}

// /artifact/<id>/raw and /artifact/raw/<id> are aliases for the same
// handler/response, so they share one cache entry.
//
// The "v2" suffix abandons every entry cached before RAW_SAFETY_HEADERS
// existed: those were stored with s-maxage=31536000, so without a new key
// an edge could keep serving a header-less html artifact for a year. Bump
// it again if the headers below ever change.
function rawTextCacheKey(origin: string, id: string): Request {
  return new Request(`${origin}/artifact/raw/${id}?v2`);
}

function purgeArtifactCaches(ctx: ExecutionContext, origin: string, id: string): void {
  ctx.waitUntil(caches.default.delete(jsonCacheKey(origin, id)));
  ctx.waitUntil(caches.default.delete(rawTextCacheKey(origin, id)));
}

const RAW_TEXT_CONTENT_TYPES: Record<ArtifactMeta["mime"], string> = {
  md: "text/markdown; charset=utf-8",
  html: "text/html; charset=utf-8",
  txt: "text/plain; charset=utf-8",
};

// An html artifact's raw body is served as text/html on this very origin, so
// without these a shared artifact's own <script> would run with the viewer's
// Cloudflare Access session: same-origin fetch("/api/v1/...") carries the
// CF_Authorization cookie, which is enough to list, create and delete that
// viewer's artifacts. "sandbox allow-scripts" (no allow-same-origin) drops
// the document into an opaque origin instead - scripts still run, but the
// cookie, the API and localStorage are all out of reach. This mirrors what
// the SPA's own viewer already does with <iframe sandbox="allow-scripts">
// (see frontend/src/pages/Artifact.tsx).
//
// Applied to md/txt too: they are not an XSS vector, but one set of headers
// on every raw response is one less branch to get wrong.
const RAW_SAFETY_HEADERS = {
  "content-security-policy": "sandbox allow-scripts",
  "x-content-type-options": "nosniff",
};

type ReadableArtifact =
  | { ok: true; meta: ArtifactMeta; content: string }
  | { ok: false; response: Response };

// Shared BOLA guard for both raw-read endpoints below: a private artifact
// requires a valid identity that also happens to own it; public artifacts
// are open to anyone (including unauthenticated callers).
//
// No identity at all -> 401, so the SPA (see pages/Artifact.tsx) can tell
// "not logged in" apart from "logged in but not allowed" and send the
// browser through Cloudflare Access login instead of rendering an error.
// Identity present but not the owner -> 404, not 403: a 403 would confirm to
// any authenticated user that a private id exists, which is itself a BOLA
// leak (mirrors the not-found branch above for the same id shape).
async function resolveReadableArtifact(request: Request, env: Env, id: string): Promise<ReadableArtifact> {
  const existing = await getArtifact(env.ARTIFACTS, env.METADATA, id);
  if (!existing) return { ok: false, response: json({ error: "not found" }, { status: 404 }) };

  if (existing.meta.visibility === "private") {
    const identity = await requireAuth(request, env);
    if (!identity) return { ok: false, response: json({ error: "unauthorized" }, { status: 401 }) };
    if (identity.email !== existing.meta.owner) {
      return { ok: false, response: json({ error: "not found" }, { status: 404 }) };
    }
  }

  return { ok: true, meta: existing.meta, content: existing.content };
}

async function parseJsonBody<T>(request: Request): Promise<T | null> {
  try {
    return await request.json<T>();
  } catch {
    return null;
  }
}

async function handleApi(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  pathname: string
): Promise<Response> {
  const url = new URL(request.url);

  if (pathname === "/api/v1/artifacts" && request.method === "GET") {
    const identity = await requireAuth(request, env);
    if (!identity?.email) return json({ error: "unauthorized" }, { status: 403 });
    const artifacts = await listArtifacts(env.METADATA);
    return json({ artifacts: artifacts.filter((a) => a.owner === identity.email) });
  }

  if (pathname === "/api/v1/artifact" && request.method === "POST") {
    const identity = await requireAuth(request, env);
    if (!identity?.email) return json({ error: "unauthorized" }, { status: 403 });
    if (isRateLimited(identity.email)) return json({ error: "too many requests" }, { status: 429 });

    const body = await parseJsonBody<ArtifactWriteBody>(request);
    if (!body) return json({ error: "invalid JSON body" }, { status: 400 });
    if (typeof body.content !== "string" || !body.content) {
      return json({ error: "content is required" }, { status: 400 });
    }
    if (body.content.length > MAX_CONTENT_LENGTH) {
      return json({ error: "content too large" }, { status: 413 });
    }
    if (isBinaryContent(body.content)) {
      return json({ error: BINARY_REJECTED }, { status: 400 });
    }

    let id: string;
    if (body.slug !== undefined) {
      if (!SLUG_PATTERN.test(body.slug)) {
        return json({ error: "slug must match [a-z0-9_-] (1-64 chars)" }, { status: 400 });
      }
      if (await getArtifactMeta(env.METADATA, body.slug)) {
        return json({ error: "slug already in use" }, { status: 409 });
      }
      id = body.slug;
    } else {
      id = crypto.randomUUID();
    }
    const persist = body.persist ?? false;
    const mime = detectMime(body.content);
    const info = await extractInfo(mime, body.content);
    const meta: ArtifactMeta = {
      id,
      filename: clampFilename(body.filename, id),
      mime,
      visibility: body.visibility === "public" ? "public" : "private",
      persist,
      owner: identity.email,
      createdAt: new Date().toISOString(),
      expiresAt: expiresAtFor(persist),
      title: info.title,
      excerpt: info.excerpt,
    };
    await putArtifact(env.ARTIFACTS, env.METADATA, meta, body.content);
    return json({ artifact: meta, url: `${url.origin}/artifact/${id}` }, { status: 201 });
  }

  const artifactMatch = pathname.match(/^\/api\/v1\/artifact\/([\w-]+)$/);
  if (artifactMatch) {
    const id = artifactMatch[1];

    const identity = await requireAuth(request, env);
    if (!identity?.email) return json({ error: "unauthorized" }, { status: 403 });
    if ((request.method === "DELETE" || request.method === "PUT") && isRateLimited(identity.email)) {
      return json({ error: "too many requests" }, { status: 429 });
    }

    if (request.method === "DELETE") {
      const meta = await getArtifactMeta(env.METADATA, id);
      if (!meta) return json({ error: "not found" }, { status: 404 });
      if (meta.owner !== identity.email) return json({ error: "forbidden" }, { status: 403 });
      await deleteArtifact(env.ARTIFACTS, env.METADATA, id, meta.persist);
      purgeArtifactCaches(ctx, url.origin, id);
      return new Response(null, { status: 204 });
    }

    if (request.method === "PUT") {
      const existing = await getArtifact(env.ARTIFACTS, env.METADATA, id);
      if (!existing) return json({ error: "not found" }, { status: 404 });
      if (existing.meta.owner !== identity.email) return json({ error: "forbidden" }, { status: 403 });

      const body = await parseJsonBody<ArtifactWriteBody>(request);
      if (!body) return json({ error: "invalid JSON body" }, { status: 400 });
      if (typeof body.content === "string" && body.content.length > MAX_CONTENT_LENGTH) {
        return json({ error: "content too large" }, { status: 413 });
      }
      if (typeof body.content === "string" && isBinaryContent(body.content)) {
        return json({ error: BINARY_REJECTED }, { status: 400 });
      }

      const content = typeof body.content === "string" && body.content ? body.content : existing.content;
      const contentChanged = content !== existing.content;
      const persist = body.persist ?? existing.meta.persist;
      const visibility =
        body.visibility === "public" || body.visibility === "private"
          ? body.visibility
          : existing.meta.visibility;
      // An explicit mime in the request body is a manual override (e.g. the
      // auto-detector guessed wrong); otherwise re-detect only if the
      // content actually changed, else keep what's already stored.
      const mimeOverride = body.mime && VALID_MIMES.has(body.mime) ? body.mime : undefined;
      const mime = mimeOverride ?? (contentChanged ? detectMime(content) : existing.meta.mime);
      const info = contentChanged ? await extractInfo(mime, content) : null;
      const meta: ArtifactMeta = {
        ...existing.meta,
        filename: clampFilename(body.filename, existing.meta.filename),
        mime,
        visibility,
        persist,
        expiresAt: expiresAtFor(persist),
        ...(info ? { title: info.title, excerpt: info.excerpt } : {}),
      };
      await putArtifact(env.ARTIFACTS, env.METADATA, meta, content, existing.meta.persist);
      purgeArtifactCaches(ctx, url.origin, id);
      return json({ artifact: meta });
    }
  }

  return json({ error: "not found" }, { status: 404 });
}

// Served under /artifact/*, which Access leaves open at the edge (see
// infra/main.tf's "artifact_public" application) so external users can view
// a public artifact with no login. Private artifacts still require a valid
// identity, checked here by the Worker itself. Public reads are cached at
// the edge (Cache API) since the same shared link is often opened by many
// viewers; PUT/DELETE above explicitly purge this cache entry so an edit or
// delete can never keep serving stale content.
async function handleArtifactJson(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  id: string
): Promise<Response> {
  const cache = caches.default;
  const cacheKey = jsonCacheKey(new URL(request.url).origin, id);
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  const result = await resolveReadableArtifact(request, env, id);
  if (!result.ok) return result.response;

  if (result.meta.visibility === "private") {
    return json({ artifact: result.meta, content: result.content });
  }

  const response = json(
    { artifact: result.meta, content: result.content },
    { headers: { "cache-control": "public, max-age=60, s-maxage=31536000" } }
  );
  ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

// Same visibility/BOLA rules as handleArtifactJson above, but returns the
// artifact's body as-is (no JSON envelope) for consumers that want the
// content directly - e.g. `curl`, piping into another tool, or embedding.
// Reachable at two aliased paths (see the fetch handler below).
async function handleArtifactRawText(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  id: string
): Promise<Response> {
  const cache = caches.default;
  const cacheKey = rawTextCacheKey(new URL(request.url).origin, id);
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  const result = await resolveReadableArtifact(request, env, id);
  if (!result.ok) return result.response;

  const contentType = RAW_TEXT_CONTENT_TYPES[result.meta.mime];

  if (result.meta.visibility === "private") {
    return new Response(result.content, {
      headers: { "content-type": contentType, ...RAW_SAFETY_HEADERS, ...NO_STORE },
    });
  }

  const response = new Response(result.content, {
    headers: {
      "content-type": contentType,
      ...RAW_SAFETY_HEADERS,
      "cache-control": "public, max-age=60, s-maxage=31536000",
    },
  });
  ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

// A missing hashed file under /assets/* is not a navigation. With
// not_found_handling = single-page-application the asset binding answers
// that URL with index.html, and public/_headers then stamps
// `Cache-Control: immutable` on every /assets/* response, so the browser
// would keep the HTML forever under the CSS or JS URL. run_worker_first
// sends these requests here first. A real file is returned unchanged.
function isAssetSpaFallback(response: Response): boolean {
  if (response.status === 404) return true;
  const contentType = response.headers.get("content-type") ?? "";
  return contentType.trim().toLowerCase().startsWith("text/html");
}

async function fetchHashedAsset(request: Request, env: Env): Promise<Response> {
  const asset = await env.ASSETS.fetch(request);
  if (!isAssetSpaFallback(asset)) return asset;
  await asset.body?.cancel();
  return new Response("Not Found", {
    status: 404,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // run_worker_first is an allowlist (wrangler.jsonc, wrangler.test.jsonc,
    // infra/main.tf): "/", "/index.html", "/api/*", "/artifact/*", "/assets/*".
    // Anything else is asset-first and never reaches this handler: a real
    // file is served as-is, and a miss is index.html.
    // /artifact/raw/<id> and /artifact/<id>/raw are aliases for the same
    // plain-text response; /artifact/<id>/json is the JSON envelope.
    // GET /artifact/<id> (no /json or /raw) matches none of the branches
    // below and falls through to env.ASSETS.fetch, the SPA document.
    const rawTextMatch =
      url.pathname.match(/^\/artifact\/raw\/([\w-]+)$/) ?? url.pathname.match(/^\/artifact\/([\w-]+)\/raw$/);
    if (rawTextMatch) {
      return handleArtifactRawText(request, env, ctx, rawTextMatch[1]);
    }

    const jsonMatch = url.pathname.match(/^\/artifact\/([\w-]+)\/json$/);
    if (jsonMatch) {
      return handleArtifactJson(request, env, ctx, jsonMatch[1]);
    }

    if (url.pathname.startsWith("/api/v1/")) {
      return handleApi(request, env, ctx, url.pathname);
    }

    if (url.pathname === "/" || url.pathname === "/index.html") {
      const identity = await requireAuth(request, env);
      if (!identity) return json({ error: "unauthorized" }, { status: 403 });
    }

    if (url.pathname.startsWith("/assets/")) {
      return fetchHashedAsset(request, env);
    }

    return env.ASSETS.fetch(request);
  },

  // Non-persisted artifacts are cleaned up natively (KV expirationTtl + an
  // R2 lifecycle rule on the "ephemeral/" prefix, see infra/main.tf), so
  // this only needs to be a bounded safety-net sweep, not an exhaustive
  // full-namespace scan.
  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    const artifacts = await listArtifacts(env.METADATA);
    const now = Date.now();
    for (const artifact of artifacts) {
      if (!artifact.persist && artifact.expiresAt && new Date(artifact.expiresAt).getTime() < now) {
        await deleteArtifact(env.ARTIFACTS, env.METADATA, artifact.id, false);
      }
    }
  },
} satisfies ExportedHandler<Env>;
