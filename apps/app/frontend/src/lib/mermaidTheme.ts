/**
 * Nord palettes for Mermaid, paired with the markdown viewer's --md-* tokens
 * in styles.css. Every text color is chosen against the fill it sits on
 * (node, cluster, edge label, actor, note, plate) so a label never inherits
 * the page foreground onto a light shape.
 *
 * The same hexes are copied onto --md-mermaid-* in styles.css.
 */

export const MERMAID_SOURCE_ATTR = "data-mermaid-source";

export type MermaidScheme = "light" | "dark";

export interface MermaidPalette {
  background: string;
  textColor: string;
  primaryColor: string;
  primaryTextColor: string;
  primaryBorderColor: string;
  secondaryColor: string;
  secondaryTextColor: string;
  secondaryBorderColor: string;
  tertiaryColor: string;
  tertiaryTextColor: string;
  tertiaryBorderColor: string;
  lineColor: string;
  arrowheadColor: string;
  titleColor: string;
  nodeTextColor: string;
  mainBkg: string;
  nodeBkg: string;
  nodeBorder: string;
  clusterBkg: string;
  clusterBorder: string;
  edgeLabelBackground: string;
  defaultLinkColor: string;
  actorBkg: string;
  actorBorder: string;
  actorTextColor: string;
  actorLineColor: string;
  signalColor: string;
  signalTextColor: string;
  labelBoxBkgColor: string;
  labelBoxBorderColor: string;
  labelTextColor: string;
  loopTextColor: string;
  noteBkgColor: string;
  noteTextColor: string;
  noteBorderColor: string;
  activationBkgColor: string;
  activationBorderColor: string;
  sequenceNumberColor: string;
}

/** Light card: white plate, frost nodes, polar-night ink. Matches the current figure. */
export const MERMAID_LIGHT: MermaidPalette = {
  background: "#ffffff",
  textColor: "#2e3440",
  primaryColor: "#88c0d0",
  primaryTextColor: "#2e3440",
  primaryBorderColor: "#4c566a",
  secondaryColor: "#d8dee9",
  secondaryTextColor: "#2e3440",
  secondaryBorderColor: "#4c566a",
  tertiaryColor: "#eceff4",
  tertiaryTextColor: "#2e3440",
  tertiaryBorderColor: "#4c566a",
  lineColor: "#4c566a",
  arrowheadColor: "#4c566a",
  titleColor: "#2e3440",
  nodeTextColor: "#2e3440",
  mainBkg: "#88c0d0",
  nodeBkg: "#88c0d0",
  nodeBorder: "#4c566a",
  clusterBkg: "#eceff4",
  clusterBorder: "#d8dee9",
  edgeLabelBackground: "#d8dee9",
  defaultLinkColor: "#4c566a",
  actorBkg: "#88c0d0",
  actorBorder: "#4c566a",
  actorTextColor: "#2e3440",
  actorLineColor: "#4c566a",
  signalColor: "#4c566a",
  signalTextColor: "#2e3440",
  labelBoxBkgColor: "#eceff4",
  labelBoxBorderColor: "#4c566a",
  labelTextColor: "#2e3440",
  loopTextColor: "#2e3440",
  noteBkgColor: "#fff5ad",
  noteTextColor: "#2e3440",
  noteBorderColor: "#e6c35c",
  activationBkgColor: "#d8dee9",
  activationBorderColor: "#4c566a",
  sequenceNumberColor: "#ffffff",
};

/**
 * Night plate on the Nord page ground, frost borders, snow ink.
 * Notes stay on the same yellow sticker as light mode so the text can stay
 * polar night in both schemes.
 */
export const MERMAID_DARK: MermaidPalette = {
  background: "#2e3440",
  textColor: "#eceff4",
  primaryColor: "#4c566a",
  primaryTextColor: "#eceff4",
  primaryBorderColor: "#88c0d0",
  secondaryColor: "#3b4252",
  secondaryTextColor: "#eceff4",
  secondaryBorderColor: "#88c0d0",
  tertiaryColor: "#3b4252",
  tertiaryTextColor: "#eceff4",
  tertiaryBorderColor: "#88c0d0",
  lineColor: "#d8dee9",
  arrowheadColor: "#d8dee9",
  titleColor: "#eceff4",
  nodeTextColor: "#eceff4",
  mainBkg: "#4c566a",
  nodeBkg: "#4c566a",
  nodeBorder: "#88c0d0",
  clusterBkg: "#3b4252",
  clusterBorder: "#88c0d0",
  edgeLabelBackground: "#3b4252",
  defaultLinkColor: "#d8dee9",
  actorBkg: "#4c566a",
  actorBorder: "#88c0d0",
  actorTextColor: "#eceff4",
  actorLineColor: "#d8dee9",
  signalColor: "#d8dee9",
  signalTextColor: "#eceff4",
  labelBoxBkgColor: "#3b4252",
  labelBoxBorderColor: "#88c0d0",
  labelTextColor: "#eceff4",
  loopTextColor: "#eceff4",
  noteBkgColor: "#fff5ad",
  noteTextColor: "#2e3440",
  noteBorderColor: "#e6c35c",
  activationBkgColor: "#5e81ac",
  activationBorderColor: "#88c0d0",
  sequenceNumberColor: "#2e3440",
};

const FONT =
  '"Inter Variable", Inter, "Noto Sans JP Variable", "Noto Sans JP", sans-serif';

export function mermaidPalette(scheme: MermaidScheme): MermaidPalette {
  return scheme === "dark" ? MERMAID_DARK : MERMAID_LIGHT;
}

export function readPreferredMermaidScheme(isDark?: boolean): MermaidScheme {
  const dark =
    isDark ??
    (typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches);
  return dark ? "dark" : "light";
}

export function mermaidConfigFor(scheme: MermaidScheme) {
  return {
    startOnLoad: false,
    // "base" does not flip darkMode, so the values below are used as given
    // instead of being lightened or inverted again.
    theme: "base" as const,
    securityLevel: "strict" as const,
    htmlLabels: true,
    fontFamily: FONT,
    themeVariables: {
      ...mermaidPalette(scheme),
      fontFamily: FONT,
      fontSize: "16px",
      darkMode: false,
      useGradient: false,
      dropShadow: "none",
    },
  };
}

export interface MermaidSourceHost {
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  textContent: string | null;
}

/** Keeps the fence body after the placeholder's text is replaced by SVG. */
export function rememberMermaidSource(block: MermaidSourceHost): string {
  const stored = block.getAttribute(MERMAID_SOURCE_ATTR);
  if (stored !== null) return stored;
  const source = block.textContent ?? "";
  block.setAttribute(MERMAID_SOURCE_ATTR, source);
  return source;
}

export function watchMermaidColorScheme(
  onChange: () => void,
  matchMediaImpl: (query: string) => MediaQueryList = (query) => window.matchMedia(query),
): () => void {
  const mq = matchMediaImpl("(prefers-color-scheme: dark)");
  const listener = () => onChange();
  mq.addEventListener("change", listener);
  return () => mq.removeEventListener("change", listener);
}
