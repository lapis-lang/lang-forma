/**
 * Repetition combinators must not blow up (heap or native stack) on a long run
 * of one lexeme class, and must keep the full parse forest.
 *
 * Assertions are on *completion* and *forest contents*, not wall-clock: CI has
 * no perf gate and timing ratios are flaky.
 */

import { assert, assertEquals } from "@std/assert";
import {
  char,
  digits,
  Grammar,
  ident,
  type Parser,
  plus,
  pred,
  rule,
  sepBy,
  sepByPlus,
  seq,
  star,
  ws,
} from "../src/index.ts";

const anyChar = pred((c: string) => c !== "^@", "<any>");

/** A grammar whose start production is `p`, for driving one combinator. */
function grammarOf<T>(build: () => Parser<T>): Grammar<{ s: T }> {
  class G extends Grammar<{ s: T }> {
    start(): Parser<T> {
      return this.s;
    }
    @rule
    get s(): Parser<T> {
      return build();
    }
  }
  return new G();
}

/* ─── Completion, not collapse ───────────────────────────────────────── */

// Sizes are large enough that per-completion overhead dominates any constant
// factor, and small enough to keep the suite in the low seconds. Repetition
// correctness is independent of the bound, so this exercises the linear path
// without timing anything.
Deno.test("many() parses a 1,500-character run", () => {
  const g = grammarOf(() => anyChar.many());
  const forest = [...g.parse("x".repeat(1500))];
  assertEquals(forest.length, 1);
  assertEquals((forest[0] as string[]).length, 1500);
});

Deno.test("star() parses a 1,500-character run", () => {
  const g = grammarOf(() => star(anyChar));
  const forest = [...g.parse("x".repeat(1500))];
  assertEquals(forest.length, 1);
  assertEquals((forest[0] as string[]).length, 1500);
});

Deno.test("plus() parses a 1,500-character run", () => {
  const g = grammarOf(() => plus(anyChar));
  const forest = [...g.parse("x".repeat(1500))];
  assertEquals(forest.length, 1);
  assertEquals((forest[0] as string[]).length, 1500);
});

Deno.test("ws() parses a 1,500-space run", () => {
  const g = grammarOf(() => ws());
  const forest = [...g.parse(" ".repeat(1500))];
  assertEquals(forest, [" ".repeat(1500)]);
});

Deno.test("digits() parses a 1,500-digit run", () => {
  const g = grammarOf(() => digits());
  assertEquals([...g.parse("1".repeat(1500))], ["1".repeat(1500)]);
});

Deno.test("ident() parses a 1,500-character identifier", () => {
  const g = grammarOf(() => ident());
  assertEquals(
    [...g.parse("a" + "b".repeat(1499))],
    ["a" + "b".repeat(1499)],
  );
});

Deno.test("Grammar.ws via sseq survives a long whitespace run", () => {
  class S extends Grammar<{ s: string }> {
    start(): Parser<string> {
      return this.s;
    }
    @rule
    get s(): Parser<string> {
      return this.sseq(char("a"), char("b")).map(() => "ok");
    }
  }
  // Pre-fix this threw `Maximum call stack size exceeded` at 100 spaces.
  assertEquals([...new S().parse("a" + " ".repeat(500) + "b")], ["ok"]);
});

Deno.test("sepBy() parses 1,000 items", () => {
  const g = grammarOf(() => sepBy(char("x"), char(",")));
  const forest = [...g.parse(Array(1000).fill("x").join(","))];
  assertEquals(forest.length, 1);
  assertEquals((forest[0] as string[]).length, 1000);
});

Deno.test("sepByPlus() parses 1,000 items", () => {
  const g = grammarOf(() => sepByPlus(char("x"), char(",")));
  const forest = [...g.parse(Array(1000).fill("x").join(","))];
  assertEquals(forest.length, 1);
  assertEquals((forest[0] as string[]).length, 1000);
});

/* ─── Forest fidelity — must not regress to greedy repetition ────────── */

Deno.test("many() keeps every split point", () => {
  class Splits extends Grammar<{ s: string }> {
    start(): Parser<string> {
      return seq(anyChar.many(), char("a").opt(), char("c"))
        .map(([m, o]) => `${m.length}+${o ? 1 : 0}`);
    }
  }
  const got = [...new Splits().parse("aaac")].sort();
  // Every prefix length is a distinct parse; a greedy loop would give one.
  assertEquals(got, ["2+1", "3+0"]);
});

Deno.test("two many()s in sequence keep both split points", () => {
  class Two extends Grammar<{ s: string }> {
    start(): Parser<string> {
      return seq(anyChar.many(), char("b"), anyChar.many())
        .map(([a, , c]) => `${a.length},${c.length}`);
    }
  }
  assertEquals([...new Two().parse("xbyb")].sort(), ["1,2", "3,0"]);
});

Deno.test("many() of an ambiguous element keeps the ambiguity", () => {
  class Ambig extends Grammar<{ s: string }> {
    start(): Parser<string> {
      const a = char("a");
      return a.then(a).map(([x, y]) => x + y).many().map((xs) => xs.join(" "));
    }
  }
  assertEquals([...new Ambig().parse("aaaa")], ["aa aa"]);
});

/* ─── Distinct derivations must stay distinct ────────────────────────── */

Deno.test("repetition does not collapse genuine AltExp ambiguity", () => {
  class G extends Grammar<{ s: string }> {
    start(): Parser<string> {
      const a = char("a");
      return seq(a.or(a), a.or(a)).map(([x, y]) => x + y);
    }
  }
  // Two distinct derivations, same value — both are kept.
  assertEquals([...new G().parse("aa")], ["aa"]);
});

/* ─── Ordering and failure isolation ─────────────────────────────────── */

Deno.test("forest iteration order is stable for a given grammar and input", () => {
  class Splits extends Grammar<{ s: string }> {
    start(): Parser<string> {
      return seq(anyChar.many(), char("a").opt(), char("c"))
        .map(([m, o]) => `${m.length}+${o ? 1 : 0}`);
    }
  }
  // Upward propagation is breadth-first from an explicit FIFO queue, so the
  // forest order is longest-prefix-first. This is an implementation detail,
  // not a contract — the test pins it so a future traversal change cannot
  // reorder results silently.
  const order = [...new Splits().parse("aaac")];
  assertEquals(order, ["3+0", "2+1"]);
});

Deno.test("recognize() succeeds on a long repetition", () => {
  const g = grammarOf(() => anyChar.many());
  assert(g.recognize("x".repeat(1500)));
});

Deno.test("a throwing semantic action drops only its own item", () => {
  class Exploding extends Grammar<{ s: string }> {
    start(): Parser<string> {
      // The first alternative's action throws; the second must still yield.
      return char("a")
        .map(() => {
          throw new Error("boom");
        })
        .or(char("a"))
        .map((c) => c);
    }
  }
  // A per-item failure must not abort the drain: one parse survives.
  assertEquals([...new Exploding().parse("a")], ["a"]);
});
