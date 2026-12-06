import { deepStrictEqual, strictEqual, throws } from "node:assert";
import test from "node:test";

import {
  displayWidth,
  graphemes,
  stripAnsi,
  tokenizeAnsi,
  truncateToColumns,
  wrapToColumns,
} from "../src/width.js";

test("ANSI tokens are zero width", () => {
  const input = "\u001b[31mred\u001b[0m";

  strictEqual(stripAnsi(input), "red");
  strictEqual(displayWidth(input), 3);
  deepStrictEqual(
    tokenizeAnsi(input).map((token) => token.kind),
    ["ansi", "text", "ansi"],
  );
});

test("OSC hyperlink sequence is zero width", () => {
  const link = "\u001b]8;;https://example.com\u0007docs\u001b]8;;\u0007";

  strictEqual(displayWidth(link), 4);
  strictEqual(stripAnsi(link), "docs");
});

test("ST-terminated OSC sequences preserve visible text between controls", () => {
  const link = "\u001b]8;;https://example.com\u001b\\한글👩‍💻\u001b]8;;\u001b\\";
  const adjacent = "\u001b]0;first\u001b\\KEEP\u001b]0;second\u001b\\";

  strictEqual(stripAnsi(link), "한글👩‍💻");
  strictEqual(displayWidth(link), 6);
  strictEqual(stripAnsi(adjacent), "KEEP");
  deepStrictEqual(
    tokenizeAnsi(adjacent).map((token) => token.kind),
    ["ansi", "text", "ansi"],
  );
});

test("OSC consumes only its first terminator and hides incomplete payloads", () => {
  strictEqual(stripAnsi("\u001b]0;title\u0007visible"), "visible");
  strictEqual(stripAnsi("before\u001b]8;;unfinished"), "before");
});

test("width corpus covers East Asian text and Unicode emoji presentation", () => {
  strictEqual(displayWidth("한글"), 4);
  strictEqual(displayWidth("表"), 2);
  strictEqual(displayWidth("𠀀"), 2);
  strictEqual(displayWidth("👩‍💻"), 2);
  strictEqual(displayWidth("👍🏽"), 2);
  strictEqual(displayWidth("🇰🇷"), 2);
  strictEqual(displayWidth("1️⃣"), 2);
  strictEqual(displayWidth("©"), 1);
  strictEqual(displayWidth("©︎"), 1);
  strictEqual(displayWidth("©️"), 2);
  strictEqual(displayWidth("e\u0301"), 1);
  strictEqual(displayWidth("שְ"), 1);
  strictEqual(displayWidth("\u05B0"), 0);
  strictEqual(displayWidth("a\uFE0F"), 1);
  strictEqual(displayWidth("a\tb", { tabSize: 2 }), 3);
  strictEqual(displayWidth("abc\tz", { tabSize: 8 }), 9);
});

test("decomposed Hangul has composed cell widths without changing output text", () => {
  const decomposed = "한글".normalize("NFD");
  for (const ambiguousWidth of [1, 2] as const) {
    const options = { ambiguousWidth };
    for (const syllable of ["가", "각", "한", "글", "힣"]) {
      strictEqual(displayWidth(syllable.normalize("NFD"), options), 2);
    }
    strictEqual(displayWidth("가\u11a8", options), 2);
    strictEqual(displayWidth(decomposed, options), 4);
    strictEqual(truncateToColumns(decomposed, 4, options), decomposed);
    strictEqual(truncateToColumns(decomposed, 2, options), "한".normalize("NFD"));
    deepStrictEqual(wrapToColumns(decomposed, 4, options), [decomposed]);
    deepStrictEqual(wrapToColumns(decomposed, 2, options), [
      "한".normalize("NFD"),
      "글".normalize("NFD"),
    ]);
    const styled = `\u001b[31m${decomposed}\u001b[0m`;
    strictEqual(truncateToColumns(styled, 4, options), styled);
  }
  strictEqual(displayWidth("e\u0301", { ambiguousWidth: 2 }), 1);
});

test("width-sensitive helpers preserve grapheme and column invariants across the corpus", () => {
  const corpus = ["©", "©️", "1️⃣", "שְ", "👩‍💻", "👍🏽", "🇰🇷", "한글", "e\u0301"];

  for (const value of corpus) {
    for (let columns = 1; columns <= 4; columns += 1) {
      const truncated = truncateToColumns(value, columns, { overflowMarker: "…" });
      strictEqual(
        displayWidth(truncated) <= columns,
        true,
        `${JSON.stringify(value)} @ ${columns}`,
      );
      strictEqual(
        wrapToColumns(value, columns).every((line) => {
          const width = displayWidth(line);
          return width <= columns || (graphemes(line).length === 1 && width > columns);
        }),
        true,
        `${JSON.stringify(value)} wrap @ ${columns}`,
      );
    }
  }
});

test("width helpers reject invalid tab sizes consistently", () => {
  for (const tabSize of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5]) {
    throws(() => displayWidth("a\tb", { tabSize }), {
      name: "TypeError",
      message: "tabSize must be a safe positive integer",
    });
    throws(() => truncateToColumns("a\tb", 10, { tabSize }), {
      name: "TypeError",
      message: "tabSize must be a safe positive integer",
    });
    throws(() => wrapToColumns("a\tb", 10, { tabSize }), {
      name: "TypeError",
      message: "tabSize must be a safe positive integer",
    });
  }
});

test("ambiguous width can be overridden", () => {
  strictEqual(displayWidth("¡", { ambiguousWidth: 1 }), 1);
  strictEqual(displayWidth("¡", { ambiguousWidth: 2 }), 2);
  strictEqual(displayWidth("©", { ambiguousWidth: 2 }), 1);
});

test("truncate never cuts through ANSI sequence or grapheme", () => {
  const red = "\u001b[31m한글\u001b[0m";

  strictEqual(truncateToColumns(red, 3, { overflowMarker: "…" }), "\u001b[31m한…\u001b[0m");
  strictEqual(displayWidth(truncateToColumns("👩‍💻abc", 3, { overflowMarker: "…" })), 3);
});

test("truncate preserves reset sequences that were already opened before visible text", () => {
  const truncated = truncateToColumns("\u001b[32mabcdef\u001b[0m", 4, { overflowMarker: "…" });

  strictEqual(truncated, "\u001b[32mabc…\u001b[0m");
  strictEqual(displayWidth(truncated), 4);
});

test("truncate resets SGR sequences that reset and then reopen style", () => {
  const truncated = truncateToColumns("\u001b[0;31mabcdef\u001b[0m", 4, {
    overflowMarker: "…",
  });

  strictEqual(truncated, "\u001b[0;31mabc…\u001b[0m");
  strictEqual(displayWidth(truncated), 4);
});

test("truncate resets extended SGR color sequences", () => {
  const trueColor = truncateToColumns("\u001b[38;2;255;128;0mabcdef", 4, {
    overflowMarker: "…",
  });
  const indexedColor = truncateToColumns("\u001b[48;5;196mabcdef", 4, {
    overflowMarker: "…",
  });

  strictEqual(trueColor, "\u001b[38;2;255;128;0mabc…\u001b[0m");
  strictEqual(indexedColor, "\u001b[48;5;196mabc…\u001b[0m");
  strictEqual(displayWidth(trueColor), 4);
  strictEqual(displayWidth(indexedColor), 4);
});

test("truncate never lets overflow marker exceed target columns", () => {
  const truncated = truncateToColumns("abcdef", 1, { overflowMarker: "..." });

  strictEqual(truncated, ".");
  strictEqual(displayWidth(truncated), 1);
});

test("truncate does not reserve an overflow marker for exact-width text", () => {
  strictEqual(truncateToColumns("abcd", 4, { overflowMarker: "…" }), "abcd");
});

test("truncate expands tabs from the current column", () => {
  const truncated = truncateToColumns("abc\tz", 9, { tabSize: 8 });

  strictEqual(truncated, "abc     z");
  strictEqual(displayWidth(truncated), 9);
});

test("printable ASCII honors fractional columns, styled markers and tab validation", () => {
  strictEqual(displayWidth("A 7~", { ambiguousWidth: 2 }), 4);
  strictEqual(
    truncateToColumns("abcdef", 3.5, { overflowMarker: "\u001b[31m!" }),
    "ab\u001b[31m!\u001b[0m",
  );
  deepStrictEqual(wrapToColumns("abcde", 2.5), ["ab", "cd", "e"]);
  deepStrictEqual(wrapToColumns("ab", 0.5), ["a", "b"]);
  throws(() => displayWidth("abc", { tabSize: 0 }), /tabSize/u);
  throws(() => truncateToColumns("abc", 2, { tabSize: 0 }), /tabSize/u);
  throws(() => wrapToColumns("abc", 2, { tabSize: 0 }), /tabSize/u);
});

for (const { name, input, columns, expected } of [
  { name: "ASCII", input: "x".repeat(100_000), columns: 80, expected: `${"x".repeat(79)}…` },
  { name: "ZWJ emoji", input: "👩‍💻".repeat(10_000), columns: 5, expected: "👩‍💻👩‍💻…" },
  {
    name: "styled combining marks",
    input: `\u001b[31m${"e\u0301".repeat(10_000)}\u001b[0m`,
    columns: 4,
    expected: "\u001b[31me\u0301e\u0301e\u0301…\u001b[0m",
  },
  { name: "tabs", input: `abc\t${"x".repeat(100_000)}`, columns: 10, expected: "abc     x…" },
]) {
  test(`long ${name} truncation preserves the visible prefix and column budget`, () => {
    const truncated = truncateToColumns(input, columns, { overflowMarker: "…" });
    strictEqual(truncated, expected);
    strictEqual(displayWidth(truncated), columns);
  });
}

test("wrap respects column width without relying on terminal autowrap", () => {
  deepStrictEqual(wrapToColumns("abcd한글", 4), ["abcd", "한글"]);
  deepStrictEqual(wrapToColumns("abc\tz", 8, { tabSize: 8 }), ["abc     ", "z"]);
});

for (const { name, input } of [
  { name: "ASCII", input: "x".repeat(100_000) },
  { name: "styled graphemes", input: `\u001b[31m${"👩‍💻e\u0301".repeat(10_000)}\u001b[0m` },
]) {
  test(`long ${name} wrapping preserves all text and bounded line widths`, () => {
    const lines = wrapToColumns(input, 80);
    strictEqual(lines.join(""), input);
    strictEqual(
      lines.every((line) => displayWidth(line) <= 80),
      true,
    );
    if (name === "styled graphemes") {
      strictEqual(
        lines.every((line) =>
          graphemes(stripAnsi(line)).every((cluster) => cluster === "👩‍💻" || cluster === "e\u0301"),
        ),
        true,
      );
    }
  });
}

test("a wrapped tab restarts its stop and splits spaces within the line budget", () => {
  deepStrictEqual(wrapToColumns("a\t", 2, { tabSize: 8 }), ["a", "  ", "  ", "  ", "  "]);
  deepStrictEqual(wrapToColumns("a\t", 3, { tabSize: 8 }), ["a", "   ", "   ", "  "]);
  deepStrictEqual(wrapToColumns("ab\tZ", 2, { tabSize: 8 }), ["ab", "  ", "  ", "  ", "  ", "Z"]);
});

test("tab wrapping preserves complete expansions at boundaries and across consecutive tabs", () => {
  for (const columns of [1, 2, 3, 4, 8]) {
    const lines = wrapToColumns("\t\t", columns, { tabSize: 8 });
    strictEqual(
      lines.every((line) => displayWidth(line) <= columns),
      true,
    );
    strictEqual(lines.join(""), " ".repeat(16));
  }
  deepStrictEqual(wrapToColumns("a\tb", 8, { tabSize: 8 }), ["a       ", "b"]);
});

test("wrapped tabs preserve ANSI, wide graphemes and explicit newlines", () => {
  const styled = wrapToColumns("\u001b[31ma\tZ\u001b[0m", 2, { tabSize: 8 });
  deepStrictEqual(styled, ["\u001b[31ma", "  ", "  ", "  ", "  ", "Z\u001b[0m"]);
  for (const input of ["한\t글", "👩‍💻\tZ", "\t\n", "a\n\tb"]) {
    const lines = wrapToColumns(input, 3, { tabSize: 8 });
    strictEqual(
      lines.every((line) => displayWidth(line) <= 3),
      true,
      JSON.stringify(lines),
    );
    strictEqual(lines.join("").replaceAll(" ", ""), input.replaceAll(/[\t\n]/gu, ""));
  }
  deepStrictEqual(wrapToColumns("\t\n", 2, { tabSize: 8 }), ["  ", "  ", "  ", "  ", ""]);
});
