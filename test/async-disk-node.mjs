// SPDX-License-Identifier: MIT
// Boot with a distro disk whose reads complete later (a promise, as IndexedDB's do), to tell
// whether a hang with async disks comes from the polyfill or not.
//
//   node test/async-disk-node.mjs                                   polyfill
//   node --experimental-wasm-jspi test/async-disk-node.mjs --native  native JSPI
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installJspiPolyfill, stats } from "../src/jspi-polyfill.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const native = process.argv.includes("--native");
if (!native) installJspiPolyfill({ force: true });
// --no-guard: without src/yield-guard.mjs (shows the deadlock).
const guarded = !process.argv.includes("--no-guard");
if (guarded) (await import("../src/yield-guard.mjs")).installYieldGuard();

// --trace: count calls to each suspending import (promise or plain value) and print them
// synchronously every 100,000 calls, since a spinning kernel starves the event loop and timers.
if (process.argv.includes("--trace")) {
	const Base = WebAssembly.Suspending;
	const counts = {};
	let total = 0;
	let memory = null;
	const BaseMemory = WebAssembly.Memory;
	WebAssembly.Memory = function (desc) {
		const m = new BaseMemory(desc);
		if (!memory || m.buffer.byteLength > memory.buffer.byteLength) memory = m;
		return m;
	};
	WebAssembly.Memory.prototype = BaseMemory.prototype;
	let shown = 0;
	WebAssembly.Suspending = class extends Base {
		constructor(fn) {
			const key = fn.toString().replace(/\s+/g, " ").slice(0, 48);
			const isPoll = key.startsWith("(inp, out, nsubs");
			super(function (...a) {
				const r = fn.apply(this, a);
				const k = `${key} -> ${r instanceof Promise ? "promise" : "value"}`;
				counts[k] = (counts[k] ?? 0) + 1;
				// WASI subscription: userdata u64, tag u8 @8, clock {id u32 @16, timeout u64 @24,
				// precision u64 @32, flags u16 @40}; fd_read {fd u32 @16}. 48 bytes each.
				if (isPoll && !(r instanceof Promise) && memory && shown < 6 && total > 50000) {
					shown++;
					const dv = new DataView(memory.buffer);
					const subs = [];
					for (let i = 0; i < Number(a[2]); i++) {
						const p = Number(a[0]) + 48 * i;
						const tag = dv.getUint8(p + 8);
						subs.push(tag === 0
							? `clock id=${dv.getUint32(p + 16, true)} timeout=${dv.getBigUint64(p + 24, true)} flags=${dv.getUint16(p + 40, true)}`
							: `fd tag=${tag} fd=${dv.getUint32(p + 16, true)}`);
					}
					process.stderr.write(`[trace] poll_oneoff returned ${r} at once: ${subs.join("; ")}\n`);
				}
				if (++total % 100000 === 0) process.stderr.write(`[trace] ${total}: ${JSON.stringify(counts)}\n`);
				return r;
			});
		}
	};
}
const { BaseDisk, createKernel, fetchDistro } = await import("unkernel");

const kernelPath = native ? fileURLToPath(import.meta.resolve("unkernel/unkernel.wasm")) : resolve(root, "build/unkernel-asyncify.wasm");
const kernel = await WebAssembly.compile(readFileSync(kernelPath));
const bytes = readFileSync(await fetchDistro("alpine"));
let reads = 0;
const distro = new BaseDisk({
	size: bytes.length,
	identity: "async test",
	read: (off, len) => {
		reads++;
		return new Promise((r) => setTimeout(() => r(bytes.subarray(off, off + len)), 1));
	},
});
const timer = setTimeout(() => {
	console.log(`\nTIMEOUT (${reads} reads, polyfill ${JSON.stringify(stats)})`);
	process.exit(3);
}, 60000);
let out = "";
const vm = await createKernel({ kernel, distro, jit: false, memoryMiB: 256 });
vm.onOutput((b) => (out += Buffer.from(b).toString("latin1")));
vm.write("cat /etc/alpine-release; echo UNKERNEL-TIZEN-OK; poweroff\n");
await vm.exited;
clearTimeout(timer);
console.log(out.split("\n").slice(-6).join("\n"));
const { guardStats } = await import("../src/yield-guard.mjs");
console.log(`${native ? "native" : "polyfill"}${guarded ? " + guard" : ""}: ${/UNKERNEL-TIZEN-OK\r?\n/.test(out) ? "OK" : "FAIL"} (${reads} async reads, ${guardStats.yields} guard yields)`);
