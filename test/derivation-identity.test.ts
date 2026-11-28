/**
 * Unit tests for `DerivPath` — the interned derivation identity used to
 * distinguish genuine ambiguity from cosmetic duplicates.
 *
 * `rebase` is the subtle part: it re-homes an absolute derivation onto a
 * different base when the same memo is reached along another derivation. These
 * tests pin its semantics directly, because the engine-level tests only
 * observe the collapsed result.
 */

import { assert, assertEquals } from "@std/assert";
import { DerivPath } from "../src/zipper.ts";

Deno.test("DerivPath — child identities are interned", () => {
  const root = DerivPath.root();
  assertEquals(root.child(0), root.child(0));
  assertEquals(root.child(0).child(1), root.child(0).child(1));
  assert(root.child(0) !== root.child(1));
});

Deno.test("DerivPath — depth tracks the chain length", () => {
  const root = DerivPath.root();
  assertEquals(root.depth, 0);
  assertEquals(root.child(2).depth, 1);
  assertEquals(root.child(2).child(0).child(1).depth, 3);
});

Deno.test("DerivPath — rebase is identity when the base is unchanged", () => {
  const root = DerivPath.root();
  const base = root.child(0);
  const abs = base.child(1).child(2);
  // The common case: a memo re-entered under the derivation it was built for.
  assertEquals(DerivPath.rebase(base, abs, base), abs);
});

Deno.test("DerivPath — rebase re-homes onto a different base", () => {
  const root = DerivPath.root();
  const base = root.child(0);
  const other = root.child(1);
  const abs = base.child(3).child(4);

  // `abs` = base.3.4; re-homed onto `other` it becomes other.3.4.
  const rebased = DerivPath.rebase(base, abs, other);
  assertEquals(rebased, other.child(3).child(4));
  assertEquals(rebased.depth, other.depth + 2);
});

Deno.test("DerivPath — rebase leaves a path that is not below the base alone", () => {
  const root = DerivPath.root();
  const base = root.child(0);
  const unrelated = root.child(1).child(2);

  // `unrelated` does not descend from `base`, so it is already absolute.
  assertEquals(DerivPath.rebase(base, unrelated, root.child(5)), unrelated);
});
