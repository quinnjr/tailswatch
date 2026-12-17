#!/usr/bin/env node

/**
 * Build script for preparing theme files for distribution
 * Converts SCSS-style comments to valid CSS and outputs clean theme files
 * that downstream developers import alongside Tailwind CSS
 */

import { readdirSync, mkdirSync, existsSync, readFileSync, writeFileSync } from "fs";
import { join, basename } from "path";
import { pathToFileURL } from "url";

const SOURCE_DIR = "src/themes";
const OUTPUT_DIR = "dist/themes";

/**
 * Convert SCSS-style syntax to valid CSS
 * - Converts // comments to CSS comments or removes them
 * - Removes @use statements for local files (normalizeTheme drops the rest)
 */
export function preprocessScss(content) {
  // Remove @use statements that reference local files (not tailwindcss)
  content = content.replace(/@use\s+["'][^"']*(?:variables|mixins)[^"']*["'].*?;?\n?/g, '');

  // Convert section header comments to CSS block comments
  content = content.replace(/^\s*\/\/\s*={3,}.*$/gm, (match) => {
    const text = match.replace(/^\s*\/\/\s*/, '').trim();
    return `/* ${text} */`;
  });

  // Convert meaningful single-line comments to CSS comments
  content = content.replace(/^\s*\/\/\s*-{3,}.*$/gm, ''); // Remove divider lines
  content = content.replace(/^\s*\/\/\s*(.+)$/gm, (match, p1) => {
    // Keep meaningful comments, convert to CSS style
    if (p1.trim()) {
      return `/* ${p1.trim()} */`;
    }
    return '';
  });

  // Remove inline // comments (but be careful not to remove URLs)
  content = content.replace(/(?<!:)\/\/(?!\/)[^\n]*/g, '');

  // Clean up extra blank lines
  content = content.replace(/\n{3,}/g, '\n\n');

  return content.trim() + '\n';
}

/**
 * Finds the first top-level block whose header matches `header` (e.g. /:root\s*\{/).
 * Returns the header start, the body (between the braces) and the end index, or null.
 */
export function findBlock(content, header) {
  const match = header.exec(content);
  if (!match) {
    return null;
  }
  const start = match.index;
  const open = content.indexOf("{", start);
  let depth = 0;
  let i = open;
  do {
    if (content[i] === "{") {
      depth++;
    } else if (content[i] === "}") {
      depth--;
    }
    i++;
  } while (depth > 0 && i < content.length);
  return { start, end: i, body: content.slice(open + 1, i - 1) };
}

/** The custom properties declared in a block body, in order, comments ignored. */
export function customProperties(body) {
  const props = new Map();
  const clean = body.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const match of clean.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    props.set(match[1], match[2].trim());
  }
  return props;
}

/** `--x: var(--x)`: a cycle once Tailwind emits it under `:root, :host`. */
function isSelfReference(name, value) {
  return value.replace(/\s+/g, "") === `var(${name})`;
}

/**
 * Makes a theme safe and complete for Tailwind 4 consumers:
 * - drops `@use` lines (SCSS; meaningless in a .css file, consumers import tailwindcss first);
 * - keeps the literal `:root` token block, so the file also works as a plain stylesheet
 *   (dynamic <link> switching) and unlayered `:root` overrides keep winning;
 * - regenerates `@theme` from those tokens with literal values, so every token (all 50-950
 *   steps, surfaces, text, fonts, radii, shadows) gets utilities and Tailwind never emits a
 *   self-referential `--x: var(--x)` into `:root, :host` (invalid in shadow DOM and whenever
 *   the theme is imported into a cascade layer).
 */
export function normalizeTheme(content) {
  content = content.replace(/^@use\s+[^;\n]+;?[ \t]*\n?/gm, "");

  const root = findBlock(content, /^:root\s*\{/m);
  const theme = findBlock(content, /^@theme\b[^{]*\{/m);
  const tokens = root ? customProperties(root.body) : new Map();

  // Tokens only declared in `@theme` (with real values) move into the generated `:root`.
  const themeOnly = new Map();
  if (theme) {
    for (const [name, value] of customProperties(theme.body)) {
      if (!tokens.has(name) && !isSelfReference(name, value)) {
        themeOnly.set(name, value);
      }
    }
  }
  for (const [name, value] of themeOnly) {
    tokens.set(name, value);
  }
  for (const [name, value] of tokens) {
    if (isSelfReference(name, value)) {
      throw new Error(`${name} refers to itself in :root`);
    }
  }
  if (tokens.size === 0) {
    throw new Error("theme declares no tokens");
  }

  const lines = (props) => [...props].map(([name, value]) => `  ${name}: ${value};`).join("\n");
  const themeBlock =
    "/* Tailwind registration, generated from :root by scripts/build-themes.js */\n" +
    `@theme {\n${lines(tokens)}\n}`;

  if (theme) {
    content = content.slice(0, theme.start) + themeBlock + content.slice(theme.end);
  }
  if (!root) {
    const at = theme ? theme.start : 0;
    content = content.slice(0, at) + `:root {\n${lines(themeOnly)}\n}\n\n` + content.slice(at);
  } else if (themeOnly.size > 0) {
    const fresh = findBlock(content, /^:root\s*\{/m);
    const insert = fresh.end - 1;
    content = content.slice(0, insert) + `${lines(themeOnly)}\n` + content.slice(insert);
  }
  if (!theme) {
    content = content.trimEnd() + "\n\n" + themeBlock + "\n";
  }
  return content.replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

/* ---------- WCAG contrast for text tokens ---------- */

/** Text tokens that must reach AA (4.5:1) on every surface token of their theme. */
export const TEXT_TOKENS = ["--color-text", "--color-text-muted"];
export const SURFACE_TOKENS = [
  "--color-background",
  "--color-surface",
  "--color-surface-muted",
  "--color-surface-elevated",
];
export const MIN_CONTRAST = 4.5;

const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const linearToSrgb = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
const clamp01 = (x) => Math.min(1, Math.max(0, x));

function oklchToRgb(l, c, hDeg) {
  const h = (hDeg * Math.PI) / 180;
  const a = c * Math.cos(h);
  const b = c * Math.sin(h);
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
    -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
    -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
  ].map((v) => clamp01(linearToSrgb(v)));
}

function rgbToOklch([r, g, b]) {
  const [lr, lg, lb] = [r, g, b].map(srgbToLinear);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return [L, Math.hypot(A, B), ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360];
}

/** sRGB channels in 0..1 for an opaque hex, rgb() or oklch() color; null for anything else. */
export function parseColor(value) {
  const v = value.trim().toLowerCase();
  let m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(v);
  if (m) {
    const hex = m[1].length === 3 ? [...m[1]].map((c) => c + c).join("") : m[1];
    return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  }
  m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)\s*(?:[,/]\s*([\d.]+%?))?\s*\)$/.exec(v);
  if (m) {
    if (m[4] !== undefined && parseFloat(m[4]) < (m[4].endsWith("%") ? 100 : 1)) {
      return null; // translucent: its contrast depends on what is behind it
    }
    return [m[1], m[2], m[3]].map((n) => clamp01(parseFloat(n) / 255));
  }
  m = /^oklch\(\s*([\d.]+)(%?)\s+([\d.]+)\s+([\d.]+)(?:deg)?\s*\)$/.exec(v);
  if (m) {
    const l = parseFloat(m[1]) / (m[2] ? 100 : 1);
    return oklchToRgb(l, parseFloat(m[3]), parseFloat(m[4]));
  }
  return null;
}

export function relativeLuminance(rgb) {
  const [r, g, b] = rgb.map(srgbToLinear);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(a, b) {
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const toHex = (rgb) =>
  "#" + rgb.map((c) => Math.round(clamp01(c) * 255).toString(16).padStart(2, "0")).join("");

/**
 * Moves `text` (sRGB) along OKLCH lightness, keeping its hue and chroma, just far enough to reach
 * MIN_CONTRAST against every surface. Darkens on light surfaces, lightens on dark ones.
 */
export function ensureContrast(text, surfaces) {
  const passes = (rgb) => surfaces.every((s) => contrastRatio(rgb, s) >= MIN_CONTRAST);
  if (passes(text)) {
    return null;
  }
  const textLum = relativeLuminance(text);
  const lighterSurfaces = surfaces.filter((s) => relativeLuminance(s) > textLum).length;
  const darken = lighterSurfaces >= surfaces.length - lighterSurfaces;
  const [l, c, h] = rgbToOklch(text);
  for (let step = 1; step <= 1000; step++) {
    const nextL = darken ? l - step * 0.001 : l + step * 0.001;
    if (nextL < 0 || nextL > 1) {
      break;
    }
    // Round to hex before testing, so the value written out is the one that passes.
    const candidate = parseColor(toHex(oklchToRgb(nextL, c, h)));
    if (passes(candidate)) {
      return toHex(candidate);
    }
  }
  throw new Error("cannot reach WCAG AA for a text token: its surfaces disagree");
}

/** Rewrites text tokens that miss 4.5:1 on any surface of the theme, in :root and @theme. */
export function enforceTextContrast(content) {
  const root = findBlock(content, /^:root\s*\{/m);
  const tokens = customProperties(root.body);
  const surfaces = SURFACE_TOKENS.map((name) => tokens.get(name))
    .filter((value) => value !== undefined)
    .map(parseColor)
    .filter((rgb) => rgb !== null);
  if (surfaces.length === 0) {
    return content;
  }
  for (const name of TEXT_TOKENS) {
    const value = tokens.get(name);
    const rgb = value === undefined ? null : parseColor(value);
    if (rgb === null) {
      continue;
    }
    const fixed = ensureContrast(rgb, surfaces);
    if (fixed === null) {
      continue;
    }
    const declaration = new RegExp(`(?<![\\w-])(${name}\\s*:\\s*)[^;]+;`, "g");
    let first = true;
    content = content.replace(declaration, (_match, head) => {
      const note = first ? ` /* ${value} adjusted to reach WCAG AA (4.5:1) on this theme's surfaces */` : "";
      first = false;
      return `${head}${fixed};${note}`;
    });
  }
  return content;
}

/** Builds every theme in `sourceDir` into `outputDir`. */
export function buildThemes(sourceDir = SOURCE_DIR, outputDir = OUTPUT_DIR) {
  if (!existsSync(outputDir)) {
    mkdirSync(outputDir, { recursive: true });
  }
  const themeFiles = readdirSync(sourceDir).filter(
    (file) => file.endsWith(".scss") && !file.startsWith("_")
  );

  console.log(`🎨 Preparing ${themeFiles.length} theme(s) for distribution...\n`);

  for (const file of themeFiles) {
    const themeName = basename(file, ".scss");
    try {
      const content = readFileSync(join(sourceDir, file), "utf-8");
      writeFileSync(
        join(outputDir, `${themeName}.css`),
        enforceTextContrast(normalizeTheme(preprocessScss(content)))
      );
      console.log(`  ✓ ${themeName}`);
    } catch (error) {
      console.error(`  ✗ Failed: ${themeName} - ${error.message}`);
      process.exit(1);
    }
  }

  console.log(`\n✓ All themes ready for distribution!`);
  console.log(`\nUsage in downstream projects:`);
  console.log(`  @import "tailwindcss";`);
  console.log(`  @import "tailswatch/themes/cosmo";`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  buildThemes();
}
