// SPDX-License-Identifier: MIT
// Boot Alpine on unkernel in Node, without JSPI (the polyfill and the transformed kernel) or with
// it (the original kernel), run a few commands and print timings.
//
//   node test/boot-node.mjs                                   polyfill, build/unkernel-asyncify.wasm
//   node --experimental-wasm-jspi test/boot-node.mjs --native native JSPI, the package's kernel
//
// Options: --memory=MiB (default 512), --jit (default off), --cmd="..." (commands to run),
// --timeout=s (default 300), --net (network through a Wisp proxy started here, as the TV's),
// --net=shard (the Vetro Shard's Wisp server), --net=direct [--lan] (real sockets with the TV's
// rules, as the background service).
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installJspiPolyfill, stats } from "../src/jspi-polyfill.mjs";
import { installNodeCompat } from "../src/node-compat.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = Object.fromEntries(process.argv.slice(2).map((a) => {
	const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
	return m ? [m[1], m[2] ?? true] : [a, true];
}));
const native = !!args.native;
{
	const added = installNodeCompat();
	console.error(`[boot] Node ${process.versions.node}${added.length ? `, added: ${added.join(", ")}` : ""}`);
}
const memoryMiB = Number(args.memory ?? 512);
const timeoutS = Number(args.timeout ?? 300);
const cmd = args.cmd ?? "uname -a; head -2 /proc/meminfo; cat /etc/alpine-release; echo UNKERNEL-TIZEN-OK; poweroff";

if (native) {
	if (typeof WebAssembly.Suspending !== "function") {
		console.error("no native JSPI: run node with --experimental-wasm-jspi");
		process.exit(2);
	}
} else {
	delete WebAssembly.Suspending;
	delete WebAssembly.promising;
	console.error(`[boot] JSPI: ${installJspiPolyfill({ force: true })}`);
}
// --async-jit: compile JIT blocks over 4 KB asynchronously, as on a browser's main thread.
let asyncJitStats = null;
if (args["async-jit"]) {
	const m = await import("../src/jit-async.mjs");
	m.installAsyncJit({ force: true, log: (s) => console.error(s) });
	asyncJitStats = m.asyncJitStats;
}

const { createKernel, fetchDistro, wispBackend, directBackend } = await import("unkernel");

let net;
let wispServer;
if (args.net === "direct") {
	// Real sockets behind the TV's rules, as the background service does.
	const { guardedBackend } = await import("../src/guarded-net.mjs");
	net = guardedBackend(directBackend(), { allowLan: () => !!args.lan, log: (l) => console.error(`[boot] ${l}`) });
	console.error(`[boot] network: direct sockets, home network ${args.lan ? "allowed" : "refused"}`);
} else if (args.net === "shard") {
	// The Vetro Shard's own server (vetro-shard/unkernel-net), as on the TV.
	const { createRequire } = await import("node:module");
	const wisp = createRequire(import.meta.url)("../vetro-shard/unkernel-net/wisp.js");
	const s = wisp.createServer({ log: (l) => console.error(`[shard] ${l}`) });
	await new Promise((ok, fail) => s.listen(0, "127.0.0.1", (e) => (e ? fail(e) : ok())));
	wispServer = { close: () => new Promise((r) => s.close(r)) };
	const url = `ws://127.0.0.1:${s.http.address().port}/`;
	net = wispBackend(url);
	console.error(`[boot] network through the Shard's server, ${url}`);
} else if (args.net) {
	const { startWispServer } = await import("../scripts/wisp-server.mjs");
	const token = "test" + Math.random().toString(16).slice(2);
	wispServer = await startWispServer({ port: 0, host: "127.0.0.1", token, quiet: true });
	const url = `ws://127.0.0.1:${wispServer.http.address().port}/${token}/`;
	net = wispBackend(url);
	console.error(`[boot] network through ${url}`);
}
const t0 = performance.now();
const ms = () => (performance.now() - t0).toFixed(0).padStart(6) + " ms";

const kernelPath = native ? fileURLToPath(import.meta.resolve("unkernel/unkernel.wasm")) : resolve(root, "build/unkernel-asyncify.wasm");
const kernel = await WebAssembly.compile(readFileSync(kernelPath));
console.error(`[boot] ${ms()} compiled ${kernelPath}`);
const distro = await fetchDistro("alpine");
console.error(`[boot] ${ms()} distro ready`);

const timer = setTimeout(() => {
	console.error(`\n[boot] timeout after ${timeoutS} s`);
	process.exit(3);
}, timeoutS * 1000);

let firstOutput = 0;
let okAt = 0;
let text = "";
const vm = await createKernel({
	kernel,
	distro,
	jit: !!args.jit,
	memoryMiB,
	net,
	onProgress: (p) => console.error(`[boot] ${ms()} stage ${p.stage}`),
});
console.error(`[boot] ${ms()} createKernel returned`);
vm.onOutput((bytes) => {
	if (!firstOutput) firstOutput = performance.now() - t0;
	process.stdout.write(bytes);
	text += Buffer.from(bytes).toString("latin1");
	// The tty writes \r\n; the echoed command line has ";" after the marker.
	if (!okAt && /UNKERNEL-TIZEN-OK\r?\n/.test(text)) okAt = performance.now() - t0;
});
vm.write(cmd + "\n");
let jitStats = null;
const statsTimer = setInterval(() => {
	try {
		jitStats = vm.stats().jit;
	} catch {}
}, 200);
const exit = await vm.exited;
clearInterval(statsTimer);
if (jitStats) {
	const j = jitStats;
	console.error(`[boot] jit: enabled=${j.enabled} requested=${j.requested} compiled=${j.compiled} failed=${j.failed} live=${j.live} bytes=${j.bytes} compileMs=${Math.round(j.compileMs)}`);
}
if (asyncJitStats) console.error(`[boot] async jit: ${JSON.stringify(asyncJitStats)}`);
clearTimeout(timer);
console.error(`\n[boot] ${ms()} exited ${JSON.stringify({ code: exit.code, kind: exit.kind, reason: exit.reason })}`);
console.error(`[boot] first output at ${firstOutput.toFixed(0)} ms, commands done at ${okAt.toFixed(0)} ms`);
if (!native) console.error(`[boot] polyfill: ${JSON.stringify(stats)}`);
await wispServer?.close();
process.exit(okAt ? 0 : 1);
