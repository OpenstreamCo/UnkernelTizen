// SPDX-License-Identifier: MIT
/**
 * What the unkernel SDK expects from Node that older Node versions lack. The TV's web service
 * engine (wrt-service) is Node 18, which has Web Crypto only as require("crypto").webcrypto (the
 * global came in Node 19) and no Symbol.dispose / Symbol.asyncDispose. Safe to call more than once.
 * Returns the names it added.
 */
import { webcrypto } from "node:crypto";

export function installNodeCompat() {
	const added = [];
	if (!globalThis.crypto || typeof globalThis.crypto.getRandomValues !== "function") {
		Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true, writable: true, enumerable: false });
		added.push("crypto");
	}
	for (const name of ["dispose", "asyncDispose"]) {
		if (typeof Symbol[name] !== "symbol") {
			Object.defineProperty(Symbol, name, { value: Symbol(`Symbol.${name}`) });
			added.push(`Symbol.${name}`);
		}
	}
	return added;
}
