// SPDX-License-Identifier: MIT
/**
 * Keep a spinning kernel from starving the host's event loop.
 *
 * unkernel's kernel waits for host events in poll_oneoff, which returns a promise only when there
 * is nothing to do yet. When it returns at once (console input is pending but nothing reads it
 * yet, a timer is due) and the kernel's tasks keep waking each other, the whole run is promise
 * reactions (microtasks): timers, IndexedDB, WebSockets and the host's async disk completions
 * never get a turn. With an async disk at boot that is a deadlock, native JSPI or not.
 *
 * This wraps WebAssembly.Suspending (native or the polyfill): when a suspending import returns a
 * plain value and the event loop has not had a turn for budgetMs, the value is handed back after
 * one macrotask instead. A wait is allowed to end later, so the kernel sees nothing else.
 *
 * Call it after installJspiPolyfill() and before the kernel is created.
 */

const GUARD = Symbol.for("unkernel-yield-guard");

export const guardStats = { yields: 0 };

export function installYieldGuard({ budgetMs = 8 } = {}) {
	const W = globalThis.WebAssembly;
	if (typeof W.Suspending !== "function" || W.Suspending[GUARD]) return false;

	// lastTurn: when a macrotask last ran. A timer chain marks it while the event loop is free.
	// In Node neither the timer chain nor the channel may keep the process alive (unref); the
	// channel is ref'd only while someone waits for a turn. Browsers have no ref/unref.
	let lastTurn = performance.now();
	const tick = () => {
		lastTurn = performance.now();
		const t = setTimeout(tick, budgetMs / 2);
		if (t && typeof t.unref === "function") t.unref();
	};
	tick();

	const waiters = [];
	const channel = new MessageChannel();
	const port = channel.port1;
	port.onmessage = () => {
		lastTurn = performance.now();
		const ready = waiters.splice(0);
		if (typeof port.unref === "function") port.unref();
		for (const w of ready) w();
	};
	if (typeof port.unref === "function") port.unref();

	const Base = W.Suspending;
	class GuardedSuspending extends Base {
		constructor(fn) {
			if (typeof fn !== "function") throw new TypeError("WebAssembly.Suspending: the argument must be a function");
			super(function () {
				const r = fn.apply(this, arguments);
				if ((r !== null && typeof r === "object" && typeof r.then === "function") || performance.now() - lastTurn < budgetMs) return r;
				guardStats.yields++;
				return new Promise((resolve) => {
					waiters.push(() => resolve(r));
					if (waiters.length === 1) {
						if (typeof port.ref === "function") port.ref();
						channel.port2.postMessage(0);
					}
				});
			});
		}
	}
	GuardedSuspending[GUARD] = true;
	for (const k of Object.getOwnPropertySymbols(Base)) GuardedSuspending[k] = Base[k];
	Object.defineProperty(W, "Suspending", { value: GuardedSuspending, writable: true, configurable: true, enumerable: false });
	return true;
}
