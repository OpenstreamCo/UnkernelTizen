// SPDX-License-Identifier: MIT
// The Vetro Shard's Wisp server (vetro-shard/unkernel-net) against the SDK's own Wisp client:
// address filtering, TCP data with flow control, UDP, and the Shard's lifecycle.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer as createTcpServer } from "node:net";
import { createSocket } from "node:dgram";
import { randomBytes, createHash } from "node:crypto";
import { wispBackend } from "unkernel";

const require = createRequire(import.meta.url);
const wisp = require("../vetro-shard/unkernel-net/wisp.js");
const shardFactory = require("../vetro-shard/unkernel-net/index.js");

const cleanup = [];
after(() => cleanup.forEach((f) => f()));

async function start(opts) {
	const s = wisp.createServer(opts);
	await new Promise((ok, fail) => s.listen(0, "127.0.0.1", (e) => (e ? fail(e) : ok())));
	cleanup.push(() => s.close());
	return { s, url: `ws://127.0.0.1:${s.http.address().port}/` };
}

/** Open a TCP stream through the backend, collecting what comes back. */
function tcp(net, host, port) {
	const chunks = [];
	let done;
	const closed = new Promise((r) => (done = r));
	const conn = net.connect({ host, port }, {
		onConnect() {},
		onData: (d) => chunks.push(Buffer.from(d)),
		onDrain() {},
		onEnd() {},
		onClose: (err) => done(err ?? null),
	});
	return { conn, chunks, closed };
}

const until = async (cond, ms = 10000) => {
	const t0 = Date.now();
	while (!cond()) {
		if (Date.now() - t0 > ms) throw new Error("timed out");
		await new Promise((r) => setTimeout(r, 10));
	}
};

test("refused addresses: the TV itself, link-local, and the home network unless allowed", () => {
	assert.equal(wisp.refused("127.0.0.1", true), "reserved");
	assert.equal(wisp.refused("0.0.0.0", true), "reserved");
	assert.equal(wisp.refused("169.254.1.1", true), "reserved");
	assert.equal(wisp.refused("239.255.255.250", true), "reserved");
	assert.equal(wisp.refused("255.255.255.255", true), "reserved");
	assert.equal(wisp.refused("192.168.1.35", false), "private");
	assert.equal(wisp.refused("10.0.0.1", false), "private");
	assert.equal(wisp.refused("172.20.0.1", false), "private");
	assert.equal(wisp.refused("192.168.1.35", true), null);
	assert.equal(wisp.refused("93.184.215.14", false), null);
	assert.equal(wisp.refused("::1", true), "not IPv4");
	// The TV's own LAN address leads to Vetro's dashboard: refused even with the home network on.
	assert.equal(wisp.refused("192.168.1.35", true, { "192.168.1.35": true }), "this TV");
});

test("the server refuses this machine's own LAN addresses with the home network allowed", async () => {
	const mine = Object.keys(wisp.ownAddresses()).filter((a) => !a.startsWith("127."));
	if (!mine.length) return;
	const { url, s } = await start({ allowLan: true });
	const net = wispBackend(url);
	const err = await tcp(net, mine[0], 8098).closed;
	assert.match(String(err && err.message), /blocked/);
	assert.equal(s.stats.blocked, 1);
	net.close?.();
});

test("only the TV itself may connect to the Shard (it listens on every interface)", async () => {
	const own = { "192.168.1.21": true };
	assert.equal(wisp.fromThisTv("127.0.0.1", own), true);
	assert.equal(wisp.fromThisTv("::ffff:127.0.0.1", own), true);
	assert.equal(wisp.fromThisTv("::ffff:192.168.1.21", own), true);
	assert.equal(wisp.fromThisTv("192.168.1.50", own), false);
	assert.equal(wisp.fromThisTv("", own), false);
	// A local client still gets through a localOnly server.
	const { url } = await start({ localOnly: true });
	const net = wispBackend(url);
	const err = await tcp(net, "127.0.0.1", 9).closed;
	assert.match(String(err && err.message), /blocked/, "reached the proxy, which then refused 127.0.0.1");
	net.close?.();
});

test("the TV's loopback is blocked, also by name and with the home network allowed", async () => {
	const { url, s } = await start({ allowLan: true });
	const net = wispBackend(url);
	for (const host of ["127.0.0.1", "localhost"]) {
		const err = await tcp(net, host, 8098).closed;
		assert.match(String(err && err.message), /blocked/, host);
	}
	assert.equal(s.stats.blocked, 2);
	net.close?.();
});

test("TCP data both ways with flow control: a 4 MiB echo", async () => {
	const echo = createTcpServer((sock) => sock.pipe(sock));
	await new Promise((r) => echo.listen(0, "127.0.0.1", r));
	cleanup.push(() => echo.close());
	const { url, s } = await start({ refuse: () => null });
	const net = wispBackend(url);
	const c = tcp(net, "127.0.0.1", echo.address().port);
	const data = randomBytes(4 << 20);
	// The guest writes in MTU-sized pieces; more packets than the credit, so CONTINUE must flow.
	for (let o = 0; o < data.length; o += 1460) c.conn.write(new Uint8Array(data.subarray(o, o + 1460)));
	await until(() => c.chunks.reduce((n, b) => n + b.length, 0) >= data.length, 30000);
	const got = Buffer.concat(c.chunks);
	assert.equal(createHash("sha256").update(got).digest("hex"), createHash("sha256").update(data).digest("hex"));
	assert.ok(s.stats.bytesIn >= data.length && s.stats.bytesOut >= data.length);
	net.close?.();
});

test("UDP datagrams both ways", async () => {
	const peer = createSocket("udp4");
	peer.on("message", (msg, r) => peer.send(Buffer.concat([Buffer.from("re:"), msg]), r.port, r.address));
	await new Promise((r) => peer.bind(0, "127.0.0.1", r));
	cleanup.push(() => peer.close());
	const { url } = await start({ refuse: () => null });
	const net = wispBackend(url);
	const got = [];
	const flow = net.udp({ host: "127.0.0.1", port: peer.address().port }, {
		onMessage: (d) => got.push(Buffer.from(d).toString()),
		onClose() {},
	});
	// The backend opens the stream asynchronously; resend until the echo comes back.
	await until(() => {
		if (!got.length) flow.send(new TextEncoder().encode("hello"));
		return got.length > 0;
	});
	assert.equal(got[0], "re:hello");
	flow.close();
	net.close?.();
});

test("port forwarding: a TV port reaches the app, both ways, with half-close", async () => {
	const forward = require("../vetro-shard/unkernel-net/forward.js");
	assert.match(forward.valid({ tvPort: 8098, guestPort: 22 }), /taken/);
	assert.match(forward.valid({ tvPort: 80, guestPort: 22 }), /1024/);
	assert.equal(forward.valid({ tvPort: 2223, guestPort: 22 }), null);

	const hub = forward.createHub({ bind: "127.0.0.1" });
	cleanup.push(() => hub.close());
	const { url } = await start({ forward: hub });
	const tvPort = 30000 + Math.floor(Math.random() * 20000);
	hub.configure([{ name: "echo", tvPort, guestPort: 7, on: true }]);

	// A fake app: accepts every OPEN for guest port 7 and answers each DATA in capitals.
	const app = new WebSocket(url + "fwd");
	app.binaryType = "arraybuffer";
	let info = null;
	const opened = [];
	app.onmessage = (e) => {
		const m = new Uint8Array(e.data);
		const dv = new DataView(m.buffer);
		const id = dv.getUint32(1, true);
		const reply = (type, payload) => {
			const b = new Uint8Array(5 + (payload ? payload.length : 0));
			b[0] = type;
			new DataView(b.buffer).setUint32(1, id, true);
			if (payload) b.set(payload, 5);
			app.send(b);
		};
		if (m[0] === 6) info = JSON.parse(new TextDecoder().decode(m.subarray(5)));
		if (m[0] === 1) {
			opened.push(dv.getUint16(5, true));
			reply(2);
		}
		if (m[0] === 3) reply(3, new TextEncoder().encode(new TextDecoder().decode(m.subarray(5)).toUpperCase()));
		if (m[0] === 5) reply(5);
	};
	await until(() => info && info.forwards[0] && info.forwards[0].listening);
	const got = await new Promise((resolveGot, fail) => {
		const { connect } = require("node:net");
		let data = "";
		const s = connect(tvPort, "127.0.0.1", () => s.end("hello"));
		s.on("data", (d) => (data += d));
		s.on("end", () => resolveGot(data));
		s.on("error", fail);
	});
	assert.equal(got, "HELLO");
	assert.deepEqual(opened, [7]);
	assert.equal(hub.state().stats.accepted, 1);
	app.close();
});

test("the app's log lines arrive on /log", async () => {
	const lines = [];
	const { url } = await start({ appLog: (l) => lines.push(l) });
	const ws = new WebSocket(url + "log");
	await new Promise((r) => (ws.onopen = r));
	ws.send("1.23 Compiling the kernel: 4.1 s");
	ws.send("x".repeat(10000));
	await until(() => lines.length === 2);
	assert.equal(lines[0], "1.23 Compiling the kernel: 4.1 s");
	assert.equal(lines[1].length, 4096, "long lines are cut");
	ws.close();
});

test("the Shard starts on its configured port, reports state and stops", async () => {
	let config = { port: 18000 + Math.floor(Math.random() * 2000) };
	const shard = shardFactory({ id: "unkernel-net", config: { get: () => config, set: (c) => (config = c) } });
	shard.start();
	await until(() => shard.status().state !== "starting");
	assert.equal(shard.status().state, "running");
	const res = await fetch(`http://127.0.0.1:${config.port}/`);
	assert.equal(res.status, 426);
	shard.stop();
	assert.equal(shard.status().state, "stopped");
});
