// SPDX-License-Identifier: MIT
// The JSPI polyfill on a small Asyncify-transformed module: fibers, deep stacks, sync returns,
// rejections, i64 results and unkernel's pattern (a task parks itself and wakes another).
import { test } from "node:test";
import assert from "node:assert/strict";
import binaryen from "binaryen";
import { installJspiPolyfill, stats } from "../src/jspi-polyfill.mjs";
import { transform } from "../src/transform.mjs";

const WAT = `
(module
  (import "env" "switch" (func $switch (param i32) (result i32)))
  (import "env" "log" (func $log (param i32 i32)))
  (import "env" "wide" (func $wide (param i32) (result i64)))
  (memory (export "memory") 1)
  ;; Suspends at the bottom of a recursion; every level keeps a local across the suspension.
  (func $deep (param $id i32) (param $depth i32) (result i32)
    (local $keep i32)
    (local.set $keep (i32.mul (local.get $depth) (i32.const 1000)))
    (if (result i32) (i32.eqz (local.get $depth))
      (then (call $switch (local.get $id)))
      (else (i32.add
        (call $deep (local.get $id) (i32.sub (local.get $depth) (i32.const 1)))
        (local.get $keep)))))
  (func (export "task") (param $id i32) (param $n i32) (param $depth i32) (result i32)
    (local $i i32) (local $acc i32)
    (loop $l
      (local.set $acc (i32.add (local.get $acc) (call $deep (local.get $id) (local.get $depth))))
      (call $log (local.get $id) (local.get $i))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $l (i32.lt_u (local.get $i) (local.get $n))))
    (local.get $acc))
  (func (export "wide_task") (result i64) (call $wide (i32.const 7)))
  (func (export "plain") (param i32) (result i32) (i32.add (local.get 0) (i32.const 1)))
)`;

const DEPTH = 5;
const LEVELS = 1000 * (DEPTH * (DEPTH + 1)) / 2; // what the recursion adds on top of switch()

function buildModule() {
	const m = binaryen.parseText(WAT);
	const bytes = m.emitBinary();
	m.dispose();
	const out = transform(binaryen, bytes, {
		suspending: ["env.switch", "env.wide"],
		scratchOffset: 1024,
		scratchBytes: 16384,
		debugInfo: false,
	});
	return new WebAssembly.Module(out.bytes);
}

assert.equal(installJspiPolyfill({ force: true }), "polyfill");
const module = buildModule();

async function instance(env) {
	const imports = { env: { log: () => {}, wide: () => 0n, switch: () => 0, ...env } };
	return WebAssembly.instantiate(module, imports);
}

test("two fibers interleave and keep their locals", async () => {
	const logs = [];
	const inst = await instance({
		switch: new WebAssembly.Suspending((id) => new Promise((r) => setTimeout(() => r(id * 10), 0))),
		log: (id, i) => logs.push(`${id}:${i}`),
	});
	const task = WebAssembly.promising(inst.exports.task);
	const [a, b] = await Promise.all([task(1, 3, DEPTH), task(2, 3, DEPTH)]);
	assert.equal(a, 3 * (10 + LEVELS));
	assert.equal(b, 3 * (20 + LEVELS));
	assert.deepEqual(logs, ["1:0", "2:0", "1:1", "2:1", "1:2", "2:2"]);
});

test("a Suspending import that returns a plain value does not suspend", async () => {
	const before = stats.suspends;
	const inst = await instance({ switch: new WebAssembly.Suspending((id) => id + 1) });
	const r = await WebAssembly.promising(inst.exports.task)(4, 5, DEPTH);
	assert.equal(r, 5 * (5 + LEVELS));
	assert.equal(stats.suspends, before);
});

test("a rejection rejects the fiber and leaves the instance usable", async () => {
	let fail = true;
	const inst = await instance({
		switch: new WebAssembly.Suspending((id) => (fail ? Promise.reject(new Error("boom")) : Promise.resolve(id))),
	});
	const task = WebAssembly.promising(inst.exports.task);
	await assert.rejects(task(1, 2, DEPTH), /boom/);
	fail = false;
	assert.equal(await task(3, 2, DEPTH), 2 * (3 + LEVELS));
	assert.equal(inst.exports.asyncify_get_state(), 0);
});

test("an i64 suspending import", async () => {
	const inst = await instance({ wide: new WebAssembly.Suspending((x) => Promise.resolve(BigInt(x) * 6n)) });
	assert.equal(await WebAssembly.promising(inst.exports.wide_task)(), 42n);
});

test("new WebAssembly.Instance and plain exports", async () => {
	const inst = new WebAssembly.Instance(module, {
		env: { log: () => {}, wide: () => 0n, switch: new WebAssembly.Suspending(() => Promise.resolve(1)) },
	});
	assert.ok(inst instanceof WebAssembly.Instance);
	assert.equal(inst.exports.plain(41), 42);
	assert.equal(await WebAssembly.promising(inst.exports.task)(1, 1, 0), 1);
});

test("suspending outside promising() throws", async () => {
	const inst = await instance({ switch: new WebAssembly.Suspending(() => Promise.resolve(1)) });
	assert.throws(() => inst.exports.task(1, 1, 0), /outside a promising/);
	assert.equal(inst.exports.asyncify_get_state(), 0);
});

test("unkernel's pattern: a task parks itself and wakes the next one", async () => {
	const N = 6;
	const ROUNDS = 25;
	const parked = new Map();
	const done = new Set();
	const got = new Map();
	const order = new Map();
	let running = 0;
	const wake = (to, value) => {
		const r = parked.get(to);
		parked.delete(to);
		got.set(to, (got.get(to) ?? 0) + value);
		r(value);
	};
	// Round robin, the task itself last: with one task left it wakes itself.
	const nextParked = (from) => {
		for (let k = 1; k <= N; k++) {
			const id = ((from - 1 + k) % N) + 1;
			if (parked.has(id)) return id;
		}
	};
	// One CPU: someone is woken only when every live task is parked.
	const schedule = (from) => {
		if (parked.size && parked.size === N - done.size) wake(nextParked(from), from);
	};
	const inst = await instance({
		switch: new WebAssembly.Suspending((id) => {
			assert.equal(++running, 1, "two tasks ran at once");
			const p = new Promise((r) => parked.set(id, r));
			running--;
			schedule(id);
			return p;
		}),
		log: (id, i) => {
			const last = order.get(id) ?? -1;
			assert.equal(i, last + 1, `task ${id} skipped a round`);
			order.set(id, i);
		},
	});
	const task = WebAssembly.promising(inst.exports.task);
	const results = [];
	for (let id = 1; id <= N; id++) {
		results.push(task(id, ROUNDS, DEPTH).then((r) => {
			done.add(id);
			schedule(id);
			return r;
		}));
	}
	const out = await Promise.all(results);
	for (let id = 1; id <= N; id++) {
		assert.equal(order.get(id), ROUNDS - 1);
		assert.equal(out[id - 1], (got.get(id) ?? 0) + ROUNDS * LEVELS);
	}
	assert.ok(stats.maxSavedBytes > 0 && stats.maxSavedBytes < 16384);
});
