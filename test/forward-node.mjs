// SPDX-License-Identifier: MIT
// End to end: a TCP port of "the TV" (the Shard's forward hub, here on 127.0.0.1) reaches a
// server in the guest Linux through the app's side (src/port-forward.mjs) and vm.connect().
//
//   node test/forward-node.mjs            (the transformed kernel and the polyfill)
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { connect as tcpConnect } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installJspiPolyfill } from "../src/jspi-polyfill.mjs";
import { installYieldGuard } from "../src/yield-guard.mjs";
import { startPortForwarding } from "../src/port-forward.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
installJspiPolyfill({ force: true });
installYieldGuard();
const { createKernel, fetchDistro, wispBackend } = await import("unkernel");
const require = createRequire(import.meta.url);
const wisp = require("../vetro-shard/unkernel-net/wisp.js");
const forward = require("../vetro-shard/unkernel-net/forward.js");

const fail = (why) => {
	console.log(`FAIL: ${why}`);
	process.exit(1);
};
setTimeout(() => fail("timeout"), 120000).unref();

const hub = forward.createHub({ bind: "127.0.0.1", log: (l) => console.log(`[shard] ${l}`) });
const server = wisp.createServer({ forward: hub, log: (l) => console.log(`[shard] ${l}`) });
await new Promise((ok, fail2) => server.listen(0, "127.0.0.1", (e) => (e ? fail2(e) : ok())));
const port = server.http.address().port;
const tvPort = 20000 + Math.floor(Math.random() * 20000);
hub.configure([{ name: "test", tvPort, guestPort: 8000, on: true }]);

const kernel = await WebAssembly.compile(readFileSync(resolve(root, "build/unkernel-asyncify.wasm")));
const vm = await createKernel({ kernel, distro: await fetchDistro("alpine"), jit: false, memoryMiB: 256, net: wispBackend(`ws://127.0.0.1:${port}/`) });
let out = "";
let infos = [];
vm.onOutput((b) => (out += Buffer.from(b).toString("latin1")));
const fwd = startPortForwarding({ url: `ws://127.0.0.1:${port}/fwd`, vm, log: (l) => console.log(l), onInfo: (f) => (infos = f) });

// The guest listens on 8000, greets whoever connects and prints what it receives.
vm.write("echo hello-from-linux > /tmp/msg; (nc -l -p 8000 < /tmp/msg | sed 's/^/RECEIVED:/') & sleep 1; echo NC-READY\n");
const until = async (cond, what, ms = 60000) => {
	const t0 = Date.now();
	while (!cond()) {
		if (Date.now() - t0 > ms) fail(`waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 50));
	}
};
await until(() => /NC-READY\r?\n/.test(out), "nc in the guest");
await until(() => hub.state().appConnected && infos.length === 1 && infos[0].listening, "the app and the forward");

// From the home network side: connect to the TV port.
const got = await new Promise((resolveGot) => {
	let data = "";
	const s = tcpConnect(tvPort, "127.0.0.1", () => s.write("hello-from-the-network\n"));
	s.on("data", (d) => {
		data += d;
		if (data.includes("hello-from-linux")) {
			setTimeout(() => s.end(), 300);
		}
	});
	s.on("close", () => resolveGot(data));
	s.on("error", (e) => fail(`TCP: ${e.message}`));
});
await until(() => /RECEIVED:hello-from-the-network/.test(out), "the guest receiving the data", 15000);
console.log(`network -> Linux: ${/RECEIVED:hello-from-the-network/.test(out) ? "ok" : "no"}; Linux -> network: ${got.trim()}`);
console.log(`forward stats: app ${JSON.stringify(fwd.stats)}, shard ${JSON.stringify(hub.state().stats)}`);
fwd.stop();
vm.write("poweroff\n");
await vm.exited;
server.close();
hub.close();
console.log(got.includes("hello-from-linux") ? "OK" : "FAIL");
process.exit(got.includes("hello-from-linux") ? 0 : 1);
