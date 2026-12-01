// SPDX-License-Identifier: MIT
/**
 * Port forwarding in the service: a TCP listener on each TV port, and each connection opened in
 * Linux with the SDK's vm.connect(port) (TCP to the guest's 127.0.0.1 over vsock). Bytes move both
 * ways with back-pressure, half-close included.
 *
 * createForwards({ vm, log, bind }): vm() gives the running kernel or null. Returns
 * { configure(forwards), state(), close() }.
 */
import net from "node:net";

export function createForwards({ vm, log = () => {}, bind = "0.0.0.0" }) {
	const listeners = new Map(); // tvPort -> { server, f, listening, error, active }
	const stats = { accepted: 0, refused: 0 };

	function pipe(tcp, l) {
		const kernel = vm();
		if (!kernel) {
			stats.refused++;
			tcp.destroy();
			return;
		}
		const port = l.f.guestPort;
		tcp.pause();
		tcp.setNoDelay(true);
		let sock = null;
		let done = false;
		const finish = () => {
			if (done) return;
			done = true;
			l.active--;
			tcp.destroy();
			try {
				if (sock) sock.close();
			} catch (e) {}
		};
		l.active++;
		tcp.on("error", finish);
		tcp.on("close", finish);
		kernel.connect(port).then(
			(s) => {
				if (done) {
					try {
						s.close();
					} catch (e) {}
					return;
				}
				sock = s;
				stats.accepted++;
				const writer = s.writable.getWriter();
				const reader = s.readable.getReader();
				tcp.on("data", (d) => {
					tcp.pause();
					writer.write(new Uint8Array(d.buffer, d.byteOffset, d.byteLength)).then(() => tcp.resume(), finish);
				});
				tcp.on("end", () => writer.close().catch(() => {}));
				tcp.resume();
				(async () => {
					for (;;) {
						const { value, done: eof } = await reader.read();
						if (eof) break;
						if (!tcp.write(value)) await new Promise((r) => tcp.once("drain", r));
					}
					tcp.end();
				})().catch(finish);
			},
			(e) => {
				stats.refused++;
				const why = String((e && (e.code || e.message)) || "refused");
				log(`[fwd] Linux port ${port}: ${why}${/REFUSED/i.test(why) ? " (nothing listens there in Linux)" : ""}`);
				finish();
			},
		);
	}

	function open(f) {
		const l = { f, server: null, listening: false, error: null, active: 0 };
		listeners.set(f.tvPort, l);
		const server = net.createServer({ allowHalfOpen: true }, (tcp) => pipe(tcp, l));
		l.server = server;
		server.on("error", (e) => {
			l.listening = false;
			l.error = e.code === "EADDRINUSE" ? "puerto ocupado (¿el Shard de Vetro sigue encendido?)" : e.code === "EACCES" ? "sin permiso para ese puerto" : e.code || e.message;
			log(`[fwd] TV port ${f.tvPort}: ${e.code || e.message}`);
		});
		server.listen(f.tvPort, bind, () => {
			l.listening = true;
			l.error = null;
			log(`[fwd] TV port ${f.tvPort} -> Linux port ${f.guestPort}${f.name ? ` (${f.name})` : ""}`);
		});
	}

	function shut(port) {
		const l = listeners.get(port);
		if (!l) return;
		listeners.delete(port);
		try {
			l.server.close();
		} catch (e) {}
	}

	return {
		stats,
		configure(forwards) {
			const want = new Map(forwards.filter((f) => f.on).map((f) => [f.tvPort, f]));
			for (const [port, l] of [...listeners]) {
				const f = want.get(port);
				if (!f) shut(port);
				else if (f.guestPort !== l.f.guestPort || l.error) shut(port);
				else l.f = f; // the name may change
			}
			for (const [port, f] of want) if (!listeners.has(port)) open(f);
		},
		/** Each configured forward with its state, for the app. */
		state(forwards) {
			return forwards.map((f) => {
				const l = f.on ? listeners.get(f.tvPort) : null;
				return { ...f, listening: !!(l && l.listening), error: l ? l.error : null, active: l ? l.active : 0 };
			});
		},
		close() {
			for (const port of [...listeners.keys()]) shut(port);
		},
	};
}
