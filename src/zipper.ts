/**
 * Parsing with Zippers (Darragh & Adams, ICFP 2020) — TypeScript port with
 * semantic-action support. See the README for the algorithm overview.
 */

/* ─── Position sentinel ──────────────────────────────────────────────── */

/** A parsing-step identity. Allocated per token position; compared with `===`. */
export type Pos = { readonly _pos: true };

function freshPos(): Pos {
  return { _pos: true } as Pos;
}

/** Sentinel "no position" — used as the default `endPos` of a never-completed Mem. */
const P_BOTTOM: Pos = freshPos();

/* ─── Tokens ─────────────────────────────────────────────────────────── */

/** A token: `tag` for equality, `sym` for display, `offset` for position. Pattern tokens use `offset: -1`. */
export type Tok = {
  readonly tag: string;
  readonly sym: string;
  readonly offset: number;
};

/** Half-open character span `[start, end)` in the source string. */
export type Span = { readonly start: number; readonly end: number };

const T_EOF: Tok = { tag: "\u0000<EOF>", sym: "<EOF>", offset: -1 };

/* ─── Derivation identity ────────────────────────────────────────────── */

/**
 * Interned derivation identity.
 *
 * A derivation is the path of `AltExp` branch choices taken from the root to a
 * value. Values that share a derivation are cosmetic duplicates (a `@rule`
 * getter re-flowed to a second call site) and collapse at the top; values with
 * distinct derivations are genuine ambiguity and are kept.
 *
 * A derivation is a persistent parent-pointer chain, interned per parent:
 * extending by a branch is O(1), identity is pointer equality (so equal
 * derivations are the *same object*), and re-basing onto an unchanged base is
 * a no-op. Encoding a derivation as an absolute branch-index string instead
 * would cost O(depth) bytes per value and O(depth) work per re-flow, which is
 * quadratic in a repetition.
 *
 * Interning is scoped to the chain itself (each node owns its children map), so
 * one root per `ZipperDriver` releases every path with the parse.
 *
 * @internal
 */
export class DerivPath {
  private _children: Map<number, DerivPath> | undefined;

  private constructor(
    readonly parent: DerivPath | null,
    readonly branch: number,
    readonly depth: number,
  ) {}

  /** Fresh root derivation (one per driver). */
  static root(): DerivPath {
    return new DerivPath(null, -1, 0);
  }

  /** Extend this derivation by one `AltExp` branch index, interned. */
  child(branch: number): DerivPath {
    let kids = this._children;
    if (!kids) {
      kids = new Map<number, DerivPath>();
      this._children = kids;
    }
    let hit = kids.get(branch);
    if (!hit) {
      hit = new DerivPath(this, branch, this.depth + 1);
      kids.set(branch, hit);
    }
    return hit;
  }

  /**
   * Re-base `abs` (an absolute derivation built below `base`) onto `newBase`.
   *
   * Identical to stripping `base`'s prefix from `abs` and prepending
   * `newBase` — the operation the string representation did by concatenation.
   * When `base === newBase` (the common case: a memo reached from the same
   * derivation it was created under) the stored identity is returned as-is, so
   * the common path allocates nothing. When `abs` is not below `base`, `abs` is
   * already absolute under a different root and is returned unchanged.
   */
  static rebase(
    base: DerivPath,
    abs: DerivPath,
    newBase: DerivPath,
  ): DerivPath {
    if (base === newBase) return abs;
    let node: DerivPath | null = abs;
    while (node !== null && node.depth > base.depth && node !== base) {
      node = node.parent;
    }
    if (node !== base) return abs; // not below `base` — nothing to re-base
    // Re-extend from `newBase` with the branches between `base` and `abs`.
    const branches: number[] = [];
    for (let n: DerivPath | null = abs; n !== null && n.depth > base.depth;) {
      branches.push(n.branch);
      n = n.parent;
    }
    let out = newBase;
    for (let i = branches.length - 1; i >= 0; i--) {
      out = out.child(branches[i]!);
    }
    return out;
  }
}

/* ─── Mem ────────────────────────────────────────────────────────────── */

/** Per-(node, position) memo. Mutable — threads parent contexts and accumulated values. `endPos === P_BOTTOM` means not yet completed. */
export class Mem {
  endPos: Pos = P_BOTTOM;
  values: unknown[] = [];
  /**
   * Derivation identity for each value in {@link values}, parallel to it.
   * Values sharing a path were produced by the SAME derivation and are
   * cosmetic duplicates to be collapsed; values with distinct paths came from
   * genuinely different `AltExp` branches (real ambiguity) and are kept. Set on
   * the `Mem` in `goDown` (the base path inherited from the parent `Cxt`);
   * extended per-branch in `AltExp.descend`; stored per completion in
   * {@link ZipperDriver.completeAt}; re-flowed with the stored path.
   */
  valuePaths: DerivPath[] = [];
  /**
   * Base derivation inherited from the parent `Cxt` at `goDown` time.
   * `AltExp.descend` extends this per branch; other `descend` impls pass it
   * through unchanged to child `Cxt`s.
   */
  derivPath: DerivPath;
  /** The `Exp` that owns this memo (set in `goDown`). Used by the derivation sink to look up the production label. */
  exp: Exp | undefined = undefined;
  constructor(
    readonly startPos: Pos,
    readonly parents: Cxt[],
    derivPath: DerivPath,
  ) {
    this.derivPath = derivPath;
  }
}

/* ─── Exp hierarchy ──────────────────────────────────────────────────── */

/** In-focus grammar subexpression. Subclasses implement `descend` for the structural step. */
export abstract class Exp {
  /**
   * Optional production label — the `@rule` production name (from `ctx.name`
   * in the `@rule` decorator). Set by `Grammar._ruleSlot`/`_paramRuleSlot`
   * when wrapping a production body in a `DelayedExp`. Only `@rule`
   * productions carry a label; combinators (`AltExp`/`SeqExp`/etc.) leave it
   * `undefined`. Used by the derivation sink to label `DerivationNode`s.
   */
  productionLabel: string | undefined = undefined;

  /**
   * Descend into this Exp under context `parent`. Threads `parent` into
   * the existing memo for this node at the current position if already
   * visited, else creates a fresh memo.
   *
   * Memo storage lives on the `ZipperDriver` (`driver.memos`), not on the
   * shared grammar `Exp` node. Each driver has its own memo namespace, so a
   * nested parse via `_forward`/`parseSegment` (a fresh driver) cannot corrupt
   * the outer parse's in-flight memos — there is no shared mutable `Mem` to
   * leak, and no stale-position reconciliation is needed.
   */
  goDown(driver: ZipperDriver, parent: Cxt): void {
    const m0 = driver.memos.get(this);
    if (m0 && m0.startPos === driver.pos) {
      m0.parents.push(parent);
      // Re-flow all values that have already been produced at this position.
      // Each stored value carries an ABSOLUTE derivation identity (root →
      // value), built from m0.derivPath (the base at first descent) + the
      // branch choices within m0's subtree. When re-flowing to a NEW parent
      // that reached this same Mem via a different derivation (e.g. the second
      // `or(a,a)` in `seq(or(a,a), or(a,a))` reached from the first or's
      // branch 0 vs branch 1), re-base the stored path onto the new parent's
      // path. This preserves distinct derivations across shared Mem re-entry
      // (genuine ambiguity) while still collapsing duplicates that share a
      // derivation (a @rule getter re-flowed within ONE derivation):
      // there the new parent's path equals m0's base, so re-basing returns the
      // stored identity unchanged and allocates nothing.
      if (m0.endPos === driver.pos) {
        for (let i = 0; i < m0.values.length; i++) {
          const absPath = m0.valuePaths[i]!;
          parent.goUp(
            driver,
            m0.values[i]!,
            DerivPath.rebase(m0.derivPath, absPath, parent.derivPath),
          );
        }
      }
    } else {
      // Fresh descent (no prior memo at this position for this driver).
      const m = new Mem(driver.pos, [parent], parent.derivPath);
      m.exp = this;
      driver.memos.set(this, m);
      this.descend(driver, m);
    }
  }

  /** Structural derivation step. Subclass-specific. */
  abstract descend(driver: ZipperDriver, m: Mem): void;
}

/* ─── Terminal nodes ─────────────────────────────────────────────────── */

/** Exact single-token match. Semantic value = the matched tag string. */
export class TokExp extends Exp {
  constructor(readonly tok: Tok) {
    super();
  }
  descend(driver: ZipperDriver, m: Mem): void {
    if (driver.currentToken.tag === this.tok.tag) {
      driver.worklist.push({
        mem: m,
        value: driver.currentToken.tag,
        derivPath: m.derivPath,
      });
    }
  }
}

/** Predicate-based single-token match. Semantic value = the matched tag string. */
export class PredTokExp extends Exp {
  constructor(
    readonly pred: (tag: string) => boolean,
    readonly label: string,
  ) {
    super();
  }
  descend(driver: ZipperDriver, m: Mem): void {
    if (this.pred(driver.currentToken.tag)) {
      driver.worklist.push({
        mem: m,
        value: driver.currentToken.tag,
        derivPath: m.derivPath,
      });
    }
  }
}

/* ─── Structural nodes ───────────────────────────────────────────────── */

/** N-ary sequence with a semantic function. `fn` receives child values in order and returns the combined value. */
export class SeqExp extends Exp {
  constructor(
    readonly sym: string,
    readonly children: readonly Exp[],
    readonly fn: (vals: unknown[]) => unknown = (vs) => vs,
  ) {
    super();
  }

  descend(driver: ZipperDriver, m: Mem): void {
    if (this.children.length === 0) {
      driver.completeAt(m, this.fn([]), m.derivPath);
    } else {
      const [head, ...rest] = this.children;
      const m2 = new Mem(m.startPos, [new AltCxt(m, m.derivPath)], m.derivPath);
      head!.goDown(driver, new SeqCxt(m2, this.fn, [], rest, m.derivPath));
    }
  }
}

/** N-ary alternation. `children` is mutable so cyclic grammars can patch it. */
export class AltExp extends Exp {
  constructor(readonly children: Exp[]) {
    super();
  }
  descend(driver: ZipperDriver, m: Mem): void {
    // Each branch is a distinct derivation: extend the base path with the
    // branch index so values from different alternatives carry different
    // derivation identities (preserving genuine ambiguity at the top).
    const base = m.derivPath;
    for (let i = 0; i < this.children.length; i++) {
      this.children[i]!.goDown(driver, new AltCxt(m, base.child(i)));
    }
  }
}

/** ε — always succeeds with a given semantic value. */
export class EpsilonExp<T = unknown> extends Exp {
  constructor(readonly value: T) {
    super();
  }
  descend(driver: ZipperDriver, m: Mem): void {
    driver.completeAt(m, this.value, m.derivPath);
  }
}

/** ∅ — never succeeds. */
export class EmptyExp extends Exp {
  descend(_driver: ZipperDriver, _m: Mem): void {/* no-op */}
}

/** Semantic-action wrapper: applies `fn` to each incoming value. */
export class RedExp<A = unknown, B = unknown> extends Exp {
  constructor(
    readonly inner: Exp,
    readonly fn: (a: A, span: Span) => B,
  ) {
    super();
  }
  descend(driver: ZipperDriver, m: Mem): void {
    this.inner.goDown(
      driver,
      new RedCxt(
        m,
        this.fn as (a: unknown, span: Span) => unknown,
        m.derivPath,
      ),
    );
  }
}

/** Lazy / forward-reference node — forces its thunk on first descend. Required for `@rule` memoisation and cyclic `many()` grammars. */
export class DelayedExp<T = unknown> extends Exp {
  private _forced: Exp | undefined;
  constructor(private readonly thunk: () => Exp) {
    super();
  }

  force(): Exp {
    if (!this._forced) this._forced = this.thunk();
    return this._forced;
  }

  descend(driver: ZipperDriver, m: Mem): void {
    // Descend the forced body directly under this DelayedExp's own Mem,
    // bypassing the body's goDown memo. This prevents the shared forced
    // body's Mem from accumulating parents across different DelayedExp
    // instances: when a @rule getter (e.g., ws) is called at the same
    // position from different call sites, each call site's DelayedExp
    // descends the body independently — the body's goDown re-entry would
    // otherwise re-flow values to the new DelayedExp's Mem, producing
    // duplicate parse results.
    //
    // Left-recursion growth is preserved: when the body references the
    // SAME DelayedExp (via the @rule cache or cyclic many()), that
    // DelayedExp's goDown handles re-entry at the same position
    // (re-flowing seed values). The body's goDown memo is not needed for
    // growth — it operates at the DelayedExp level.
    //
    // Re-entry from multiple call sites can still re-deliver an
    // already-completed value to a new parent. That re-flow is required for
    // left-recursion growth, so it is handled at the top instead of being
    // suppressed here: the engine threads a derivation path (see
    // `Mem.derivPath`/`valuePaths` and `TopCxt`) and the top-level forest
    // dedups by path — values re-flowed within one derivation share a path
    // and collapse, while values from genuinely different AltExp branches
    // (real ambiguity) keep distinct paths and are preserved.
    this.force().descend(driver, m);
  }
}

/**
 * L-attributed bind — the pair-emitting grammar combinator. Parses `first`,
 * then for each value `v`, calls `fn(v)` to get the second parser and parses
 * it. The result is the pair `[v, w]` — the attribute-grammar shape, not a
 * monadic bind in result shape (which would yield only `w`). See the README
 * for L-attributed grammar usage.
 */
export class ChainExp<A = unknown, B = unknown> extends Exp {
  constructor(
    readonly first: Exp,
    readonly fn: (a: A) => Exp,
  ) {
    super();
  }

  descend(driver: ZipperDriver, m: Mem): void {
    this.first.goDown(
      driver,
      new ChainCxt(m, this.fn as (a: unknown) => Exp, m.derivPath),
    );
  }
}

/* ─── Cxt hierarchy ──────────────────────────────────────────────────── */

/** Parent context — knows how to propagate a completed value upward. */
export abstract class Cxt {
  /**
   * Derivation inherited from the parent (down-flow). Extended per branch in
   * `AltExp.descend`; passed through unchanged by other `Cxt`s. The root
   * `TopCxt` carries the driver's root derivation.
   */
  abstract readonly derivPath: DerivPath;
  /**
   * Propagate a completed `value` upward. `derivPath` is the derivation the
   * value was produced under (up-flow) — stored in `Mem.valuePaths` and
   * re-flowed with the value, so duplicates from memo re-entry share a
   * derivation and are collapsed at the top.
   */
  abstract goUp(
    driver: ZipperDriver,
    value: unknown,
    derivPath: DerivPath,
  ): void;
}

/** Outermost: completed values are recognised parses. */
export class TopCxt extends Cxt {
  readonly derivPath: DerivPath;
  constructor(derivPath: DerivPath) {
    super();
    this.derivPath = derivPath;
  }
  goUp(driver: ZipperDriver, value: unknown, derivPath: DerivPath): void {
    // Dedup by derivation identity: values sharing a derivation came from the
    // same path through the grammar (e.g. a @rule getter re-flowed to a second
    // call site) and are cosmetic duplicates — collapse them. Values with
    // distinct derivations came from genuinely different AltExp branches (real
    // ambiguity) and are preserved. One derivation yields one value, so
    // identity alone is a sound dedup key. Derivations are interned, so `Set`
    // membership is pointer equality — O(1).
    if (driver.topPaths.has(derivPath)) return;
    driver.topPaths.add(derivPath);
    driver.topValues.push(value);
  }
}

/** Inside an n-ary sequence: `revLeft` already done (reversed), `right` pending. */
export class SeqCxt extends Cxt {
  readonly derivPath: DerivPath;
  constructor(
    readonly m: Mem,
    readonly fn: (vals: unknown[]) => unknown,
    readonly revLeftVals: readonly unknown[],
    readonly right: readonly Exp[],
    derivPath: DerivPath,
  ) {
    super();
    this.derivPath = derivPath;
  }

  goUp(driver: ZipperDriver, value: unknown, derivPath: DerivPath): void {
    if (this.right.length === 0) {
      // All right-children consumed — compute semantic value. The incoming
      // derivPath carries the accumulated branch choices of all children.
      const vals = [...this.revLeftVals].reverse();
      vals.push(value);
      driver.enqueue(this.m, this.fn(vals), derivPath);
    } else {
      // Move value to the left-done list, dive into the next right child.
      // Carry the accumulated derivPath forward so the next child's AltExp
      // branches extend it (preserving distinct paths across the sequence,
      // e.g. seq(or(a,a), or(a,a)) → 4 distinct derivations).
      const [next, ...restRight] = this.right;
      next!.goDown(
        driver,
        new SeqCxt(
          this.m,
          this.fn,
          [value, ...this.revLeftVals],
          restRight,
          derivPath,
        ),
      );
    }
  }
}

/** Inside an alternation — passes values straight through to the parent mem. Used by `AltExp` and `DelayedExp`. */
export class AltCxt extends Cxt {
  readonly derivPath: DerivPath;
  constructor(readonly m: Mem, derivPath: DerivPath) {
    super();
    this.derivPath = derivPath;
  }
  goUp(driver: ZipperDriver, value: unknown, derivPath: DerivPath): void {
    // Forward the incoming accumulated path (which already includes this
    // branch's index, set as the child's base in goDown, plus any sub-branch
    // extensions below). `this.derivPath` is only the down-flow base for the
    // child; the up-flow path is the child's accumulated `derivPath`.
    driver.enqueue(this.m, value, derivPath);
  }
}

/** L-attributed-bind context: receives `first`'s value, calls `fn` to build the second parser, then flows the pair `[firstVal, secondVal]` upward. */
export class ChainCxt extends Cxt {
  readonly derivPath: DerivPath;
  constructor(
    readonly m: Mem,
    readonly fn: (a: unknown) => Exp,
    derivPath: DerivPath,
  ) {
    super();
    this.derivPath = derivPath;
  }

  goUp(driver: ZipperDriver, value: unknown, derivPath: DerivPath): void {
    // Guard against non-Parser returns from chain callbacks.
    let second: Exp;
    try {
      second = this.fn(value);
    } catch {
      return;
    }
    second.goDown(driver, new ChainSecondCxt(this.m, value, derivPath));
  }
}

/** Second half of `chain`: receives the second parser's value, emits the pair. */
export class ChainSecondCxt extends Cxt {
  readonly derivPath: DerivPath;
  constructor(
    readonly m: Mem,
    readonly firstVal: unknown,
    derivPath: DerivPath,
  ) {
    super();
    this.derivPath = derivPath;
  }
  goUp(driver: ZipperDriver, value: unknown, derivPath: DerivPath): void {
    driver.enqueue(this.m, [this.firstVal, value], derivPath);
  }
}

/** Applies a semantic function to an incoming value, then flows upward. */
export class RedCxt extends Cxt {
  readonly derivPath: DerivPath;
  constructor(
    readonly m: Mem,
    readonly fn: (a: unknown, span: Span) => unknown,
    derivPath: DerivPath,
  ) {
    super();
    this.derivPath = derivPath;
  }
  goUp(driver: ZipperDriver, value: unknown, derivPath: DerivPath): void {
    const start = driver.posToOffset.get(this.m.startPos) ?? 0;
    const end = driver.posToOffset.get(driver.pos) ?? start;
    // Apply the semantic action to the completed value.
    let result: unknown;
    try {
      result = this.fn(value, { start, end });
    } catch {
      return;
    }
    driver.enqueue(this.m, result, derivPath);
  }
}

/* ─── Driver ─────────────────────────────────────────────────────────── */

/** A pending (Mem, value) pair to be propagated up at the next position. */
type WorklistEntry = {
  readonly mem: Mem;
  readonly value: unknown;
  readonly derivPath: DerivPath;
};

/**
 * Owns all per-parse mutable state. A fresh driver per `parse`/`recognize`
 * call makes the engine re-entrant. Memo storage lives here (in `memos`),
 * not on the shared grammar `Exp` nodes, so a nested parse via a fresh driver
 * cannot corrupt an outer parse's in-flight memos.
 */
export class ZipperDriver {
  /**
   * Per-driver memo namespace: maps each grammar `Exp` node to its `Mem` for
   * this parse. Keyed by `Exp` identity. Lives on the driver (not on `Exp`)
   * so each parse — including a nested `_forward`/`parseSegment` re-parse —
   * has its own isolated memo space. Reused across passes only by
   * `reparseIncremental` (which reuses the same driver with `keepMemoMap`).
   */
  readonly memos: Map<Exp, Mem> = new Map();
  /** Pending (Mem, value) pairs to propagate upward at the next position. */
  worklist: WorklistEntry[] = [];
  /**
   * Explicit queue of completions awaiting upward propagation. See
   * {@link completeAt}: ascent is iterative so a long repetition does not
   * consume native stack frames.
   */
  private upWork: WorklistEntry[] = [];
  /** True while {@link completeAt} is draining {@link upWork}. */
  private draining = false;
  /** Completed top-level parse values (the parse forest); reset each pass. */
  topValues: unknown[] = [];
  /**
   * Root of the interned derivation tree for this parse. Every `DerivPath`
   * handed around by this driver descends from it, so letting the driver go
   * releases the whole chain.
   */
  private readonly derivRoot: DerivPath = DerivPath.root();
  /**
   * Derivations already collected at the top this step.
   * Reset alongside `topValues` each step; used by `TopCxt.goUp` to collapse
   * cosmetic duplicates that share a derivation (memo re-flow) while
   * preserving genuine ambiguity (distinct derivations).
   */
  topPaths: Set<DerivPath> = new Set();
  /** Current position sentinel; minted fresh per token step. */
  pos: Pos = freshPos();
  /** The token currently under the cursor, or `T_EOF` before/after the stream. */
  currentToken: Tok = T_EOF;
  /** When true, only track whether a value was produced (not all values). */
  recognizeOnly = false;
  /**
   * Optional derivation sink: when set, `completeAt` records a
   * `{ label, span, value }` record for each `@rule` production completion
   * (those whose owning `Exp` has a `productionLabel`). `undefined` by
   * default → the common `parse()` path pays zero capture overhead (a single
   * branch on `undefined`). Set by `Grammar.parseToTree` (via
   * `parseWithDerivation`) to materialise the derivation.
   *
   * A `seq` number (completion order) is assigned by `parseWithDerivation`
   * when collecting records. Since the engine completes children before
   * parents (bottom-up), a parent's `seq` is always greater than its
   * children's. This lets `buildDerivationTrees` reconstruct the true
   * hierarchy even when multiple productions complete at the same span
   * (e.g. passthrough productions `expr → term → factor`).
   */
  derivationSink:
    | ((
      record: {
        readonly label: string;
        readonly span: Span;
        readonly value?: unknown;
      },
    ) => void)
    | undefined = undefined;
  /** Maps each Pos sentinel to its 0-based character offset in the source. */
  readonly posToOffset: Map<Pos, number> = new Map<Pos, number>();
  /** Reverse lookup: offset → Pos. Maintained alongside {@link posToOffset} for O(1) {@link stepReplay}. */
  readonly offsetToPosMap: Map<number, Pos> = new Map<number, Pos>();
  /**
   * Base offset of the initial position. Defaults to 0; set to a non-zero
   * value (e.g. via {@link withInitialOffset}) when parsing a segment of a
   * larger source so that `posToOffset` — and hence spans in semantic
   * actions — map directly to absolute source coordinates.
   */
  initialOffset = 0;

  /**
   * Set the base offset of the initial position and return `this` for
   * chaining. Use when parsing a segment of a larger source so spans land
   * in absolute coordinates. Must be called before `parse`/`recognize`.
   */
  withInitialOffset(offset: number): this {
    this.initialOffset = offset;
    return this;
  }

  /**
   * Submit one completion for upward propagation.
   *
   * Multiple completions at the same position (different parse trees) are all
   * propagated — this enables full parse forests. In recognizeOnly mode, once a
   * memo has been completed at the current position, additional (semantically
   * distinct) values are suppressed to avoid exponential blowup on ambiguous
   * grammars.
   *
   * Propagation upward is driven from an **explicit queue**, not native
   * recursion. The paper splits descent (`down`) from ascent (`up`); keeping
   * ascent iterative means a run of `n` repetitions — which nests `n` `SeqCxt`
   * frames — does not also need `n` native frames on the way out, so long
   * repetitions are bounded by heap, not by the call stack.
   *
   * **Ordering:** the queue is FIFO, so propagation is breadth-first within a
   * step. This is an implementation detail, not a contract — `parse()` returns
   * a `Set`, so callers must not depend on iteration order beyond it being
   * stable for a given grammar and input.
   */
  completeAt(mem: Mem, value: unknown, derivPath: DerivPath): void {
    this.upWork.push({ mem, value, derivPath });
    if (this.draining) return; // an outer frame will drain the queue
    this.draining = true;
    try {
      for (let i = 0; i < this.upWork.length; i++) {
        const next = this.upWork[i]!;
        this._deliver(next.mem, next.value, next.derivPath);
      }
      this.upWork.length = 0;
    } finally {
      this.upWork.length = 0;
      this.draining = false;
    }
  }

  /**
   * Queue a completed value for upward propagation. Used by `Cxt.goUp`
   * implementations so a local computation can hand its result back to
   * {@link completeAt}'s drain loop instead of recursing into it.
   *
   * @internal
   */
  enqueue(mem: Mem, value: unknown, derivPath: DerivPath): void {
    this.upWork.push({ mem, value, derivPath });
  }

  /**
   * Record one completion on `mem` and hand the value to every parent.
   *
   * A `Cxt` that cannot produce a value (a semantic action that throws, or a
   * `chain` callback that does not yield an `Exp`) simply returns without
   * enqueuing, so that item is dropped and the remaining queue keeps draining.
   * Failures are therefore per-item, not parse-wide.
   */
  private _deliver(mem: Mem, value: unknown, derivPath: DerivPath): void {
    if (this.recognizeOnly && mem.endPos === this.pos) return; // already completed
    mem.endPos = this.pos;
    mem.values.push(value);
    mem.valuePaths.push(derivPath);
    // Derivation capture: record a DerivationRecord for @rule productions.
    // Only Exp nodes with a `productionLabel` (set by @rule via
    // _ruleSlot/_paramRuleSlot) are recorded; combinators contribute
    // spans/children only. The sink is undefined on the default parse()
    // path, so this is a no-op branch. Children complete before parents
    // (bottom-up), so a parent's recorded `seq` is always greater than its
    // children's.
    const sink = this.derivationSink;
    if (
      sink !== undefined && mem.exp !== undefined &&
      mem.exp.productionLabel !== undefined
    ) {
      const start = this.posToOffset.get(mem.startPos) ?? 0;
      const end = this.posToOffset.get(this.pos) ?? start;
      sink({ label: mem.exp.productionLabel, span: { start, end }, value });
    }
    // Broadcast to all parents, re-basing the value's derivation onto each
    // parent's own derivation. The stored `derivPath` is absolute (built from
    // `mem.derivPath` + subtree branch choices); for a parent whose derivation
    // differs from `mem.derivPath` (a shared Mem reached from multiple
    // derivations — genuine ambiguity), re-base onto the parent's. For the
    // parent that triggered this descent the re-base returns the identity
    // unchanged and allocates nothing. This preserves distinct derivations
    // across memo sharing.
    for (const c of mem.parents) {
      c.goUp(
        this,
        value,
        DerivPath.rebase(mem.derivPath, derivPath, c.derivPath),
      );
    }
  }

  /** Consume one token, advancing the worklist by one position. */
  step(token: Tok): void {
    this.currentToken = token;
    const w = this.worklist;
    this.worklist = [];
    this.topValues = [];
    this.topPaths = new Set();
    for (const { mem, value, derivPath } of w) {
      this.completeAt(mem, value, derivPath);
    }
    const next = freshPos();
    const offset = token.offset + 1;
    this.posToOffset.set(next, offset);
    this.offsetToPosMap.set(offset, next);
    this.pos = next;
  }

  /**
   * Recognise `tokens` against the grammar rooted at `start`.
   * Returns `true` iff there is at least one parse.
   *
   * Runs in polynomial time by suppressing duplicate completions at the
   * same position — safe because recognition only needs to know whether
   * a value exists, not all values.
   */
  recognize(start: Exp, tokens: Iterable<Tok>): boolean {
    this._init(start);
    this.recognizeOnly = true; // suppress duplicate completions for polynomial time
    this._runSteps(tokens);
    return this.topValues.length > 0;
  }

  /**
   * Parse `tokens` against the grammar rooted at `start`.
   * Returns the set of all semantic values (parse forest).
   */
  parse<T>(start: Exp, tokens: Iterable<Tok>): Set<T> {
    this._init(start);
    this._runSteps(tokens);
    return new Set(this.topValues as T[]);
  }

  /**
   * Parse `tokens` while capturing the derivation as a list of
   * {@link DerivationRecord}s (one per `@rule` production completion).
   * Returns the parse forest and the captured records.
   *
   * The sink is set before parsing and cleared after, so the default
   * `parse()`/`recognize()` paths are unaffected. Only `@rule` productions
   * (whose `Exp.productionLabel` is set) are recorded; combinators contribute
   * spans/children only.
   */
  parseWithDerivation<T>(
    start: Exp,
    tokens: Iterable<Tok>,
  ): {
    readonly forest: Set<T>;
    readonly records: readonly {
      readonly label: string;
      readonly span: Span;
      readonly value?: unknown;
      readonly seq: number;
    }[];
  } {
    let seq = 0;
    const records: {
      label: string;
      span: Span;
      value?: unknown;
      seq: number;
    }[] = [];
    this.derivationSink = (r) => records.push({ ...r, seq: seq++ });
    this._init(start);
    this._runSteps(tokens);
    this.derivationSink = undefined;
    return { forest: new Set(this.topValues as T[]), records };
  }

  /** Drain `tokens` through the engine, then flush with EOF. */
  private _runSteps(tokens: Iterable<Tok>): void {
    for (const t of tokens) this.step(t);
    // EOF flush: drain any final reductions to the top.
    this.step(T_EOF);
  }

  /**
   * Initialise the driver for a stepwise parse rooted at `start`.
   *
   * This is the entry point for the **token-stream API** — the
   * derivative-as-continuation primitive. After `init`, call {@link step}
   * once per token (feeding input as it arrives), then {@link flushEof} to
   * drain final reductions, then {@link forest} to read the results. The
   * live driver is the resumable continuation: pause when input is
   * exhausted, resume when more arrives — no snapshot needed.
   *
   * @param start  The grammar's root `Exp` to drive.
   * @param options  Optional configuration.
   * @param options.keepMemoMap  When `true`, preserve the existing
   *   `posToOffset`/`offsetToPosMap` so {@link stepReplay} can reuse prior-pass
   *   `Pos` sentinels for memo hits. Used by {@link Grammar.reparseIncremental}.
   *   Default `false` (clears the maps for a fresh pass).
   */
  init(start: Exp, options?: { readonly keepMemoMap?: boolean }): void {
    this._init(start, options?.keepMemoMap ?? false);
  }

  /**
   * Flush the engine with an EOF token, draining any final reductions to
   * the top. Call after the last {@link step} to complete the parse.
   */
  flushEof(): void {
    this.step(T_EOF);
  }

  /**
   * Return the parse forest accumulated so far. Each call returns a fresh
   * snapshot `Set` of the values produced at the top. For a stepwise parse,
   * call after {@link flushEof} for the final result, or mid-stream for
   * partial results.
   */
  forest<T>(): Set<T> {
    return new Set(this.topValues as T[]);
  }

  /* ── Incremental memo reuse ──────────────────────────────────────── */
  //
  // The derivative's self-containment means re-parsing an unchanged prefix
  // reaches the same `Exp` nodes at the same positions — so `Exp.m` memos
  // from the prior pass are still valid. The key to reusing them: the memo
  // hit test is `m0.startPos === driver.pos` (object identity of `Pos`). A
  // fresh `step` mints a new `Pos`, breaking the match. `stepReplay` instead
  // looks up the existing `Pos` for the token's offset (if present) and
  // reuses it, so prior-pass memos hit. Only the edited region (new offsets)
  // mints fresh `Pos`.

  /**
   * Consume one token, reusing the existing `Pos` for `token.offset` if the
   * driver has already visited that offset in a prior pass. This lets
   * `Exp.m` memos from the prior pass hit on the unchanged prefix, so only
   * the edited region is re-derived — O(affected region) re-parsing.
   *
   * Use this instead of {@link step} when re-parsing after a small edit:
   * feed the unchanged prefix tokens via `stepReplay` (memo hits), then feed
   * the edited-region tokens via {@link step} (fresh `Pos`, re-derive), then
   * the unchanged suffix via `stepReplay` again.
   */
  stepReplay(token: Tok): void {
    this.currentToken = token;
    const w = this.worklist;
    this.worklist = [];
    this.topValues = [];
    this.topPaths = new Set();
    for (const { mem, value, derivPath } of w) {
      this.completeAt(mem, value, derivPath);
    }
    // Reuse the existing Pos for this offset if present; else mint fresh.
    const offset = token.offset + 1;
    const existing = this.offsetToPosMap.get(offset);
    if (existing) {
      this.pos = existing;
    } else {
      const next = freshPos();
      this.posToOffset.set(next, offset);
      this.offsetToPosMap.set(offset, next);
      this.pos = next;
    }
  }

  private _init(start: Exp, keepMemoMap = false): void {
    this.topValues = [];
    // Reset to full-forest mode so a reused driver doesn't leak the
    // recognize() suppression flag into a later parse().
    this.recognizeOnly = false;
    if (!keepMemoMap) {
      this.posToOffset.clear();
      this.offsetToPosMap.clear();
      this.memos.clear();
    }
    const initialPos = freshPos();
    this.posToOffset.set(initialPos, this.initialOffset);
    this.offsetToPosMap.set(this.initialOffset, initialPos);
    this.pos = initialPos;
    this.currentToken = T_EOF;
    // Bootstrap: a top-level Mem collects the result; a SeqCxt descends into
    // `start` on the first step(). The seed dummy value lands at index 0, so
    // fn extracts index 1. The root derivation is the driver's interned root,
    // extended per AltExp branch during the parse.
    const root = this.derivRoot;
    const mTop = new Mem(P_BOTTOM, [new TopCxt(root)], root);
    const mSeq = new Mem(P_BOTTOM, [
      new SeqCxt(mTop, (vs) => vs[1]!, [], [start], root),
    ], root);
    this.worklist = [{ mem: mSeq, value: undefined, derivPath: root }];
  }
}

/** Stand-alone recognition entry point — convenience wrapper around a fresh `ZipperDriver`. */
export function recognize(tokens: Iterable<Tok>, start: Exp): boolean {
  return new ZipperDriver().recognize(start, tokens);
}
