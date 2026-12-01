// SPDX-License-Identifier: MIT
/**
 * JSPI (WebAssembly.Suspending / WebAssembly.promising) for engines that do not have it,
 * built on Binaryen's Asyncify.
 *
 * JSPI suspends a whole Wasm stack, which plain JavaScript cannot do. Asyncify instead rewrites the
 * module so that it can unwind its own stack into a buffer and rebuild it later. This file supplies
 * the JSPI API on top of that, so code written for JSPI (unkernel's SDK) runs unchanged:
 *
 * - The module must have been transformed (scripts/transform.mjs): Asyncify run with the
 *   suspending imports listed, and a "jspi-polyfill" custom section that says where the scratch
 *   buffer is and what each suspending import returns.
 * - Each call of a promising() export is a fiber: a logical stack. When a Suspending import returns
 *   a promise, the fiber unwinds into the scratch buffer, the used bytes are copied out to a
 *   JavaScript array, and the fiber waits. When the promise settles, the bytes are copied back and
 *   the export is called again in rewind mode, which rebuilds the stack and returns the value from
 *   the import. Only one buffer is needed because only one fiber runs at a time.
 * - A rejected promise rejects the fiber's promise. JSPI would throw it into Wasm instead, which is
 *   the same thing for modules without Wasm exception handling (unkernel has none).
 *
 * Written for old engines (Chromium 94 on Tizen 7): ES2020, no newer APIs.
 */

export const META_SECTION = "jspi-polyfill";

const NORMAL = 0;
const UNWINDING = 1;
const REWINDING = 2;
const ASYNCIFY_EXPORTS = [
	"asyncify_get_state",
	"asyncify_start_unwind",
	"asyncify_stop_unwind",
	"asyncify_start_rewind",
	"asyncify_stop_rewind",
];

const FN = Symbol("jspi-polyfill.fn");
const POLYFILL = Symbol.for("jspi-polyfill");
/** Export function -> state of the instance it belongs to. */
const instanceStates = new WeakMap();

export const stats = {
	suspends: 0,
	syncReturns: 0,
	savedBytes: 0,
	maxSavedBytes: 0,
	fibers: 0,
};

export class Suspending {
	constructor(fn) {
		if (typeof fn !== "function") throw new TypeError("WebAssembly.Suspending: the argument must be a function");
		this[FN] = fn;
	}
}
Suspending[POLYFILL] = true;

function isThenable(v) {
	return v !== null && (typeof v === "object" || typeof v === "function") && typeof v.then === "function";
}

function hasSuspending(imports) {
	if (!imports || typeof imports !== "object") return false;
	for (const ns of Object.keys(imports)) {
		const o = imports[ns];
		if (!o || typeof o !== "object") continue;
		for (const name of Object.keys(o)) if (o[name] instanceof Suspending) return true;
	}
	return false;
}

/** The metadata the transform wrote into the module, or null. */
export function readMeta(module) {
	const secs = WebAssembly.Module.customSections(module, META_SECTION);
	if (!secs.length) return null;
	return JSON.parse(new TextDecoder().decode(secs[0]));
}

function dummyResult(type) {
	if (type === "i64") return BigInt(0);
	if (type === "none") return undefined;
	return 0;
}

function resetAsyncify(ex) {
	try {
		const s = ex.asyncify_get_state();
		if (s === UNWINDING) ex.asyncify_stop_unwind();
		else if (s === REWINDING) ex.asyncify_stop_rewind();
	} catch (e) {
		// The instance is broken anyway; leave the error that got us here to the caller.
	}
}

/** The scratch buffer: an asyncify data header {current, end} followed by the data. */
function scratch(state) {
	if (!state.scratch) {
		const m = state.meta;
		const len = state.memory.buffer.byteLength;
		const at = typeof m.scratchOffset === "number" ? m.scratchOffset : len - m.scratchBytes;
		if (at < 0 || at + m.scratchBytes > len) throw new WebAssembly.RuntimeError("jspi-polyfill: the scratch buffer does not fit in memory");
		state.scratch = at;
		state.scratchEnd = at + m.scratchBytes;
	}
	return state.scratch;
}

function suspendingImport(state, fn, resultType) {
	const dummy = dummyResult(resultType);
	return function () {
		const ex = state.exports;
		if (ex.asyncify_get_state() === REWINDING) {
			// The stack is rebuilt: hand the fiber its value and carry on normally.
			ex.asyncify_stop_rewind();
			const fiber = state.current;
			const v = fiber.value;
			fiber.value = undefined;
			return v;
		}
		const fiber = state.current;
		if (!fiber) throw new WebAssembly.RuntimeError("jspi-polyfill: a Suspending import was called outside a promising() export");
		const r = fn.apply(undefined, arguments);
		if (!isThenable(r)) {
			stats.syncReturns++;
			return r;
		}
		stats.suspends++;
		fiber.pending = r;
		const at = scratch(state);
		const dv = new DataView(state.memory.buffer);
		dv.setUint32(at, at + 8, true);
		dv.setUint32(at + 4, state.scratchEnd, true);
		ex.asyncify_start_unwind(at);
		return dummy;
	};
}

function runFiber(state, fn, args) {
	stats.fibers++;
	const ex = state.exports;
	const fiber = { saved: null, value: undefined, pending: null };
	return new Promise(function (resolve, reject) {
		function step() {
			const outer = state.current;
			state.current = fiber;
			let result;
			try {
				result = fn.apply(undefined, args);
			} catch (e) {
				state.current = outer;
				resetAsyncify(ex);
				reject(e);
				return;
			}
			state.current = outer;
			if (ex.asyncify_get_state() !== UNWINDING) {
				resolve(result);
				return;
			}
			ex.asyncify_stop_unwind();
			const at = state.scratch;
			const cur = new DataView(state.memory.buffer).getUint32(at, true);
			const n = cur - (at + 8);
			fiber.saved = new Uint8Array(state.memory.buffer, at + 8, n).slice();
			stats.savedBytes += n;
			if (n > stats.maxSavedBytes) stats.maxSavedBytes = n;
			const pending = fiber.pending;
			fiber.pending = null;
			Promise.resolve(pending).then(function (v) {
				fiber.value = v;
				resume();
			}, function (e) {
				fiber.saved = null;
				reject(e);
			});
		}
		function resume() {
			const at = state.scratch;
			const saved = fiber.saved;
			fiber.saved = null;
			new Uint8Array(state.memory.buffer).set(saved, at + 8);
			const dv = new DataView(state.memory.buffer);
			dv.setUint32(at, at + 8 + saved.length, true);
			dv.setUint32(at + 4, state.scratchEnd, true);
			ex.asyncify_start_rewind(at);
			step();
		}
		step();
	});
}

export function promising(fn) {
	if (typeof fn !== "function") throw new TypeError("WebAssembly.promising: the argument must be a function");
	const state = instanceStates.get(fn);
	if (!state) {
		// Not from a transformed instance: it can never suspend, so only the promise is left.
		return function () {
			try {
				return Promise.resolve(fn.apply(undefined, arguments));
			} catch (e) {
				return Promise.reject(e);
			}
		};
	}
	return function () {
		return runFiber(state, fn, Array.prototype.slice.call(arguments));
	};
}
promising[POLYFILL] = true;

/** Swap Suspending imports for their Asyncify wrappers. Null when the imports have none. */
function prepare(module, imports) {
	if (!hasSuspending(imports)) return null;
	const meta = readMeta(module);
	if (!meta) {
		throw new WebAssembly.LinkError(`jspi-polyfill: the module has Suspending imports but no "${META_SECTION}" section: it was not transformed with Asyncify`);
	}
	const state = { meta, exports: null, memory: null, scratch: 0, scratchEnd: 0, current: null };
	const wrapped = {};
	for (const ns of Object.keys(imports)) {
		const src = imports[ns];
		if (!src || typeof src !== "object") {
			wrapped[ns] = src;
			continue;
		}
		const dst = {};
		for (const name of Object.keys(src)) {
			const v = src[name];
			if (v instanceof Suspending) {
				const key = ns + "." + name;
				if (!Object.prototype.hasOwnProperty.call(meta.results, key)) {
					throw new WebAssembly.LinkError(`jspi-polyfill: ${key} is a Suspending import, but the module was not transformed to suspend there`);
				}
				dst[name] = suspendingImport(state, v[FN], meta.results[key]);
			} else dst[name] = v;
		}
		wrapped[ns] = dst;
	}
	for (const imp of WebAssembly.Module.imports(module)) {
		if (imp.kind === "memory" && imports[imp.module]) state.memory = imports[imp.module][imp.name];
	}
	return { wrapped, state };
}

function attach(instance, state) {
	const ex = instance.exports;
	for (const k of ASYNCIFY_EXPORTS) {
		if (typeof ex[k] !== "function") throw new WebAssembly.LinkError(`jspi-polyfill: the module does not export ${k}`);
	}
	if (!state.memory) {
		for (const k of Object.keys(ex)) if (ex[k] instanceof WebAssembly.Memory) state.memory = ex[k];
	}
	if (!state.memory) throw new WebAssembly.LinkError("jspi-polyfill: the module has no memory for the scratch buffer");
	state.exports = ex;
	for (const k of Object.keys(ex)) if (typeof ex[k] === "function") instanceStates.set(ex[k], state);
	return instance;
}

/**
 * Put Suspending and promising on WebAssembly and make instantiate, instantiateStreaming and
 * Instance understand them. Leaves a native JSPI alone unless force is set.
 * Returns "native" or "polyfill".
 */
export function installJspiPolyfill(opts) {
	const force = !!(opts && opts.force);
	const W = globalThis.WebAssembly;
	if (W.Suspending && W.Suspending[POLYFILL]) return "polyfill";
	if (!force && typeof W.Suspending === "function" && typeof W.promising === "function") return "native";

	const orig = {
		instantiate: W.instantiate,
		instantiateStreaming: W.instantiateStreaming,
		Instance: W.Instance,
	};

	async function instantiate(source, imports) {
		if (!hasSuspending(imports)) return orig.instantiate.call(W, source, imports);
		if (source instanceof W.Module) {
			const p = prepare(source, imports);
			return attach(await orig.instantiate.call(W, source, p.wrapped), p.state);
		}
		const module = await W.compile(source);
		const p = prepare(module, imports);
		const instance = await orig.instantiate.call(W, module, p.wrapped);
		return { module, instance: attach(instance, p.state) };
	}

	async function instantiateStreaming(source, imports) {
		if (!hasSuspending(imports)) return orig.instantiateStreaming.call(W, source, imports);
		const module = await W.compileStreaming(source);
		const p = prepare(module, imports);
		const instance = await orig.instantiate.call(W, module, p.wrapped);
		return { module, instance: attach(instance, p.state) };
	}

	function Instance(module, imports) {
		if (!new.target) throw new TypeError("WebAssembly.Instance must be called with new");
		const p = prepare(module, imports);
		const instance = new orig.Instance(module, p ? p.wrapped : imports);
		return p ? attach(instance, p.state) : instance;
	}
	Instance.prototype = orig.Instance.prototype;

	const define = (name, value) => Object.defineProperty(W, name, { value, writable: true, configurable: true, enumerable: false });
	define("Suspending", Suspending);
	define("promising", promising);
	define("instantiate", instantiate);
	if (orig.instantiateStreaming) define("instantiateStreaming", instantiateStreaming);
	define("Instance", Instance);
	return "polyfill";
}
