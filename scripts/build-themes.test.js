import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { compile } from "tailwindcss";

import {
  buildThemes,
  customProperties,
  findBlock,
  normalizeTheme,
  preprocessScss,
} from "./build-themes.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const tailwindDir = dirname(require.resolve("tailwindcss/package.json"));

let out;
let themes;

before(() => {
  out = mkdtempSync(join(tmpdir(), "tailswatch-"));
  const log = console.log;
  console.log = () => {};
  try {
    buildThemes(join(root, "src/themes"), out);
  } finally {
    console.log = log;
  }
  themes = readdirSync(out)
    .filter((file) => file.endsWith(".css"))
    .map((file) => ({ name: file.slice(0, -4), css: readFileSync(join(out, file), "utf8") }));
});

after(() => rmSync(out, { recursive: true, force: true }));

/** Compiles `@import "tailwindcss"` plus the theme, the way a Tailwind 4 consumer does. */
async function tailwind(themeCss, candidates) {
  const compiler = await compile(`@import "tailwindcss";\n${themeCss}`, {
    base: root,
    loadStylesheet: async (id) => {
      assert.equal(id, "tailwindcss");
      const path = join(tailwindDir, "index.css");
      return { path, base: tailwindDir, content: readFileSync(path, "utf8") };
    },
  });
  return compiler.build(candidates);
}

const rootTokens = (css) => customProperties(findBlock(css, /^:root\s*\{/m).body);
const themeTokens = (css) => customProperties(findBlock(css, /^@theme\b[^{]*\{/m).body);

describe("built themes", () => {
  it("builds every source theme", () => {
    const sources = readdirSync(join(root, "src/themes")).filter(
      (file) => file.endsWith(".scss") && !file.startsWith("_")
    );
    assert.equal(themes.length, sources.length);
  });

  it("contain no SCSS @use lines", () => {
    for (const { name, css } of themes) {
      assert.doesNotMatch(css, /^\s*@use\b/m, name);
    }
  });

  it("declare every token in :root and register it in @theme with the same literal value", () => {
    for (const { name, css } of themes) {
      assert.ok(findBlock(css, /^:root\s*\{/m), `${name}: :root`);
      assert.ok(findBlock(css, /^@theme\b[^{]*\{/m), `${name}: @theme`);
      const tokens = rootTokens(css);
      assert.ok(tokens.has("--color-primary-500"), `${name}: primary-500`);
      assert.deepEqual(themeTokens(css), tokens, name);
      for (const [token, value] of tokens) {
        assert.notEqual(value.replace(/\s+/g, ""), `var(${token})`, `${name}: ${token}`);
      }
    }
  });

  it("compile with Tailwind 4 into utilities for every semantic step and surface token", async () => {
    const candidates = [
      "bg-primary-500",
      "bg-success-50",
      "text-warning-800",
      "border-error-700",
      "bg-info-100",
      "bg-surface",
      "bg-surface-elevated",
      "bg-surface-muted",
      "border-border",
      "text-text",
      "text-text-muted",
    ];
    for (const { name, css } of themes) {
      const output = await tailwind(css, candidates);
      const tokens = rootTokens(css);
      for (const candidate of candidates) {
        const token = `--color-${candidate.replace(/^(bg|text|border)-/, "")}`;
        if (tokens.has(token)) {
          assert.match(output, new RegExp(`\\.${candidate}\\s*\\{`), `${name}: ${candidate}`);
        }
      }
      // Tailwind writes @theme into `:root, :host`; a self-reference there is a cycle.
      const cycle = /(--[\w-]+):\s*var\(\1\)/.exec(output);
      assert.equal(cycle, null, `${name}: Tailwind output has ${cycle?.[0]}`);
    }
  });
});

describe("normalizeTheme", () => {
  it("moves @theme-only tokens into :root and drops self-references", () => {
    const css = normalizeTheme(
      preprocessScss(`@use "tailwindcss";
@theme {
  --color-primary-500: #123456;
  --color-text: var(--color-text);
}
:root {
  --color-text: #000000;
  color-scheme: dark;
}
`)
    );
    assert.doesNotMatch(css, /@use/);
    const tokens = rootTokens(css);
    assert.equal(tokens.get("--color-primary-500"), "#123456");
    assert.equal(tokens.get("--color-text"), "#000000");
    assert.match(findBlock(css, /^:root\s*\{/m).body, /color-scheme: dark;/);
    assert.deepEqual(themeTokens(css), tokens);
  });

  it("creates :root when the source only has @theme", () => {
    const css = normalizeTheme("@theme {\n  --color-primary-500: #123456;\n}\n");
    assert.equal(rootTokens(css).get("--color-primary-500"), "#123456");
    assert.equal(themeTokens(css).get("--color-primary-500"), "#123456");
  });

  it("adds a @theme block when the source has none", () => {
    const css = normalizeTheme(":root {\n  --color-primary-500: #123456;\n}\n");
    assert.equal(themeTokens(css).get("--color-primary-500"), "#123456");
  });
});

describe("package exports", () => {
  it("resolve a theme with and without the .css extension", () => {
    for (const specifier of ["tailswatch/themes/cosmo", "tailswatch/themes/cosmo.css"]) {
      assert.ok(
        import.meta.resolve(specifier).endsWith("/dist/themes/cosmo.css"),
        specifier
      );
    }
  });
});
