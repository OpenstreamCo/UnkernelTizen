// SPDX-License-Identifier: MIT
// The transform: memory.size shrunk like unkernel's head.S, custom sections kept, metadata written.
import { test } from "node:test";
import assert from "node:assert/strict";
import binaryen from "binaryen";
import { customSection, listSections, transform } from "../src/transform.mjs";
import { readMeta } from "../src/jspi-polyfill.mjs";

// Like head.S: memory_end = memory.size * 64 KiB, stored at address 16.
const WAT = `
(module
  (import "env" "memory" (memory 1))
  (import "env" "sleep" (func $sleep (result i32)))
  (func (export "_start")
    (i32.store (i32.const 16) (i32.mul (memory.size) (i32.const 65536))))
  (func (export "other") (result i32) (call $sleep))
)`;

function input() {
	const m = binaryen.parseText(WAT);
	const bytes = m.emitBinary();
	m.dispose();
	const extra = [customSection("unkernel.cmdline", new TextEncoder().encode("console=hvc0")), customSection("drop.me", new Uint8Array([1]))];
	const out = new Uint8Array(bytes.length + extra.reduce((a, s) => a + s.length, 0));
	out.set(bytes);
	let o = bytes.length;
	for (const s of extra) {
		out.set(s, o);
		o += s.length;
	}
	return out;
}

test("memory.size is shrunk in _start and sections are kept", () => {
	const { bytes, meta } = transform(binaryen, input(), {
		suspending: ["env.sleep"],
		reservePages: 1,
		memorySizeExports: ["_start"],
		keepSections: ["unkernel.cmdline"],
		debugInfo: false,
	});
	assert.deepEqual(meta.results, { "env.sleep": "i32" });
	assert.equal(meta.scratchBytes, 65536);
	const names = listSections(bytes).filter((s) => s.id === 0).map((s) => s.name);
	assert.ok(names.includes("unkernel.cmdline"));
	assert.ok(!names.includes("drop.me"));

	const module = new WebAssembly.Module(bytes);
	assert.deepEqual(readMeta(module), meta);
	assert.equal(new TextDecoder().decode(WebAssembly.Module.customSections(module, "unkernel.cmdline")[0]), "console=hvc0");
	const memory = new WebAssembly.Memory({ initial: 4, maximum: 4 });
	const inst = new WebAssembly.Instance(module, { env: { memory, sleep: () => 0 } });
	inst.exports._start();
	assert.equal(new DataView(memory.buffer).getUint32(16, true), 3 * 65536);
	for (const k of ["asyncify_get_state", "asyncify_start_unwind", "asyncify_stop_unwind", "asyncify_start_rewind", "asyncify_stop_rewind"]) {
		assert.equal(typeof inst.exports[k], "function", k);
	}
});

test("a wrong memory.size count is an error", () => {
	assert.throws(() => transform(binaryen, input(), {
		suspending: ["env.sleep"],
		reservePages: 1,
		memorySizeExports: ["other"],
		debugInfo: false,
	}), /expected 1 memory.size, found 0/);
});
