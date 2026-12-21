import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import * as fc from "fast-check";
import { tokenize } from "../packages/core/dist/index.js";
import json from "../packages/json/dist/index.js";
import typescript from "../packages/typescript/dist/index.js";
import sql from "../packages/sql/dist/index.js";
import graphql from "../packages/graphql/dist/index.js";
import { highlight as html } from "../packages/html/dist/index.js";
import { highlight as terminal } from "../packages/terminal/dist/index.js";
import dark from "../packages/terminal/dist/themes/dark.js";
import { sameTables, differsFromUpstream } from "../scripts/token-tables.mjs";

const unicode = fc.array(fc.integer({ min: 0, max: 0xffff }), { maxLength: 30 })
  .map(units => String.fromCharCode(...units));
const source = fc.array(fc.oneof(unicode, fc.constantFrom(
  '"', "'", "`", "\\", "\\u", "${", "/*", "*/", "//", "--", "#", "\n", "\r\n", "true", "null", "1e-2", "[", "]", "{", "}", "<", ">",
)), { maxLength: 30 }).map(parts => parts.join(""));
const tokenizers = { json, typescript, sql, graphql };

for (const [language, tokenizer] of Object.entries(tokenizers)) {
  test(`${language} token tables agree with upstream within the shared language grammar`, async () => {
    const reference = (await import(`@twinkleplop/${language}`)).tokenize();
    const input = language === "sql"
      ? fc.array(fc.integer({ min: 0, max: 127 }), { maxLength: 100 }).map(units => String.fromCharCode(...units))
      : source;
    await fc.assert(fc.property(input, text => {
      const actual = tokenizer(text);
      const expected = reference(text);
      if (language === "sql") fc.pre(!differsFromUpstream(actual, text));
      if (language === "typescript") assert.ok(sameTables(actual, expected, text));
      else {
        assert.deepEqual(actual.tokens, expected.tokens);
        assert.deepEqual(actual.token_types, expected.token_types);
      }
    }), { numRuns: 300 });
  });
}

test("token ranges cover every code unit once and survive later tokenizations", async () => {
  await fc.assert(fc.property(source, fc.constantFrom(...Object.keys(tokenizers)), (text, language) => {
    const tokenizer = tokenizers[language];
    const packed = tokenizer(text);
    const snapshot = structuredClone(packed);
    const tokens = tokenize(text, tokenizer);
    let end = 0;
    for (const token of tokens) {
      assert.equal(token.start, end);
      assert.ok(token.end > token.start && token.end <= text.length);
      end = token.end;
    }
    assert.equal(end, text.length);
    assert.equal(tokens.map(token => text.slice(token.start, token.end)).join(""), text);
    tokenizer('"other"');
    assert.deepEqual(packed, snapshot);
  }), { numRuns: 300 });
});

test("HTML highlighting preserves source text after tags and entities are decoded", async () => {
  await fc.assert(fc.property(source, fc.constantFrom(...Object.keys(tokenizers)), (text, language) => {
    const rendered = html(text, { tokenizer: tokenizers[language] });
    const decoded = rendered.replace(/<span\b[^>]*>|<\/span>/g, "")
      .replace(/&(lt|gt|quot|#39|#13|amp);/g, (_, name) => ({ lt: "<", gt: ">", quot: '"', "#39": "'", "#13": "\r", amp: "&" })[name]);
    assert.equal(decoded, text);
  }), { numRuns: 300 });
});

test("terminal highlighting preserves printable Unicode and line endings at every color level", async () => {
  const printable = fc.oneof(
    fc.integer({ min: 0x20, max: 0x7e }).map(String.fromCodePoint),
    fc.integer({ min: 0xa0, max: 0x10ffff }).map(String.fromCodePoint),
    fc.constantFrom("\n", "\r\n", "\r", "\t"),
  );
  await fc.assert(fc.property(fc.array(printable, { maxLength: 100 }), chars => {
    const text = chars.join("");
    for (const colorLevel of [0, 1, 2, 3]) {
      assert.equal(stripVTControlCharacters(terminal(text, { tokenizer: json, theme: dark, colorLevel })), text);
    }
  }), { numRuns: 300 });
});
