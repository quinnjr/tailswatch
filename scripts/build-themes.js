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
        normalizeTheme(preprocessScss(content))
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
