import type { TagOptions } from "@libraz/suzume";
import type { ArtifactMime } from "./mime";
import { getSuzume } from "./suzume";

// Measured in the vitest Workers pool (workerd), warm generateTags, roughly
// linear: ~30ms CPU per 1,000 characters (1k ≈ 60ms, 8k ≈ 310ms, 32k ≈ 1.0s,
// 100k ≈ 3.1s), plus ~25ms to instantiate the module on a cold isolate.
// 8,000 characters keeps a title pass around a third of a second instead of
// letting a 10MB upload spend minutes in the tokenizer.
export const MAX_ANALYZED_CHARS = 8_000;

const BODY_WEIGHT = 1;
// h1 is the heaviest. Index 0 is unused; index is the heading level.
const HEADING_WEIGHT = [0, 6, 5, 4, 3, 2, 1];

// Suzume's NOUN filter already drops particles, auxiliaries, and (with the
// defaults below) formal nouns, low-info nouns, and hiragana-only bases.
// What still comes through as NOUN are generic kanji that are not the topic.
const GENERIC_NOUNS = new Set([
  "非常",
  "結構",
  "全然",
  "一番",
  "今回",
  "場合",
  "必要",
  "自分",
  "方法",
  "可能",
  "以下",
  "以上",
  "一般",
  "基本",
  "現在",
  "最近",
  "自体",
  "全体",
  "部分",
]);

// The Japanese dictionary tags every Latin word as NOUN, including function
// words. Drop those. Content words (fox, database, parser) stay.
const ENGLISH_STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "but",
  "if",
  "then",
  "else",
  "of",
  "to",
  "in",
  "on",
  "for",
  "with",
  "at",
  "by",
  "from",
  "as",
  "into",
  "over",
  "under",
  "about",
  "after",
  "before",
  "between",
  "through",
  "during",
  "above",
  "below",
  "against",
  "without",
  "within",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "am",
  "do",
  "does",
  "did",
  "not",
  "no",
  "nor",
  "so",
  "than",
  "too",
  "very",
  "just",
  "also",
  "can",
  "will",
  "shall",
  "may",
  "it",
  "its",
  "this",
  "that",
  "these",
  "those",
  "there",
  "here",
  "they",
  "them",
  "their",
  "we",
  "our",
  "you",
  "your",
  "he",
  "she",
  "his",
  "her",
  "who",
  "what",
  "which",
  "when",
  "where",
  "how",
  "why",
  "all",
  "each",
  "both",
  "few",
  "more",
  "most",
  "other",
  "some",
  "any",
  "such",
  "only",
  "own",
  "same",
  "up",
  "down",
  "out",
  "off",
  "again",
]);

const TAG_OPTIONS = {
  posFilter: "NOUN",
  maxTags: 0,
  minLength: 1,
  useBaseForm: true,
  excludeBasic: true,
  excludeParticles: true,
  excludeAuxiliaries: true,
  excludeFormalNouns: true,
  excludeLowInfo: true,
  removeDuplicates: false,
} as const satisfies TagOptions;

interface Section {
  weight: number;
  text: string;
}

const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING_RE = /^ {0,3}(#{1,6})\s+(.*)$/;
const INDENTED_CODE_RE = /^(?: {4,}|\t)(?!(?:[-*+]|\d+\.)\s)/;

function stripMarkdownInline(line: string): string {
  return line
    .replace(/`[^`\n]*`/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)\s]*\)/g, "$1")
    .replace(/<https?:\/\/[^>\s]+>/gi, " ")
    .replace(/https?:\/\/\S+/gi, " ");
}

/** Markdown sections in document order. Code, inline code, and URL targets are omitted. */
export function splitMarkdownSections(content: string): Section[] {
  const lines = content.replace(FRONTMATTER_RE, "").split(/\r?\n/);
  const sections: Section[] = [];
  let body: string[] = [];
  let fence: string | null = null;
  let inIndentedCode = false;

  const flush = () => {
    const text = body.join(" ").trim();
    body = [];
    if (text) sections.push({ weight: BODY_WEIGHT, text });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (fence) {
      const close = line.match(FENCE_RE);
      if (close && close[1]?.[0] === fence[0] && close[1].length >= fence.length) fence = null;
      continue;
    }
    const open = line.match(FENCE_RE);
    if (open?.[1]) {
      flush();
      fence = open[1];
      inIndentedCode = false;
      continue;
    }
    if (INDENTED_CODE_RE.test(line)) {
      const prevBlank = i === 0 || (lines[i - 1] ?? "").trim() === "";
      if (inIndentedCode || prevBlank) {
        flush();
        inIndentedCode = true;
        continue;
      }
    } else {
      inIndentedCode = false;
    }
    if (!line.trim()) {
      inIndentedCode = false;
      continue;
    }
    const heading = line.match(HEADING_RE);
    if (heading?.[1] && heading[2] !== undefined) {
      flush();
      const text = stripMarkdownInline(heading[2]).trim();
      if (text) sections.push({ weight: HEADING_WEIGHT[heading[1].length] ?? BODY_WEIGHT, text });
      continue;
    }
    body.push(stripMarkdownInline(line));
  }
  flush();
  return sections;
}

/** HTML sections in document order: each heading, then each paragraph. script/style are skipped. */
export async function splitHtmlSections(html: string): Promise<Section[]> {
  const sections: Section[] = [];
  let skipDepth = 0;
  let current: { weight: number; parts: string[] } | null = null;

  const close = () => {
    if (!current) return;
    const weight = current.weight;
    const text = current.parts.join("").replace(/\s+/g, " ").trim();
    current = null;
    if (text) sections.push({ weight, text });
  };

  const capture = (weight: number) => ({
    element(el: { onEndTag(handler: () => void): void }) {
      if (skipDepth > 0) return;
      close();
      const bucket = { weight, parts: [] as string[] };
      current = bucket;
      el.onEndTag(() => {
        if (current === bucket) close();
      });
    },
    text(chunk: { text: string }) {
      if (skipDepth > 0 || current === null) return;
      current.parts.push(chunk.text);
    },
  });

  let rewriter = new HTMLRewriter().on("script, style", {
    element(el) {
      skipDepth++;
      el.onEndTag(() => {
        skipDepth--;
      });
    },
  });
  for (let level = 1; level <= 6; level++) {
    rewriter = rewriter.on(`h${level}`, capture(HEADING_WEIGHT[level] ?? BODY_WEIGHT));
  }
  rewriter = rewriter.on("p", capture(BODY_WEIGHT));
  await rewriter.transform(new Response(html)).text();
  close();
  return sections;
}

function normalizeTag(tag: string): string | undefined {
  const trimmed = tag.trim();
  if (!trimmed || GENERIC_NOUNS.has(trimmed) || /^\d+$/.test(trimmed)) return undefined;
  // Suzume does not lemmatize English, and it keeps the surface case.
  if (/^[\u0000-\u007f]+$/.test(trimmed)) {
    const lower = trimmed.toLowerCase();
    if (lower.length < 2 || ENGLISH_STOPWORDS.has(lower)) return undefined;
    return lower;
  }
  return trimmed;
}

/**
 * Top 3 nouns by weighted frequency. Ties break toward the earlier mention.
 * Fewer than 3 survivors yields undefined so the caller can keep the
 * filename / id fallback.
 */
export async function frequentNounTitle(mime: ArtifactMime, content: string): Promise<string | undefined> {
  const sections =
    mime === "html"
      ? await splitHtmlSections(content)
      : mime === "md"
        ? splitMarkdownSections(content)
        : [{ weight: BODY_WEIGHT, text: content.trim() }].filter((section) => section.text);

  const suzume = await getSuzume();
  const scores = new Map<string, { score: number; first: number }>();
  let seen = 0;
  let budget = MAX_ANALYZED_CHARS;

  for (const section of sections) {
    if (budget <= 0) break;
    const text = section.text.slice(0, budget);
    budget -= text.length;
    if (!text.trim()) continue;
    for (const tag of suzume.generateTags(text, TAG_OPTIONS)) {
      const key = normalizeTag(tag.tag);
      if (!key) continue;
      const row = scores.get(key);
      if (row) row.score += section.weight;
      else scores.set(key, { score: section.weight, first: seen });
      seen++;
    }
  }

  const ranked = [...scores.entries()].sort((a, b) => b[1].score - a[1].score || a[1].first - b[1].first);
  if (ranked.length < 3) return undefined;

  return ranked
    .slice(0, 3)
    .map(([word]) => word)
    .join(" ");
}
