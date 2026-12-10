import { describe, expect, it } from "vitest";
import { frequentNounTitle, MAX_ANALYZED_CHARS } from "../src/keywords";
import { extractInfo } from "../src/metadata";

describe("extractInfo keyword title", () => {
  it("keeps an existing markdown heading ahead of frequent nouns", async () => {
    const info = await extractInfo(
      "md",
      "# 見出しだけ\n\n公園で桜を見ました。公園の桜です。東京の公園です。\n"
    );
    expect(info.title).toBe("見出しだけ");
  });

  it("keeps an html title ahead of paragraph nouns", async () => {
    const info = await extractInfo(
      "html",
      "<html><head><title>件名</title></head><body><p>公園で桜を見ました。東京の公園の桜です。</p></body></html>"
    );
    expect(info.title).toBe("件名");
  });

  it("uses an html heading when there is no title element", async () => {
    const info = await extractInfo("html", "<html><body><h2>第二見出し</h2><p>公園で桜を見ました。</p></body></html>");
    expect(info.title).toBe("第二見出し");
  });

  it("titles a japanese markdown note from content nouns", async () => {
    const info = await extractInfo(
      "md",
      "会議の議事録です。議事録に決定事項を書きます。決定事項は来週の会議で確認します。\n"
    );
    expect(info.title).toBe("会議 議事録 決定事項");
  });

  it("titles a japanese markdown note about a model", async () => {
    const info = await extractInfo(
      "md",
      "機械学習のモデルを学習する。モデルの精度を評価する。データセットでモデルを比較する。モデルの精度はデータセットで決まる。\n"
    );
    expect(info.title).toBe("モデル 精度 データセット");
  });

  it("titles japanese plain text from content nouns", async () => {
    const info = await extractInfo(
      "txt",
      "東京都の公園で桜を見ました。桜の季節に公園へ行きます。東京の公園は桜が有名です。"
    );
    expect(info.title).toBe("公園 桜 東京都");
  });

  it("titles another japanese plain text note", async () => {
    const info = await extractInfo(
      "txt",
      "会議の議事録です。議事録に決定事項を書きます。決定事項は来週の会議で確認します。"
    );
    expect(info.title).toBe("会議 議事録 決定事項");
  });

  it("titles html from paragraph text only", async () => {
    const info = await extractInfo(
      "html",
      "<html><body><script>秘密用語 秘密用語 秘密用語</script><style>秘密用語</style><p>会議の議事録です。議事録に決定事項を書きます。</p><p>決定事項は来週の会議で確認します。</p></body></html>"
    );
    expect(info.title).toBe("会議 議事録 決定事項");
  });

  it("titles another html document from paragraphs", async () => {
    const info = await extractInfo(
      "html",
      "<html><body><p>公園で桜を見ました。</p><p>公園の桜です。</p><p>東京の公園です。</p></body></html>"
    );
    expect(info.title).toBe("公園 桜 東京");
  });

  it("titles english text and drops function words", async () => {
    const info = await extractInfo(
      "txt",
      "The database stores the cache. The cache misses. The database rebuilds the index. The index grows. The database logs the index."
    );
    expect(info.title).toBe("database index cache");
  });

  it("titles english markdown the same way", async () => {
    const info = await extractInfo(
      "md",
      "The database stores the cache. The cache misses. The database rebuilds the index. The index grows. The database logs the index.\n"
    );
    expect(info.title).toBe("database index cache");
  });

  it("breaks frequency ties by first appearance", async () => {
    const info = await extractInfo("txt", "beta alpha alpha beta gamma gamma");
    expect(info.title).toBe("beta alpha gamma");
  });

  it("returns no title when fewer than 3 nouns survive", async () => {
    expect((await extractInfo("txt", "桜が綺麗です")).title).toBeUndefined();
    expect((await extractInfo("txt", "猫と犬")).title).toBeUndefined();
    expect((await extractInfo("md", "one two\n")).title).toBeUndefined();
  });

  it("drops generic kanji even when they are more frequent", async () => {
    const info = await extractInfo(
      "txt",
      "一番。一番。一番。今回。今回。自分。自分。方法。方法。以下。以下。以上。以上。結構。結構。公園で桜を見ました。東京です。"
    );
    expect(info.title).toBe("公園 桜 東京");
  });

  it("weights an h1 above repeated body nouns", async () => {
    const title = await frequentNounTitle("md", "# 猫\n\n犬がいます。犬がいます。犬がいます。鳥がいます。\n");
    expect(title).toBe("猫 犬 鳥");
  });

  it("ignores fenced code, indented code, inline code, and link targets", async () => {
    const info = await extractInfo(
      "md",
      [
        "公園で桜を見ました。東京の公園の桜です。公園の東京です。",
        "詳細は[公園](https://example.com/秘密用語)と `秘密用語` です。",
        "",
        "```",
        "秘密用語",
        "秘密用語",
        "```",
        "",
        "    秘密用語",
        "    秘密用語",
        "",
      ].join("\n")
    );
    expect(info.title).toBe("公園 桜 東京");
  });

  it("does not read nouns past the analysis cap", async () => {
    const sentence = "公園で桜を見ました。東京の公園です。";
    const head = sentence.repeat(Math.ceil(MAX_ANALYZED_CHARS / sentence.length)).slice(0, MAX_ANALYZED_CHARS);
    const started = performance.now();
    const info = await extractInfo("txt", `${head}${"超固有名詞".repeat(40)}`);
    const ms = performance.now() - started;
    console.log(JSON.stringify({ cappedChars: MAX_ANALYZED_CHARS, ms: Math.round(ms), title: info.title }));
    expect(info.title).toBe("公園 桜 東京");
    expect(ms).toBeLessThan(3_000);
  });

  it("logs cold and warm tokenizer time", async () => {
    const sample = "公園で桜を見ました。東京の公園の桜です。";
    const coldStart = performance.now();
    await extractInfo("txt", sample);
    const coldMs = performance.now() - coldStart;
    const warmStart = performance.now();
    await extractInfo("txt", sample);
    const warmMs = performance.now() - warmStart;
    console.log(JSON.stringify({ coldMs: Math.round(coldMs), warmMs: Math.round(warmMs) }));
    expect(warmMs).toBeLessThan(1_000);
  });
});
