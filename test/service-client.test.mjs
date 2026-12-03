// SPDX-License-Identifier: MIT
// tv/service-client.mjs against a service that is slow to answer: one connection only, so
// Linux's output is never shown twice (0.4.0 opened a second one when the first took over 3 s).
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";
import { connectService } from "../tv/service-client.mjs";
import { BYTES, frame } from "../service/protocol.mjs";

const { WebSocketServer } = createRequire(import.meta.url)("ws");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A /term server that takes delayMs to accept each connection and greets it with "hi".
async function slowServer(delayMs) {
	const wss = new WebSocketServer({ noServer: true });
	const server = http.createServer();
	const seen = { upgrades: 0, open: 0 };
	server.on("upgrade", (req, socket, head) => {
		seen.upgrades++;
		setTimeout(() => {
			if (socket.destroyed) return;
			wss.handleUpgrade(req, socket, head, (ws) => {
				seen.open++;
				ws.on("error", () => {});
				ws.send(frame(BYTES, new TextEncoder().encode("hi")));
			});
		}, delayMs);
	});
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	const url = `ws://127.0.0.1:${server.address().port}/term`;
	const close = () => {
		for (const c of wss.clients) c.terminate();
		server.closeAllConnections();
		server.close();
	};
	return { url, seen, close };
}

function client(url, opts) {
	const got = [];
	const p = connectService({
		urls: [url],
		size: () => ({ cols: 80, rows: 24 }),
		onBytes: (b) => got.push(new TextDecoder().decode(b)),
		onScreen: () => {},
		onState: () => {},
		...opts,
	});
	return { p, got };
}

test("a slow service: onSlow once, then the same single connection gets through", { skip: typeof WebSocket !== "function" && "no WebSocket in this Node" }, async () => {
	const srv = await slowServer(400);
	let slow = 0;
	const { p, got } = client(srv.url, { slowMs: 100, onSlow: () => slow++, firstTimeoutMs: 3000 });
	const api = await p;
	await sleep(600);
	assert.equal(slow, 1);
	assert.equal(srv.seen.open, 1);
	assert.deepEqual(got, ["hi"]);
	api.close();
	srv.close();
});

test("giving up closes the connection on its way: nothing arrives afterwards", { skip: typeof WebSocket !== "function" && "no WebSocket in this Node" }, async () => {
	const srv = await slowServer(400);
	const { p, got } = client(srv.url, { firstTimeoutMs: 150 });
	await assert.rejects(p, /does not answer/);
	await sleep(700);
	assert.deepEqual(got, []);
	srv.close();
});
