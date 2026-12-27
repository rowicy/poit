import { describe, expect, it, vi } from "vitest";

vi.mock("../src/keywords", () => ({
  frequentNounTitle: vi.fn(async () => {
    throw new Error("suzume unavailable");
  }),
}));

import { extractInfo } from "../src/metadata";

describe("extractInfo keyword fallback", () => {
  it("returns excerpt and no title when frequent-noun generation throws", async () => {
    const info = await extractInfo(
      "md",
      "会議の議事録です。議事録に決定事項を書きます。決定事項は来週の会議で確認します。\n"
    );
    expect(info.title).toBeUndefined();
    expect(info.excerpt).toContain("会議の議事録です");
  });
});
