// SPDX-License-Identifier: MIT
/**
 * Prepare a Wasm module for the JSPI polyfill (src/jspi-polyfill.mjs):
 *
 * 1. Optionally shrink what the module sees as its memory size (memory.size - reservePages), so
 *    the top of memory is left for the polyfill's scratch buffer. unkernel's _start computes
 *    memory_end from its only memory.size, and the kernel never touches memory past memory_end.
 * 2. Run Binaryen's Asyncify pass with the suspending imports listed.
 * 3. Optimize, and write the "jspi-polyfill" section: where the scratch buffer is and what each
 *    suspending import returns (the polyfill needs a dummy value of the right type when it unwinds,
 *    and engines without type reflection cannot tell it).
 *
 * Custom sections are handled outside Binaryen: everything it writes is dropped except "name", and
 * the sections asked for are copied byte for byte from the input.
 */

export const META_SECTION = "jspi-polyfill";

/** Wasm features of Chromium 94 (Tizen 7.0 TVs). */
export function chromium94Features(binaryen) {
	const F = binaryen.Features;
	// BulkMemoryOpt (memory.copy/fill) is part of bulk memory in engines; Binaryen wants both.
	return F.MVP | F.MutableGlobals | F.NontrappingFPToInt | F.SignExt | F.BulkMemory | F.BulkMemoryOpt | F.Multivalue | F.SIMD128;
}

// ---------------------------------------------------------------------------------------------
// Top-level sections

function readLeb(bytes, pos) {
	let result = 0;
	let shift = 0;
	let b;
	do {
		b = bytes[pos++];
		result += (b & 0x7f) * 2 ** shift;
		shift += 7;
	} while (b & 0x80);
	return [result, pos];
}

function leb(n) {
	const out = [];
	do {
		let b = n % 128;
		n = Math.floor(n / 128);
		if (n) b |= 0x80;
		out.push(b);
	} while (n);
	return out;
}

/** [{id, name?, start, end, payloadStart}] for each top-level section. */
export function listSections(bytes) {
	const out = [];
	let pos = 8;
	while (pos < bytes.length) {
		const start = pos;
		const id = bytes[pos++];
		let size;
		[size, pos] = readLeb(bytes, pos);
		const payloadStart = pos;
		const s = { id, start, end: pos + size, payloadStart };
		if (id === 0) {
			let nlen;
			let p;
			[nlen, p] = readLeb(bytes, pos);
			s.name = new TextDecoder().decode(bytes.subarray(p, p + nlen));
		}
		out.push(s);
		pos += size;
	}
	return out;
}

export function customSection(name, payload) {
	const nameBytes = new TextEncoder().encode(name);
	const body = [...leb(nameBytes.length), ...nameBytes];
	const size = body.length + payload.length;
	const out = new Uint8Array(1 + leb(size).length + size);
	out.set([0, ...leb(size), ...body]);
	out.set(payload, out.length - payload.length);
	return out;
}

function concat(parts) {
	const n = parts.reduce((a, p) => a + p.length, 0);
	const out = new Uint8Array(n);
	let o = 0;
	for (const p of parts) {
		out.set(p, o);
		o += p.length;
	}
	return out;
}

/** Keep the non-custom sections and the custom ones that keep() accepts, then append extra. */
export function rewriteCustomSections(bytes, keep, extra = []) {
	const parts = [bytes.subarray(0, 8)];
	for (const s of listSections(bytes)) {
		if (s.id !== 0 || keep(s.name)) parts.push(bytes.subarray(s.start, s.end));
	}
	return concat([...parts, ...extra]);
}

export function sectionsByName(bytes, names) {
	const out = [];
	for (const s of listSections(bytes)) if (s.id === 0 && names.includes(s.name)) out.push(bytes.subarray(s.start, s.end));
	return out;
}

// ---------------------------------------------------------------------------------------------
// memory.size

/** The child slots of an expression: [{child, set(newChild)}]. */
const LEAVES = ["LocalGetId", "GlobalGetId", "ConstId", "MemorySizeId", "NopId", "UnreachableId"];

function slots(binaryen, expr) {
	const B = binaryen;
	// getExpressionInfo() throws on expressions with no wrapper class (nop, unreachable...).
	if (LEAVES.some((k) => B.getExpressionId(expr) === B[k])) return [];
	const info = B.getExpressionInfo(expr);
	const out = [];
	const one = (child, set) => {
		if (child) out.push({ child, set });
	};
	const list = (children, setAt) => children.forEach((c, i) => one(c, (n) => setAt(expr, i, n)));
	switch (info.id) {
		case B.BlockId: list(info.children, B.Block.setChildAt); break;
		case B.IfId:
			one(info.condition, (n) => B.If.setCondition(expr, n));
			one(info.ifTrue, (n) => B.If.setIfTrue(expr, n));
			one(info.ifFalse, (n) => B.If.setIfFalse(expr, n));
			break;
		case B.LoopId: one(info.body, (n) => B.Loop.setBody(expr, n)); break;
		case B.BreakId:
			one(info.condition, (n) => B.Break.setCondition(expr, n));
			one(info.value, (n) => B.Break.setValue(expr, n));
			break;
		case B.SwitchId:
			one(info.condition, (n) => B.Switch.setCondition(expr, n));
			one(info.value, (n) => B.Switch.setValue(expr, n));
			break;
		case B.CallId: list(info.operands, B.Call.setOperandAt); break;
		case B.CallIndirectId:
			one(info.target, (n) => B.CallIndirect.setTarget(expr, n));
			list(info.operands, B.CallIndirect.setOperandAt);
			break;
		case B.LocalSetId: one(info.value, (n) => B.LocalSet.setValue(expr, n)); break;
		case B.GlobalSetId: one(info.value, (n) => B.GlobalSet.setValue(expr, n)); break;
		case B.LoadId: one(info.ptr, (n) => B.Load.setPtr(expr, n)); break;
		case B.StoreId:
			one(info.ptr, (n) => B.Store.setPtr(expr, n));
			one(info.value, (n) => B.Store.setValue(expr, n));
			break;
		case B.UnaryId: one(info.value, (n) => B.Unary.setValue(expr, n)); break;
		case B.BinaryId:
			one(info.left, (n) => B.Binary.setLeft(expr, n));
			one(info.right, (n) => B.Binary.setRight(expr, n));
			break;
		case B.SelectId:
			one(info.ifTrue, (n) => B.Select.setIfTrue(expr, n));
			one(info.ifFalse, (n) => B.Select.setIfFalse(expr, n));
			one(info.condition, (n) => B.Select.setCondition(expr, n));
			break;
		case B.DropId: one(info.value, (n) => B.Drop.setValue(expr, n)); break;
		case B.ReturnId: one(info.value, (n) => B.Return.setValue(expr, n)); break;
		case B.MemoryGrowId: one(info.delta, (n) => B.MemoryGrow.setDelta(expr, n)); break;
		case B.MemoryCopyId:
			one(info.dest, (n) => B.MemoryCopy.setDest(expr, n));
			one(info.source, (n) => B.MemoryCopy.setSource(expr, n));
			one(info.size, (n) => B.MemoryCopy.setSize(expr, n));
			break;
		case B.MemoryFillId:
			one(info.dest, (n) => B.MemoryFill.setDest(expr, n));
			one(info.value, (n) => B.MemoryFill.setValue(expr, n));
			one(info.size, (n) => B.MemoryFill.setSize(expr, n));
			break;
		default:
			throw new Error(`transform: no child walker for expression id ${info.id}`);
	}
	return out;
}

/** Replace every memory.size in func with memory.size - pages. Returns how many. */
function shrinkMemorySizeIn(binaryen, mod, func, pages) {
	const info = binaryen.getFunctionInfo(func);
	if (!info.body) return 0;
	let n = 0;
	const sub = (size) => mod.i32.sub(size, mod.i32.const(pages));
	if (binaryen.getExpressionId(info.body) === binaryen.MemorySizeId) {
		binaryen.Function.setBody(func, sub(info.body));
		return 1;
	}
	const stack = [info.body];
	while (stack.length) {
		const e = stack.pop();
		for (const s of slots(binaryen, e)) {
			if (binaryen.getExpressionId(s.child) === binaryen.MemorySizeId) {
				if (binaryen.getExpressionType(s.child) !== binaryen.i32) throw new Error("transform: memory.size is not i32 (a memory64 module?)");
				s.set(sub(s.child));
				n++;
			} else stack.push(s.child);
		}
	}
	return n;
}

/**
 * memory.size -> memory.size - pages in the functions behind the given exports, or in every
 * function when exports is empty (slow on a big module: one JS call per expression).
 */
export function shrinkMemorySize(binaryen, mod, pages, { expected = 1, exports = [] } = {}) {
	const funcs = [];
	if (exports.length) {
		for (const name of exports) {
			const e = mod.getExport(name);
			if (!e) throw new Error(`transform: no export ${name}`);
			funcs.push(mod.getFunction(binaryen.getExportInfo(e).value));
		}
	} else for (let i = 0; i < mod.getNumFunctions(); i++) funcs.push(mod.getFunctionByIndex(i));
	let n = 0;
	for (const f of funcs) n += shrinkMemorySizeIn(binaryen, mod, f, pages);
	if (expected !== undefined && n !== expected) throw new Error(`transform: expected ${expected} memory.size, found ${n}`);
	return n;
}

// ---------------------------------------------------------------------------------------------

function typeName(binaryen, t) {
	if (t === binaryen.none) return "none";
	if (t === binaryen.i32) return "i32";
	if (t === binaryen.i64) return "i64";
	if (t === binaryen.f32) return "f32";
	if (t === binaryen.f64) return "f64";
	throw new Error(`transform: unsupported result type ${t}`);
}

/** Result types of the imported functions in names ("module.base"). */
export function importResults(binaryen, mod, names) {
	const results = {};
	for (let i = 0; i < mod.getNumFunctions(); i++) {
		const f = binaryen.getFunctionInfo(mod.getFunctionByIndex(i));
		if (!f.module) continue;
		const key = `${f.module}.${f.base}`;
		if (names.includes(key)) results[key] = typeName(binaryen, f.results);
	}
	const missing = names.filter((n) => !(n in results));
	if (missing.length) throw new Error(`transform: the module does not import ${missing.join(", ")}`);
	return results;
}

/**
 * bytes -> transformed bytes.
 * opts: suspending (["module.base"]), reservePages (top of memory for the scratch buffer) or
 * scratchOffset/scratchBytes (a fixed buffer, for tests), memorySizeCount (memory.size expected),
 * keepSections (custom section names to copy from the input), optimizeLevel, shrinkLevel,
 * features, debugInfo, log.
 */
export function transform(binaryen, bytes, opts) {
	const log = opts.log ?? (() => {});
	const mod = binaryen.readBinary(bytes);
	try {
		mod.setFeatures(opts.features ?? chromium94Features(binaryen));
		const results = importResults(binaryen, mod, opts.suspending);
		const meta = { version: 1, results };
		if (opts.reservePages) {
			const n = shrinkMemorySize(binaryen, mod, opts.reservePages, {
				expected: opts.memorySizeCount,
				exports: opts.memorySizeExports ?? [],
			});
			log(`memory.size - ${opts.reservePages} pages in ${n} place(s)`);
			meta.scratchBytes = opts.reservePages * 65536;
		} else {
			meta.scratchOffset = opts.scratchOffset;
			meta.scratchBytes = opts.scratchBytes;
		}
		if (!mod.validate()) throw new Error("transform: the input does not validate with these features");

		binaryen.setDebugInfo(opts.debugInfo ?? true);
		binaryen.setPassArgument("asyncify-imports", opts.suspending.join(","));
		let t = Date.now();
		mod.runPasses(["asyncify"]);
		log(`asyncify: ${((Date.now() - t) / 1000).toFixed(1)} s`);
		binaryen.setOptimizeLevel(opts.optimizeLevel ?? 2);
		binaryen.setShrinkLevel(opts.shrinkLevel ?? 0);
		t = Date.now();
		mod.optimize();
		log(`optimize: ${((Date.now() - t) / 1000).toFixed(1)} s`);
		if (!mod.validate()) throw new Error("transform: the output does not validate");

		const out = mod.emitBinary();
		const copied = sectionsByName(bytes, opts.keepSections ?? []);
		const metaSection = customSection(META_SECTION, new TextEncoder().encode(JSON.stringify(meta)));
		return {
			bytes: rewriteCustomSections(out, (name) => name === "name", [...copied, metaSection]),
			meta,
		};
	} finally {
		mod.dispose();
	}
}
