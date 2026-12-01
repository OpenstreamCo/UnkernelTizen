// SPDX-License-Identifier: MIT
// The yield guard: a task whose suspending import keeps answering at once must still let timers
// (and so the host's I/O) run while it goes.
import { test } from "node:test";
import assert from "node:assert/strict";
import binaryen from "binaryen";
import { installJspiPolyfill } from "../src/jspi-polyfill.mjs";
import { guardStats, installYieldGuard } from "../src/yield-guard.mjs";
import { transform } from "../src/transform.mjs";

const WAT = `
(module
  (import "env" "poll" (func $poll (result i32)))
  (memory (export "memory") 1)
  (func (export "spin") (param $n i32) (result i32)
    (local $i i32) (local $acc i32)
    (loop $l
      (local.set $acc (i32.add (local.get $acc) (call $poll)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $l (i32.lt_u (local.get $i) (local.get $n))))
    (local.get $acc))
)`;

function build() {
	const m = binaryen.parseText(WAT);
	const bytes = m.emitBinary();
	m.dispose();
	return new WebAssembly.Module(transform(binaryen, bytes, {
		suspending: ["env.poll"],
		scratchOffset: 1024,
		scratchBytes: 4096,
		debugInfo: false,
	}).bytes);
}

test("timers run while a suspending import keeps answering at once", async () => {
	installJspiPolyfill({ force: true });
	assert.equal(installYieldGuard({ budgetMs: 4 }), true);
	const inst = await WebAssembly.instantiate(build(), { env: { poll: new WebAssembly.Suspending(() => 1) } });
	let timerAt = 0;
	setTimeout(() => (timerAt = performance.now()), 0);
	const N = 3_000_000;
	const r = await WebAssembly.promising(inst.exports.spin)(N);
	const doneAt = performance.now();
	assert.equal(r, N);
	assert.ok(guardStats.yields > 0, "the guard never yielded");
	assert.ok(timerAt > 0 && timerAt < doneAt, "the timer did not run before the spin ended");
});
