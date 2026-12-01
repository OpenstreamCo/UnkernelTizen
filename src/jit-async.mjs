// SPDX-License-Identifier: MIT
/**
 * unkernel's JIT on a browser's main thread, where Chrome refuses synchronous
 * new WebAssembly.Module() / Instance() of more than 4 KB.
 *
 * kwemu asks the host to compile a block into a slot of the kernel's function table and calls it
 * there; the SDK's JitHost compiles synchronously, so on the main thread most blocks fail and stay
 * interpreted. This keeps the SDK as it is and changes what the engine hands it:
 *
 * - A large synchronous compile gets a stub module instead (same imports, env.memory and
 *   env.table, and the same export f(i64 x, i64 cpu, i64 irqp, i64 jl) -> i64), while the real
 *   bytes compile asynchronously. The stub returns jl << 8: "handed back before op 0, nothing
 *   retired", so kwemu's tier.run interprets that pass (tier.zig: jitcore.enter sets
 *   jit.cur = the block before the call, so the hand-back refers to the right block).
 * - WebAssembly.Table.prototype.set notes the slot the JitHost puts the stub into.
 * - When the real module is ready it replaces the stub, only if that same stub is still in the
 *   slot: kwemu may have freed the slot or compiled another block into it meanwhile.
 *
 * Install after installJspiPolyfill() and before the kernel is created. By default only on a
 * window's main thread (workers and Node have no such limit); force for tests.
 */

const SYNC_LIMIT = 4096;

// (module (import "env" "memory" (memory 0)) (import "env" "table" (table 0 funcref))
//   (func (export "f") (param i64 i64 i64 i64) (result i64) local.get 3 i64.const 8 i64.shl))
// Built in code below so the imports can match the JIT modules' (memory64/table64 or not).
function stubBytes(memory64, table64) {
	const str = (s) => [s.length, ...Array.from(s, (c) => c.charCodeAt(0))];
	const section = (id, body) => [id, ...leb(body.length), ...body];
	const leb = (n) => {
		const out = [];
		do {
			let b = n & 0x7f;
			n >>>= 7;
			if (n) b |= 0x80;
			out.push(b);
		} while (n);
		return out;
	};
	const type = section(1, [1, 0x60, 4, 0x7e, 0x7e, 0x7e, 0x7e, 1, 0x7e]);
	const memLimits = memory64 ? [0x04, 0] : [0x00, 0];
	const tableLimits = table64 ? [0x04, 0] : [0x00, 0];
	const imports = section(2, [2, ...str("env"), ...str("memory"), 0x02, ...memLimits, ...str("env"), ...str("table"), 0x01, 0x70, ...tableLimits]);
	const funcs = section(3, [1, 0]);
	const exports = section(7, [1, ...str("f"), 0x00, 0]);
	const body = [0, 0x20, 3, 0x42, 8, 0x86, 0x0b]; // no locals; local.get 3; i64.const 8; i64.shl; end
	const code = section(10, [1, body.length, ...body]);
	return new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...type, ...imports, ...funcs, ...exports, ...code]);
}

export const asyncJitStats = { deferred: 0, installed: 0, stale: 0, failed: 0 };

export function installAsyncJit({ force = false, syncLimit = SYNC_LIMIT, log = () => {} } = {}) {
	const W = globalThis.WebAssembly;
	const onMainThread = typeof window !== "undefined" && typeof document !== "undefined";
	if (!force && !onMainThread) return false;
	if (W.Module.__asyncJit) return true;

	const OrigModule = W.Module;
	const OrigInstance = W.Instance;
	const stubModules = new Map(); // "memory64,table64" -> compiled stub Module
	const pendingByStubModule = new WeakMap(); // stub Module object handed out -> real compile promise
	const pendingByStubFn = new WeakMap(); // stub f -> { real: Promise<Module>, imports }

	function stubFor(realBytes) {
		// The JIT's modules import a memory and a table; mirror whether they are 64-bit from the
		// real module's import section (parsed only as far as needed).
		let memory64 = false;
		let table64 = false;
		try {
			const info = importLimits(realBytes);
			memory64 = info.memory64;
			table64 = info.table64;
		} catch (e) {}
		const key = `${memory64},${table64}`;
		let mod = stubModules.get(key);
		if (!mod) {
			mod = new OrigModule(stubBytes(memory64, table64));
			stubModules.set(key, mod);
		}
		return mod;
	}

	function Module(bytes) {
		if (!new.target) throw new TypeError("WebAssembly.Module must be called with new");
		const n = bytes && (bytes.byteLength ?? bytes.length);
		if (!(n > syncLimit)) return new OrigModule(bytes);
		// A copy now: the caller's buffer (the guest's memory) changes as soon as we return.
		const copy = new Uint8Array(bytes.buffer ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : bytes).slice();
		const stub = stubFor(copy);
		// A handle of its own per large compile, so the Instance step finds this compile's bytes
		// (the stub Module itself is shared). Only the JitHost ever sees it.
		const handle = Object.create(OrigModule.prototype);
		pendingByStubModule.set(handle, { real: W.compile(copy), stub });
		asyncJitStats.deferred++;
		return handle;
	}
	Module.prototype = OrigModule.prototype;
	for (const k of ["imports", "exports", "customSections"]) Module[k] = OrigModule[k];
	Module.__asyncJit = true;

	function Instance(module, imports) {
		if (!new.target) throw new TypeError("WebAssembly.Instance must be called with new");
		const p = pendingByStubModule.get(module);
		if (!p) return new OrigInstance(module, imports);
		const inst = new OrigInstance(p.stub, imports);
		pendingByStubFn.set(inst.exports.f, { real: p.real, imports });
		return inst;
	}
	Instance.prototype = OrigInstance.prototype;

	const origSet = W.Table.prototype.set;
	W.Table.prototype.set = function (index, value) {
		const r = origSet.apply(this, arguments);
		const p = value && pendingByStubFn.get(value);
		if (p) {
			pendingByStubFn.delete(value);
			const table = this;
			p.real
				.then((mod) => W.instantiate(mod, p.imports))
				.then((inst) => {
					if (table.get(index) !== value) {
						asyncJitStats.stale++;
						return;
					}
					origSet.call(table, index, inst.exports.f);
					asyncJitStats.installed++;
				})
				.catch((e) => {
					asyncJitStats.failed++;
					log(`[jit-async] slot ${index}: ${e && e.message}`);
				});
		}
		return r;
	};

	const define = (name, value) => Object.defineProperty(W, name, { value, writable: true, configurable: true, enumerable: false });
	define("Module", Module);
	define("Instance", Instance);
	return true;
}

/** Whether a module's imported memory and table are 64-bit (import section, limits flag 0x04). */
function importLimits(bytes) {
	let p = 8;
	const u = () => {
		let r = 0;
		let s = 0;
		let b;
		do {
			b = bytes[p++];
			r += (b & 0x7f) * 2 ** s;
			s += 7;
		} while (b & 0x80);
		return r;
	};
	const out = { memory64: false, table64: false };
	while (p < bytes.length) {
		const id = bytes[p++];
		const size = u();
		const end = p + size;
		if (id === 2) {
			for (let n = u(); n > 0; n--) {
				p += u(); // module name
				p += u(); // field name
				const kind = bytes[p++];
				if (kind === 0) u();
				else if (kind === 1) {
					p++; // reftype
					const flags = bytes[p++];
					if (flags & 0x04) out.table64 = true;
					u();
					if (flags & 1) u();
				} else if (kind === 2) {
					const flags = bytes[p++];
					if (flags & 0x04) out.memory64 = true;
					u();
					if (flags & 1) u();
				} else if (kind === 3) {
					p += 2;
				}
			}
			return out;
		}
		p = end;
	}
	return out;
}
