// SPDX-License-Identifier: MIT
// Attach to a running Unkernel service like the app does, run one command, print what comes back.
//
//   node test/attach-node.mjs [--url=ws://127.0.0.1:8791/term] [--cmd="uname -a"] [--wait=s]
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const WebSocket = require("ws");
const args = Object.fromEntries(process.argv.slice(2).map((a) => {
	const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
	return m ? [m[1], m[2] ?? true] : [a, true];
}));
const url = args.url ?? "ws://127.0.0.1:8791/term";
const cmd = args.cmd ?? "uname -a; free -m | head -2; echo ATTACH-OK";
const waitS = Number(args.wait ?? 120);

const ws = new WebSocket(url);
let text = "";
let state = null;
let sent = false;
const done = (code, why) => {
	console.error(`[attach] ${why}`);
	ws.close();
	setTimeout(() => process.exit(code), 100);
};
setTimeout(() => done(1, `timeout; state ${state && state.state}; output so far: ${JSON.stringify(text.slice(-400))}`), waitS * 1000);
ws.on("open", () => ws.send(Buffer.concat([Buffer.from([1]), Buffer.from(JSON.stringify({ t: "hello", cols: 110, rows: 32 }))])));
ws.on("message", (m) => {
	const body = m.subarray(1);
	if (m[0] === 2) console.error(`[attach] screen: ${body.length} bytes, last line ${JSON.stringify(body.toString().trim().split(/\r?\n/).pop())}`);
	if (m[0] === 1) {
		state = JSON.parse(body.toString());
		console.error(`[attach] state ${state.state} ${state.memoryMiB || ""} MiB ${state.error || ""}`);
	}
	if (m[0] === 0) {
		text += body.toString();
		process.stdout.write(body);
	}
	if (!sent && state && state.state === "running" && /⇒|\$ $/.test(text + (m[0] === 2 ? body.toString() : ""))) {
		sent = true;
		ws.send(Buffer.concat([Buffer.from([0]), Buffer.from(cmd + "\r")]));
	}
	if (/ATTACH-OK\r?\n/.test(text)) done(0, "ok");
});
ws.on("error", (e) => done(2, e.message));
