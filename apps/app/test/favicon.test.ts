import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

const ORIGIN = "https://poit.example.com";

// Requests are unauthenticated on purpose. Only "/" and "/index.html" go
// through requireAuth; icon paths must reach the assets binding instead of
// that 403, and must not be rewritten into the SPA's HTML.
async function getIcon(path: string): Promise<{ contentType: string | null; body: Uint8Array; status: number }> {
  const request = new Request(`${ORIGIN}${path}`);
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return {
    status: response.status,
    contentType: response.headers.get("content-type"),
    body: new Uint8Array(await response.arrayBuffer()),
  };
}

function assertNotHtml(body: Uint8Array) {
  const head = new TextDecoder().decode(body.slice(0, 15)).toLowerCase();
  expect(head.startsWith("<!doctype")).toBe(false);
  expect(head.startsWith("<html")).toBe(false);
}

function pngSize(body: Uint8Array): { width: number; height: number } {
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  // 8-byte signature, 4-byte length, 4-byte "IHDR", then width and height.
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

function icoSizes(body: Uint8Array): number[] {
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  expect(view.getUint16(0, true)).toBe(0);
  expect(view.getUint16(2, true)).toBe(1);
  const count = view.getUint16(4, true);
  const sizes: number[] = [];
  for (let i = 0; i < count; i++) {
    const width = body[6 + i * 16];
    sizes.push(width === 0 ? 256 : width);
  }
  return sizes.sort((a, b) => a - b);
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

describe("SPA favicon assets", () => {
  it("serves /favicon.ico as image/x-icon with 16, 32, and 48", async () => {
    const icon = await getIcon("/favicon.ico");

    expect(icon.status).toBe(200);
    expect(icon.contentType).toBe("image/x-icon");
    expect(icon.body.byteLength).toBeGreaterThan(32);
    assertNotHtml(icon.body);
    expect(icoSizes(icon.body)).toEqual([16, 32, 48]);
    // PNG-compressed frames keep the source alpha; a BMP icon would not embed this.
    const hasPngFrame = icon.body.some((_, i) => PNG_SIGNATURE.every((byte, j) => icon.body[i + j] === byte));
    expect(hasPngFrame).toBe(true);
  });

  it.each([
    ["/favicon-32x32.png", 32, 32],
    ["/apple-touch-icon.png", 180, 180],
  ])("serves %s as image/png (%ix%i)", async (path, width, height) => {
    const icon = await getIcon(path);

    expect(icon.status).toBe(200);
    expect(icon.contentType).toBe("image/png");
    expect(icon.body.byteLength).toBeGreaterThan(32);
    assertNotHtml(icon.body);
    expect(Array.from(icon.body.slice(0, 8))).toEqual(PNG_SIGNATURE);
    expect(pngSize(icon.body)).toEqual({ width, height });
  });
});
