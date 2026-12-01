// SPDX-License-Identifier: MIT
// unkernel.wasm (JSPI) -> build/unkernel-asyncify.wasm (for the JSPI polyfill).
//
//   node scripts/transform.mjs [input.wasm] [output.wasm]
//
// The input defaults to the unkernel package's bundled kernel. Takes a few minutes: Binaryen runs
// as Wasm and the kernel has some 15,000 functions.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import binaryen from "binaryen";
import { listSections, transform } from "../src/transform.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const input = process.argv[2] ?? require.resolve("unkernel/unkernel.wasm");
const output = process.argv[3] ?? resolve(root, "build/unkernel-asyncify.wasm");

/** The imports unkernel's SDK wraps in WebAssembly.Suspending. */
export const SUSPENDING = [
	"unkernel.wasm_switch_to",
	"unkernel.wasm_snapshot_point",
	"wasi_snapshot_preview1.poll_oneoff",
	"wasi_snapshot_preview1.sched_yield",
	"wasi_snapshot_preview1.proc_exit",
];

/** 1 MiB at the top of memory for the scratch buffer, taken from the kernel's RAM. */
export const RESERVE_PAGES = 16;

/**
 * Custom sections the SDK reads: bundledBoot() and, for target_features, moduleIsMemory64() and
 * moduleIsSharedMemory(). Without target_features the SDK guesses memory64 and asks for a BigInt
 * WebAssembly.Memory, which engines without memory64 (Chromium 94) refuse.
 * unkernel.kernel.smp.kwpatch is left out: it patches the original bytes into the SMP kernel, which
 * this file no longer is.
 */
const KEEP = ["unkernel.initrd", "unkernel.cmdline", "unkernel.datadisk", "target_features", "producers"];

const bytes = readFileSync(input);
console.log(`input: ${input} (${(bytes.length / 1048576).toFixed(1)} MiB)`);
const t0 = Date.now();
const { bytes: out, meta } = transform(binaryen, bytes, {
	suspending: SUSPENDING,
	reservePages: RESERVE_PAGES,
	// head.S: memory_end = memory.size * 64 KiB, the module's only memory.size.
	memorySizeExports: ["_start"],
	memorySizeCount: 1,
	keepSections: KEEP,
	log: (s) => console.log(`  ${s}`),
});
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, out);
console.log(`output: ${output} (${(out.length / 1048576).toFixed(1)} MiB) in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
console.log(`meta: ${JSON.stringify(meta)}`);
console.log(`custom sections: ${listSections(out).filter((s) => s.id === 0).map((s) => s.name).join(", ")}`);
