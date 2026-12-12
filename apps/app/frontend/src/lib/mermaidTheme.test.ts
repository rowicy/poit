import { describe, expect, it } from "vitest";
import {
  MERMAID_DARK,
  MERMAID_LIGHT,
  rememberMermaidSource,
  mermaidConfigFor,
  mermaidPalette,
  readPreferredMermaidScheme,
  type MermaidPalette,
  type MermaidSourceHost,
} from "./mermaidTheme";

function luminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  const channels = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((value) => {
    const s = value / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrast(a: string, b: string): number {
  const l1 = luminance(a);
  const l2 = luminance(b);
  const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

const PAIRS: Array<[keyof MermaidPalette, keyof MermaidPalette, string]> = [
  ["nodeTextColor", "mainBkg", "node label on node fill"],
  ["titleColor", "clusterBkg", "subgraph title on cluster"],
  ["textColor", "edgeLabelBackground", "edge label"],
  ["textColor", "background", "text on the plate"],
  ["actorTextColor", "actorBkg", "sequence actor"],
  ["signalTextColor", "background", "sequence message on the plate"],
  ["labelTextColor", "labelBoxBkgColor", "loop label"],
  ["noteTextColor", "noteBkgColor", "note"],
  ["lineColor", "background", "edge on the plate"],
];

describe("mermaidPalette", () => {
  it("stays on the light plate until the page background is actually dark", () => {
    expect(readPreferredMermaidScheme()).toBe("light");
    expect(readPreferredMermaidScheme("rgb(236, 239, 244)")).toBe("light");
    expect(readPreferredMermaidScheme("#ffffff")).toBe("light");
    expect(readPreferredMermaidScheme("rgba(0, 0, 0, 0)")).toBe("light");
    expect(readPreferredMermaidScheme("rgb(32, 35, 37)")).toBe("dark");
    expect(readPreferredMermaidScheme("#2e3440")).toBe("dark");
    expect(mermaidConfigFor("light").themeVariables.background).toBe(MERMAID_LIGHT.background);
    expect(mermaidConfigFor("light").themeVariables.darkMode).toBe(false);
    expect(mermaidConfigFor("dark").themeVariables.background).toBe(MERMAID_DARK.background);
    expect(mermaidConfigFor("dark").themeVariables.darkMode).toBe(false);
    expect(mermaidPalette("light").textColor).toBe("#2e3440");
    expect(mermaidPalette("dark").textColor).toBe("#eceff4");
    expect(mermaidPalette("light").background).not.toBe(mermaidPalette("dark").background);
  });

  it.each(["light", "dark"] as const)("keeps %s text/fill pairs at WCAG AA", (scheme) => {
    const palette = mermaidPalette(scheme);
    for (const [ink, fill, label] of PAIRS) {
      expect(contrast(palette[ink], palette[fill]), label).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("does not ask Mermaid to invert the palette a second time", () => {
    const config = mermaidConfigFor("dark");
    expect(config.theme).toBe("base");
    expect(config.themeVariables.darkMode).toBe(false);
    expect(config.securityLevel).toBe("strict");
    expect(config.startOnLoad).toBe(false);
    expect(config.htmlLabels).toBe(true);
    expect(config.themeVariables.mainBkg).toBe(MERMAID_DARK.mainBkg);
    expect(config.themeVariables.mainBkg).not.toBe(MERMAID_LIGHT.mainBkg);
  });
});

describe("rememberMermaidSource", () => {
  it("keeps the fence body after the placeholder text is replaced", () => {
    const attrs: Record<string, string> = {};
    const block: MermaidSourceHost = {
      textContent: "flowchart TD\n  A-->B",
      getAttribute: (name) => (name in attrs ? attrs[name] : null),
      setAttribute: (name, value) => {
        attrs[name] = value;
      },
    };
    expect(rememberMermaidSource(block)).toBe("flowchart TD\n  A-->B");
    block.textContent = "入力 処理";
    expect(rememberMermaidSource(block)).toBe("flowchart TD\n  A-->B");
  });
});
