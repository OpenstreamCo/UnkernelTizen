// SPDX-License-Identifier: MIT
/**
 * The service's port (8791): the app's terminal connections (WebSocket at /term), a status page
 * (GET /status, JSON) for diagnostics over SSH and commands in Linux (POST /exec, below). Only for
 * connections from the TV itself: the app
 * reaches it on the TV's LAN address (Tizen's access policy can refuse 127.0.0.1 to a web app), and
 * anything else on the network is cut at once.
 */
import http from "node:http";
import wisp from "../vetro-shard/unkernel-net/wisp.js";
import { SERVICE_PORT } from "./config.mjs";

export function startServer({ host, port = SERVICE_PORT, bind = "0.0.0.0", log = () => {}, localOnly = true }) {
	let own = wisp.ownAddresses();
	let ownAt = Date.now();
	const fromTv = (addr) => {
		if (Date.now() - ownAt > 30000) {
			own = wisp.ownAddresses();
			ownAt = Date.now();
		}
		return wisp.fromThisTv(addr, own);
	};
	const stats = { foreign: 0, terminals: 0 };
	const server = http.createServer((req, res) => {
		if (req.url === "/status") {
			res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
			res.end(JSON.stringify({ ...host.status(), server: stats }, null, "\t"));
			return;
		}
		if (req.url.startsWith("/exec")) {
			execRequest(req, res);
			return;
		}
		res.writeHead(404, { "content-type": "text/plain" });
		res.end("Unkernel: the Linux service of the Unkernel app. GET /status, POST /exec\n");
	});

	// POST /exec?user=root&timeout=s, body: a shell script; answers { exitCode, signal, stdout, stderr }.
	// For programs on the TV (curl over Vetro's SSH: scripts/tv-exec.mjs), not for web pages: a
	// page's POST always carries Origin, and X-Unkernel would need a CORS preflight it never gets.
	function execRequest(req, res) {
		const reply = (code, obj) => {
			res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
			res.end(JSON.stringify(obj) + "\n");
		};
		if (req.method !== "POST" || req.headers.origin !== undefined || req.headers["x-unkernel"] !== "1") {
			reply(403, { error: "POST with X-Unkernel: 1, from a program on the TV" });
			req.resume();
			return;
		}
		const q = new URL(req.url, "http://tv").searchParams;
		const user = q.get("user") || "root";
		const timeoutS = Math.min(Math.max(Number(q.get("timeout")) || 120, 1), 1800);
		const parts = [];
		let size = 0;
		req.on("data", (d) => {
			size += d.length;
			if (size <= 256 << 10) parts.push(d);
		});
		req.on("end", () => {
			if (size > 256 << 10) return reply(413, { error: "script over 256 KiB" });
			const script = Buffer.concat(parts).toString("utf8");
			log(`[exec] as ${user}: ${script.length > 120 ? script.slice(0, 120) + "…" : script}`);
			host.exec(script, { user, timeoutMs: timeoutS * 1000 }).then(
				(r) => reply(200, { exitCode: r.exitCode, signal: r.signal, stdout: r.stdout, stderr: r.stderr }),
				(e) => reply(409, { error: String((e && e.message) || e) }),
			);
		});
	}
	if (localOnly) {
		server.on("connection", (sock) => {
			if (!fromTv(sock.remoteAddress)) {
				stats.foreign++;
				sock.destroy();
			}
		});
	}
	server.on("upgrade", (req, socket, head) => {
		const key = req.headers["sec-websocket-key"];
		if (!key || String(req.headers.upgrade).toLowerCase() !== "websocket" || !req.url.startsWith("/term")) {
			socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
			return;
		}
		// Which origin the app's WebSocket carries on the TV, to limit /term to it later (any page in
		// the TV's browser could otherwise open this terminal too).
		log(`[term] connection, origin ${req.headers.origin || "none"}`);
		socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${wisp.acceptKey(key)}\r\n\r\n`);
		let session = null;
		const ws = new wisp.WebSocketConn(socket, head, {
			message: (m) => session && session.message(new Uint8Array(m.buffer, m.byteOffset, m.byteLength)),
			drain: () => {},
			close: () => {
				stats.terminals--;
				if (session) session.close();
			},
		});
		stats.terminals++;
		session = host.attach({
			send: (u8) => ws.send(Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength)),
			close: () => ws.fail(1000),
			backlog: () => ws.backlog(),
		});
	});
	let retry = null;
	const listen = () => server.listen(port, bind);
	server.on("listening", () => log(`[service] listening on ${bind}:${server.address().port}`));
	server.on("error", (e) => {
		log(`[service] port ${port}: ${e.code || e.message}; trying again in 5 s`);
		clearTimeout(retry);
		retry = setTimeout(listen, 5000);
	});
	listen();
	return {
		stats,
		server,
		close: () => new Promise((r) => {
			clearTimeout(retry);
			server.close(() => r());
		}),
	};
}
