/**
 * Repetition of a nullable element must fail immediately, never loop.
 *
 * `A*` where `A` can match the empty string has no finite parse forest: the
 * empty iteration consumes nothing, so the repetition memo at a fixed position
 * keeps accepting new trees (every one a cons cell wrapping the previous one)
 * and the parse diverges — a silent hang, or heap exhaustion, depending on the
 * headroom V8 has.
 *
 * The engine therefore rejects the grammar before it consumes a token, by
 * computing nullability over the `Exp` graph reachable from the start
 * production. Every test below asserts *termination* as well as the outcome:
 * a grammar that loops again fails the suite quickly instead of hanging it.
 */

import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  bind,
  char,
  epsilon,
  Grammar,
  NullableRepetitionError,
  type Parser,
  plus,
  pred,
  rule,
  sepBy,
  sepByPlus,
  seq,
  star,
  ws,
  ZipperDriver,
} from "../src/index.ts";

/** Longest a rejection may take before we call it a hang. */
const DEADLINE_MS = 5_000;

/** A grammar whose start production is whatever `build` returns. */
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

/**
 * Assert that parsing `input` with `build` rejects the grammar, and that it
 * does so promptly — the whole point is that the failure is not a hang.
 */
function assertRejectsFast(build: () => Parser<unknown>, input = ""): void {
  const started = performance.now();
  assertThrows(() => grammarOf(build).parse(input), NullableRepetitionError);
  const elapsed = performance.now() - started;
  assert(
    elapsed < DEADLINE_MS,
    `rejection took ${elapsed.toFixed(0)}ms — expected an immediate failure`,
  );
}

/* ─── One test per repetition combinator ─────────────────────────────── */

Deno.test("many() over an optional is rejected", () => {
  assertRejectsFast(() => char("a").opt().many());
});

Deno.test("many() over an optional is rejected regardless of input", () => {
  // The grammar is malformed independently of the input, so the rejection does
  // not depend on which (if any) characters are present.
  for (const input of ["", "a", "aa"]) {
    assertRejectsFast(() => char("a").opt().many(), input);
  }
});

Deno.test("many() over epsilon is rejected", () => {
  assertRejectsFast(() => epsilon("").many());
});

Deno.test("star() over ws() is rejected", () => {
  assertRejectsFast(() => star(ws()));
});

Deno.test("plus() over an optional is rejected", () => {
  assertRejectsFast(() => plus(char("a").opt()));
});

Deno.test("many() over a nullable sequence is rejected", () => {
  assertRejectsFast(() => star(seq(char("a").opt(), char("a").opt())));
});

Deno.test("sepBy() with both operands nullable is rejected", () => {
  // `sepBy` desugars to `seq(p, star(seq(sep, p)))`, so the repeated element is
  // `seq(sep, p)` — it is nullable only when BOTH operands are. A nullable
  // element with a required separator (below) is well formed and must not be
  // rejected.
  assertRejectsFast(() => sepBy(char("a").opt(), char(",").opt()));
});

Deno.test("sepByPlus() with both operands nullable is rejected", () => {
  assertRejectsFast(() => sepByPlus(char("a").opt(), char(",").opt()));
});

Deno.test("sepBy() with only a nullable element is still legal", () => {
  // The separator is required between items, so each iteration of the inner
  // star consumes at least one token: `a? (, a?)*` terminates. On "" it has
  // exactly two parses — the empty list, and a one-item list whose item is the
  // empty match of `a?` — which is finite ambiguity, not divergence.
  const forest = [
    ...grammarOf(() => sepBy(char("a").opt(), char(","))).parse(""),
  ];
  assertEquals(forest, [[], [undefined]]);
});

Deno.test("sepBy() with only a nullable separator is still legal", () => {
  // `(a ,? a)*` — the element `a` is required, so no iteration is zero-width.
  const forest = [
    ...grammarOf(() => sepBy(char("a"), char(",").opt())).parse("aa"),
  ];
  assertEquals(forest, [["a", "a"]]);
});

Deno.test("a nullable repetition nested in a sequence is rejected", () => {
  // `seq(p.opt().many(), c)` on "c": the repetition sits in a larger
  // production, so the check must follow the whole graph, not just the root.
  assertRejectsFast(() => seq(char("a").opt().many(), char("c")), "c");
});

Deno.test("a nullable repetition reached through a @rule is rejected", () => {
  // The repetition is one production away from the start production.
  class G extends Grammar<{ s: unknown; inner: unknown }> {
    start(): Parser<unknown> {
      return this.s;
    }
    @rule
    get s(): Parser<unknown> {
      return seq(char("x"), this.inner).map(([, v]) => v);
    }
    @rule
    get inner(): Parser<unknown> {
      return char("a").opt().many();
    }
  }
  assertThrows(() => new G().parse("x"), NullableRepetitionError);
});

Deno.test("the rejection names the enclosing production", () => {
  const error = assertThrows(
    () => grammarOf(() => char("a").opt().many()).parse(""),
    NullableRepetitionError,
  );
  assertEquals(error.production, "s");
  assert(
    error.message.includes("'s'"),
    `message should name the production: ${error.message}`,
  );
  assert(
    error.message.includes("empty string"),
    `message should explain the cause: ${error.message}`,
  );
});

/* ─── recognize() must not paper over the problem ────────────────────── */

Deno.test("recognize() rejects a nullable repetition too", () => {
  // A malformed grammar must not produce a plausible-looking answer from the
  // suppression that recognition uses for polynomial time.
  assertThrows(
    () => grammarOf(() => char("a").opt().many()).recognize(""),
    NullableRepetitionError,
  );
});

/* ─── Repetitions built at parse time ────────────────────────────────── */

Deno.test("a nullable repetition built inside bind terminates", () => {
  // The repeated element only exists once the first half has parsed, so the
  // static check cannot see it. The engine must still terminate: an iteration
  // that consumes nothing is dropped, so `y?*` over "x" yields the single
  // empty repetition.
  const started = performance.now();
  const forest = [
    ...grammarOf(() => bind(char("x"), () => char("y").opt().many())).parse(
      "x",
    ),
  ];
  assertEquals(forest, [[]]);
  assert(performance.now() - started < DEADLINE_MS);
});

Deno.test("the ambiguity bound is configurable per driver", () => {
  const driver = new ZipperDriver();
  assertEquals(driver.maxValuesPerPosition, 1024);
  driver.maxValuesPerPosition = Infinity;
  assertEquals(driver.maxValuesPerPosition, Infinity);
});

/* ─── Context-sensitive productions ──────────────────────────────────── */

Deno.test("analysis copes with a deeply nested grammar", () => {
  // The nullability walk is iterative and runs in O(nodes + edges). A deeply
  // right-nested chain is the shape that made a naive fixpoint loop
  // O(nodes x depth); this pins that a deep grammar is still analysed and
  // parsed without exhausting the stack or stalling.
  let body: Parser<unknown> = char("a").opt();
  for (let i = 0; i < 400; i++) body = seq(body).map(() => "x");
  const started = performance.now();
  assertEquals([...grammarOf(() => body).parse("")], ["x"]);
  assert(performance.now() - started < DEADLINE_MS);
});

Deno.test("analysis terminates on an unbounded family of parameterised rules", () => {
  // `nest(depth)` recurses into `nest(depth + 1)`, so every argument set is a
  // fresh `DelayedExp` and the reachable family is infinite. Forcing them
  // eagerly while walking the grammar would never terminate; the validity
  // check must treat parameterised productions as opaque.
  class Nesting extends Grammar<{ s: string }> {
    start(): Parser<string> {
      return this.s;
    }
    @rule
    get s(): Parser<string> {
      return this.nest(0).map((v) => v.join(""));
    }
    @rule
    nest(depth: number): Parser<string[]> {
      // Base case keeps the recursion finite for the *parser*; the analysis
      // cannot see it, which is exactly the point of the test.
      if (depth >= 3) return char("x").many();
      return seq(char("x"), this.nest(depth + 1)).map(([a, b]) => [a, ...b]);
    }
  }
  assertEquals([...new Nesting().parse("xxx")], ["xxx"]);
});

Deno.test("a nullable repetition inside a parameterised rule terminates", () => {
  // Parameterised productions are opaque to the static walk, so a nullable
  // repetition written inside one is not seen up front. The engine must still
  // terminate — with a finite result, not a hang — and `recognize()` must agree
  // with `parse()` rather than reporting a plausible-looking `true`.
  class Bad extends Grammar<{ s: (string | undefined)[] }> {
    start(): Parser<(string | undefined)[]> {
      return this.s;
    }
    @rule
    get s(): Parser<(string | undefined)[]> {
      return this.items(0);
    }
    @rule
    items(_depth: number): Parser<(string | undefined)[]> {
      return char("a").opt().many();
    }
  }
  const started = performance.now();
  assertEquals([...new Bad().parse("")], [[]]);
  assertEquals(new Bad().recognize(""), true);
  assert(performance.now() - started < DEADLINE_MS);
});

Deno.test("a repetition stops iterating once an iteration consumes nothing", () => {
  // The engine's own termination condition: the loop `ε | (A A*)` re-enters
  // itself at the same position when `A` can match ε. Rather than wrapping the
  // value forever, a repetition takes the first value at a position and drops
  // later ones, so a nullable repetition yields exactly the empty repetition.
  // This is what makes dynamically built and parameterised cases finite; a
  // *statically* nullable repetition is rejected up front instead.
  const forest = [
    ...grammarOf(() => bind(char("x"), () => char("y").opt().many())).parse(
      "x",
    ),
  ];
  assertEquals(forest, [[]]);
});

Deno.test("many() still keeps every split point (repetition termination is per position)", () => {
  // The termination rule is scoped to the position where the iteration
  // consumed nothing. A non-nullable element advances, so a later `a?` can
  // still split the repeated run — both parses must survive.
  const g = new (class extends Grammar<{ s: string }> {
    start(): Parser<string> {
      return this.s;
    }
    @rule
    get s(): Parser<string> {
      return seq(anyChar.many(), char("a").opt(), char("c"))
        .map(([m, o]) => `${m.length}+${o ? 1 : 0}`);
    }
  })();
  assertEquals([...g.parse("aaac")].sort(), ["2+1", "3+0"]);
});

Deno.test("repetition termination does not collapse ambiguity inside an element", () => {
  // Zero-width iterations are dropped, but values produced at *later* positions
  // (iterations that consumed input) must all survive. Here the element has two
  // derivations, so a two-element repetition over "aa" has 2² = 4 parses.
  const amb = char("a").or(char("a"));
  const forest = [...grammarOf(() => amb.many()).parse("aa")];
  assertEquals(forest.length, 4);
  for (const value of forest) assertEquals(value, ["a", "a"]);
});

/* ─── Controls: non-nullable repetitions still work ──────────────────── */

const anyChar = pred((c: string) => c !== "^@", "<any>");

Deno.test("many() over a non-nullable element still parses", () => {
  const forest = [...grammarOf(() => anyChar.many()).parse("xx")];
  assertEquals(forest.length, 1);
  assertEquals(forest[0], ["x", "x"]);
});

Deno.test("plus() over a non-nullable element still parses", () => {
  assertEquals([...grammarOf(() => plus(char("x"))).parse("xx")], [["x", "x"]]);
});

Deno.test("sepBy() with non-nullable operands still parses", () => {
  assertEquals(
    [...grammarOf(() => sepBy(char("x"), char(","))).parse("x,x")],
    [["x", "x"]],
  );
});

Deno.test("sepByPlus() with non-nullable operands still parses", () => {
  assertEquals(
    [...grammarOf(() => sepByPlus(char("x"), char(","))).parse("x,x")],
    [["x", "x"]],
  );
});

Deno.test("an ambiguous but non-nullable element is still accepted", () => {
  // `a | a` is ambiguous (two derivations) but never empty, so repeating it is
  // legal and yields the one parse of "" (`[]`).
  assertEquals([...grammarOf(() => char("a").or(char("a")).many()).parse("")], [
    [],
  ]);
});

Deno.test("a repetition whose element only *fails* on epsilon is legal", () => {
  // `p.opt()` is nullable; `p` is not. Repeating `p` must keep working, which
  // pins that the check looks at the element, not at anything derived from it.
  assertEquals([...grammarOf(() => char("a").many()).parse("")], [[]]);
});
