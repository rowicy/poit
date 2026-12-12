import MarkdownItFactory, { type MarkdownIt, type Token } from "markdown-it";
import footnote from "markdown-it-footnote";
import taskLists from "markdown-it-task-lists";
import { highlightCode } from "./highlight";
import { applyMarkdownExtensions } from "./mdExtensions";

let md: MarkdownIt | null = null;

function createMarkdownIt(): MarkdownIt {
  const instance = new MarkdownItFactory({ html: false, linkify: true, breaks: false })
    .use(footnote)
    .use(taskLists, { enabled: true, label: true });

  applyMarkdownExtensions(instance);

  // Reject javascript:/data:/vbscript: schemes explicitly (markdown-it's
  // default validateLink already blocks most, this closes the rest).
  const defaultValidateLink = instance.validateLink.bind(instance);
  const dangerousSchemeRe = /^(javascript|data|vbscript):/i;
  instance.validateLink = (url: string) => {
    if (dangerousSchemeRe.test(url.trim())) return false;
    return defaultValidateLink(url);
  };

  // ```mermaid becomes a placeholder div for renderMermaidDiagrams() to
  // replace with an SVG after mount; everything else goes through
  // highlight.js, falling back to a plain <pre> for unknown languages.
  instance.renderer.rules.fence = (tokens, idx) => {
    const token = tokens[idx];
    const info = token.info ? instance.utils.unescapeAll(token.info).trim() : "";
    const lang = info.split(/\s+/)[0] ?? "";

    if (lang === "mermaid") {
      return `<div class="md-mermaid">${instance.utils.escapeHtml(token.content)}</div>\n`;
    }

    const highlighted = highlightCode(token.content, lang);
    if (highlighted !== null) {
      const langClass = lang ? ` language-${instance.utils.escapeHtml(lang)}` : "";
      return `<pre><code class="hljs${langClass}">${highlighted}</code></pre>\n`;
    }

    return `<pre><code>${instance.utils.escapeHtml(token.content)}</code></pre>\n`;
  };

  // Wrap tables so wide ones scroll horizontally instead of overflowing.
  const defaultTableOpen =
    instance.renderer.rules.table_open ??
    ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
  const defaultTableClose =
    instance.renderer.rules.table_close ??
    ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
  instance.renderer.rules.table_open = (tokens, idx, options, env, self) =>
    `<div class="md-table-wrap">${defaultTableOpen(tokens, idx, options, env, self)}`;
  instance.renderer.rules.table_close = (tokens, idx, options, env, self) =>
    `${defaultTableClose(tokens, idx, options, env, self)}</div>`;

  return instance;
}

function getMarkdownIt(): MarkdownIt {
  md ??= createMarkdownIt();
  return md;
}

const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;

/**
 * Strips a leading YAML frontmatter block. Needed before both rendering and
 * hr-based slide splitting - markdown-it has no notion of frontmatter, so
 * without this its own delimiters parse as two spurious `hr` tokens.
 */
export function stripFrontmatter(raw: string): string {
  return raw.replace(FRONTMATTER_RE, "");
}

export function renderMarkdown(raw: string): string {
  return getMarkdownIt().render(stripFrontmatter(raw));
}

export interface FrontmatterProperty {
  key: string;
  values: string[];
}

function unquote(s: string): string {
  const trimmed = s.trim();
  if (trimmed.length >= 2 && /^(".*"|'.*')$/.test(trimmed)) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Parses a leading YAML frontmatter block into key/value(s) pairs for
 * display as document properties. Not a general YAML parser - only handles
 * the shapes frontmatter actually uses: a scalar, an inline `[a, b]` list,
 * or a block list of `- item` lines under a bare `key:`.
 */
export function parseFrontmatter(raw: string): FrontmatterProperty[] {
  const match = raw.match(FRONTMATTER_RE);
  if (!match) return [];
  const body = match[0].replace(/^---\r?\n/, "").replace(/\r?\n?---\r?\n?$/, "");

  const properties: FrontmatterProperty[] = [];
  let current: FrontmatterProperty | null = null;

  for (const line of body.split(/\r?\n/)) {
    const listItem = line.match(/^\s+-\s*(.+)$/);
    if (listItem && current) {
      current.values.push(unquote(listItem[1]));
      continue;
    }

    const kv = line.match(/^([^\s:][^:]*):\s*(.*)$/);
    if (!kv) continue;
    const [, key, rest] = kv;
    current = { key: key.trim(), values: [] };
    properties.push(current);

    const value = rest.trim();
    if (value === "") continue; // block list follows on subsequent lines
    if (value.startsWith("[") && value.endsWith("]")) {
      const inner = value.slice(1, -1).trim();
      if (inner) current.values = inner.split(",").map(unquote).map((v) => v.trim());
      continue;
    }
    current.values = [unquote(value)];
  }

  return properties.filter((p) => p.values.length > 0);
}

export interface HeadingInfo {
  level: number;
  text: string;
  slideIndex: number;
}

export interface MarkdownStructure {
  slideTexts: string[];
  headings: HeadingInfo[];
}

function plainText(token: Token): string {
  if (!token.children) return token.content;
  return token.children
    .filter((c) => c.type === "text" || c.type === "code_inline")
    .map((c) => c.content)
    .join("");
}

/**
 * Slides are separated by a markdown thematic break (`---` / `***` / `___`
 * alone on a line). Splitting on the real parser's `hr` tokens - rather than
 * a raw-text regex - means a `---` inside a fenced code block, or a table's
 * `|---|` header separator, is never mistaken for a slide boundary, and a
 * leading YAML frontmatter block (also `---`-delimited) doesn't produce a
 * spurious extra slide.
 */
export function parseMarkdownStructure(raw: string): MarkdownStructure {
  const body = stripFrontmatter(raw);
  const tokens = getMarkdownIt().parse(body, {});
  const lines = body.split(/\r?\n/);

  const hrLines = tokens.filter((t) => t.type === "hr" && t.map).map((t) => t.map![0]);

  const slideTexts: string[] = [];
  {
    let start = 0;
    for (const line of hrLines) {
      slideTexts.push(lines.slice(start, line).join("\n"));
      start = line + 1;
    }
    slideTexts.push(lines.slice(start).join("\n"));
  }

  function slideIndexForLine(line: number): number {
    let idx = 0;
    for (const hrLine of hrLines) {
      if (line < hrLine) return idx;
      idx += 1;
    }
    return idx;
  }

  const headings: HeadingInfo[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type !== "heading_open" || !token.map) continue;
    const inline = tokens[i + 1];
    headings.push({
      level: Number(token.tag.slice(1)),
      text: inline ? plainText(inline) : "",
      slideIndex: slideIndexForLine(token.map[0]),
    });
  }

  return { slideTexts, headings };
}

export function containsMermaid(raw: string): boolean {
  return /^ {0,3}`{3,}\s*mermaid\b/m.test(raw);
}

const MERMAID_SOURCE = "data-mermaid-source";
let mermaidRenderGeneration = 0;

function channelLuminance(value: number): number {
  const s = value / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

/** True when an extension has actually darkened the plate. OS dark mode does not. */
function backgroundIsDark(node: Element): boolean {
  const match = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?/i.exec(
    getComputedStyle(node).backgroundColor,
  );
  if (!match || (match[4] != null && !(Number(match[4]) > 0))) return false;
  const luminance =
    0.2126 * channelLuminance(Number(match[1])) +
    0.7152 * channelLuminance(Number(match[2])) +
    0.0722 * channelLuminance(Number(match[3]));
  return luminance < 0.4;
}

function mermaidSource(block: HTMLElement): string {
  const stored = block.getAttribute(MERMAID_SOURCE);
  if (stored !== null) return stored;
  const source = block.textContent ?? "";
  block.setAttribute(MERMAID_SOURCE, source);
  return source;
}

/** Redraws when Dark Reader (not the OS theme) flips the markdown plate. */
export function watchMermaidTone(plate: Element, onChange: () => void): () => void {
  let dark = backgroundIsDark(plate);
  const check = () => {
    requestAnimationFrame(() => {
      const next = backgroundIsDark(plate);
      if (next === dark) return;
      dark = next;
      onChange();
    });
  };
  const observer = new MutationObserver(check);
  observer.observe(document.documentElement, { attributes: true });
  if (document.head) observer.observe(document.head, { childList: true });
  return () => observer.disconnect();
}

function svgHeight(svg: string): number | null {
  const height = /\sheight="([\d.]+)"/.exec(svg);
  if (height) return Number(height[1]);
  const box = /viewBox="-?[\d.]+ -?[\d.]+ [\d.]+ ([\d.]+)"/.exec(svg);
  return box ? Number(box[1]) : null;
}

/**
 * Dark Reader flattens SVG fill and text to the same lightness, and Chrome
 * auto-dark drops sequence text without the shape behind it. This frame keeps
 * the theme the SVG was drawn with. The page outside the frame stays open.
 */
function mountMermaid(block: HTMLElement, svg: string, theme: "default" | "dark"): void {
  const dark = theme === "dark";
  const scheme = dark ? "only dark" : "only light";
  const bg = dark ? "#333333" : "#ffffff";
  const fg = dark ? "#ffffff" : "#333333";
  const height = svgHeight(svg);
  const iframe = document.createElement("iframe");
  iframe.className = "md-mermaid-frame";
  iframe.title = "図";
  iframe.setAttribute("sandbox", "allow-same-origin");
  iframe.setAttribute("scrolling", "no");
  iframe.style.colorScheme = scheme;
  if (height) iframe.style.height = `${Math.ceil(height)}px`;
  iframe.srcdoc =
    `<!doctype html><html><head><meta charset="utf-8">` +
    `<meta name="color-scheme" content="${scheme}"><meta name="darkreader-lock">` +
    `<style>html,body{margin:0;background:${bg};color:${fg};color-scheme:${scheme}}` +
    `body{display:flex;justify-content:center}svg{max-width:100%;height:auto}` +
    (dark ? ".note{fill:#fff5ad !important}.noteText,.noteText tspan{fill:#333333 !important}" : "") +
    `</style>` +
    `</head><body>${svg}</body></html>`;
  iframe.addEventListener("load", () => {
    const next = iframe.contentDocument?.body?.scrollHeight;
    if (next) iframe.style.height = `${next}px`;
  });
  block.replaceChildren(iframe);
}

/** Built-in `default` on a light plate, built-in `dark` once the plate is dark. */
export async function renderMermaidDiagrams(root: HTMLElement): Promise<void> {
  const blocks = Array.from(root.querySelectorAll<HTMLElement>(".md-mermaid"));
  if (blocks.length === 0) return;

  const generation = ++mermaidRenderGeneration;
  const plate = root.closest(".md-viewer") ?? root;
  const theme = backgroundIsDark(plate) ? "dark" : "default";
  const { default: mermaid } = await import("mermaid");
  if (generation !== mermaidRenderGeneration) return;

  mermaid.initialize({
    startOnLoad: false,
    theme,
    securityLevel: "strict",
    htmlLabels: false,
  });

  let index = 0;
  for (const block of blocks) {
    if (generation !== mermaidRenderGeneration || !block.isConnected) return;
    const source = mermaidSource(block);
    if (!source.trim()) continue;

    const id = `md-mermaid-${theme}-${Date.now()}-${index}`;
    index += 1;
    block.classList.remove("md-mermaid-rendered", "md-mermaid-error");
    try {
      const { svg } = await mermaid.render(id, source);
      if (generation !== mermaidRenderGeneration || !block.isConnected) return;
      mountMermaid(block, svg, theme);
      block.classList.add("md-mermaid-rendered");
      block.dataset.mermaidTheme = theme;
    } catch (err) {
      if (generation !== mermaidRenderGeneration || !block.isConnected) return;
      block.textContent = `Mermaid の描画に失敗しました: ${(err as Error).message}`;
      block.classList.add("md-mermaid-error");
    }
  }
}
