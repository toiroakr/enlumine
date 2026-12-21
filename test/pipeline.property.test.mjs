import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { fileURLToPath } from "node:url";
import * as fc from "fast-check";
import { build } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Highlight } from "../packages/react/dist/index.js";
import { scan, tokenize } from "../packages/core/dist/index.js";
import json from "../packages/json/dist/index.js";
import typescript from "../packages/typescript/dist/index.js";
import sql, { tokenizeLines as sqlLines } from "../packages/sql/dist/index.js";
import graphql, { tokenizeFragment } from "../packages/graphql/dist/index.js";
import { tokenizeLines as graphqlLines } from "../packages/graphql/dist/lexical.js";
import { highlightLines } from "../packages/terminal/dist/index.js";
import ansi from "../packages/terminal/dist/themes/ansi.js";

const text = fc.array(fc.oneof(
  fc.integer({ min: 0x20, max: 0x7e }).map(String.fromCodePoint),
  fc.integer({ min: 0xa0, max: 0xffff }).map(String.fromCodePoint),
  fc.constantFrom("\t", '"', "/*", "*/", "--", "${", "\\", "<span>", "&quot;"),
), { maxLength: 80 }).map(parts => parts.join(""));
const source = fc.array(text, { maxLength: 10 }).map(lines => lines.join("\n"));
const tokenizers = [json, typescript, sql, graphql, null];

test("callback scanning and collected tokens agree and merge adjacent normalized kinds", async () => {
  await fc.assert(fc.property(source, fc.integer({ min: 0, max: tokenizers.length - 1 }), (value, index) => {
    const tokenizer = tokenizers[index];
    const collected = [];
    scan(value, tokenizer, (kind, start, end) => collected.push({ kind, start, end }));
    assert.deepEqual(collected, tokenize(value, tokenizer));
    assert.equal(collected.map(token => value.slice(token.start, token.end)).join(""), value);
    for (let index = 1; index < collected.length; index++) {
      assert.notEqual(collected[index].kind, collected[index - 1].kind);
      assert.equal(collected[index].start, collected[index - 1].end);
    }
  }), { numRuns: 300 });
});

for (const [language, tokenizer, styles] of [["sql", sqlLines, ansi.sql], ["graphql", graphqlLines, ansi.graphql]]) {
  test(`${language} line tokenization owns results and resets state between documents`, async () => {
    await fc.assert(fc.property(fc.array(text, { maxLength: 12 }), fc.array(text, { maxLength: 12 }), (lines, other) => {
      const original = [...lines];
      const result = tokenizer(lines);
      const before = structuredClone(result);
      assert.equal(result.length, lines.length);
      result.forEach((packed, row) => {
        let previous = 0;
        for (let index = 0; index < packed.tokens.length; index += 3) {
          const [kind, start, end] = packed.tokens.slice(index, index + 3);
          assert.ok(kind < packed.token_types.length);
          assert.ok(start >= previous && end > start && end <= lines[row].length);
          previous = end;
        }
      });
      assert.deepEqual(highlightLines(lines, { tokenizeLines: tokenizer, styles }).map(stripVTControlCharacters), lines);
      tokenizer(other);
      assert.deepEqual(result, before);
      assert.deepEqual(tokenizer(lines), before);
      assert.deepEqual(lines, original);
    }), { numRuns: 300 });
  });
}

for (const context of ["selection", "fields", "arguments", "definitions", "value"]) {
  test(`GraphQL ${context} fragments preserve ranges through malformed Unicode input`, async () => {
    await fc.assert(fc.property(source, value => {
      const packed = tokenizeFragment(value, context);
      const before = structuredClone(packed);
      const tokens = tokenize(value, () => packed);
      assert.equal(tokens.map(token => value.slice(token.start, token.end)).join(""), value);
      let end = 0;
      for (const token of tokens) {
        assert.equal(token.start, end);
        assert.ok(token.end > token.start && token.end <= value.length);
        end = token.end;
      }
      assert.equal(end, value.length);
      tokenizeFragment('"unrelated"', context);
      assert.deepEqual(packed, before);
    }), { numRuns: 300 });
  });
}

test("React markup preserves source and escapes generated class prefixes", async () => {
  await fc.assert(fc.property(source, text, fc.integer({ min: 0, max: tokenizers.length - 1 }), (value, classPrefix, index) => {
    const rendered = renderToStaticMarkup(createElement(Highlight, { source: value, tokenizer: tokenizers[index], classPrefix }));
    const decoded = rendered.replace(/<[^>]*>/g, "")
      .replace(/&(lt|gt|quot|#x27|amp);/g, (_, name) => ({ lt: "<", gt: ">", quot: '"', "#x27": "'", amp: "&" })[name]);
    assert.equal(decoded, value);
    const classes = [...rendered.matchAll(/<span class="([^"]*)">/g)].map(match =>
      match[1].replace(/&(lt|gt|quot|#x27|amp);/g, (_, name) => ({ lt: "<", gt: ">", quot: '\"', "#x27": "'", amp: "&" })[name]));
    assert.deepEqual(classes, tokenize(value, tokenizers[index]).filter(token => token.kind !== "plain")
      .map(token => classPrefix + token.kind.replaceAll("_", "-")));
  }), { numRuns: 300, examples: [["true", '\" onmouseover=\"', 0]] });
});

test("browser and Node tokenization agree on generated input", async () => {
  const result = await build({
    stdin: { contents: 'import {tokenize} from "./packages/core/dist/browser.js"; import json from "./packages/json/dist/index.js"; export const run = source => tokenize(source, json);', resolveDir: fileURLToPath(new URL("../", import.meta.url)) },
    bundle: true, write: false, platform: "browser", format: "esm", logLevel: "silent",
  });
  const browser = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`);
  await fc.assert(fc.property(source, value => {
    assert.deepEqual(browser.run(value), tokenize(value, json));
  }), { numRuns: 300 });
});
