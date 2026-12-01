// SPDX-License-Identifier: MIT
/**
 * The Linux side of the service (built into service/linux.js): runs in a thread of its own (a
 * worker) so the kernel never holds up the TV's shared service process, where other apps'
 * services (Vetro's, for one) run too. main.mjs falls back to calling run() on its own thread when
 * the engine has no worker threads.
 */
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { installNodeCompat } from "../src/node-compat.mjs";
import { installJspiPolyfill } from "../src/jspi-polyfill.mjs";
import { installYieldGuard } from "../src/yield-guard.mjs";
import { createHost } from "./host.mjs";
import { startServer } from "./server.mjs";

/** opts: pkgDir, dataDir, version, log(line), port (tests). Returns { host, server, shutdown() }. */
export function run({ pkgDir, dataDir, version = "", log, port }) {
	const added = installNodeCompat();
	if (typeof WebAssembly !== "object") throw new Error("this engine has no WebAssembly");
	// The package carries the Asyncify kernel, which needs the polyfill even where JSPI exists.
	const jspi = installJspiPolyfill({ force: true });
	installYieldGuard();
	log(`[linux] Node ${process.versions.node} (${process.arch}), JSPI ${jspi}${added.length ? `, added ${added.join(", ")}` : ""}, ${isMainThread ? "main thread" : "own thread"}`);
	const host = createHost({ pkgDir, dataDir, log, version });
	const server = startServer({ host, log, port });
	return { host, server, shutdown: () => host.shutdown() };
}

if (!isMainThread && workerData && workerData.unkernel) {
	const log = (line) => parentPort.postMessage({ t: "log", line });
	process.on("uncaughtException", (e) => log(`[linux] uncaught: ${(e && e.stack) || e}`));
	process.on("unhandledRejection", (e) => log(`[linux] unhandled rejection: ${(e && e.stack) || e}`));
	let h = null;
	try {
		h = run({ ...workerData, log });
	} catch (e) {
		log(`[linux] could not start: ${(e && e.stack) || e}`);
		parentPort.postMessage({ t: "fatal", message: String((e && e.message) || e) });
	}
	parentPort.on("message", (m) => {
		if (m && m.t === "shutdown" && h) h.shutdown().finally(() => parentPort.postMessage({ t: "down" }));
	});
}
