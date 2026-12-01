// SPDX-License-Identifier: MIT
/**
 * Linux's network with real sockets (the SDK's directBackend in Node), behind the same rules as
 * the Vetro Shard's Wisp server: never loopback, link-local, multicast, reserved ranges or this
 * TV's own addresses; the home network only when allowLan() says so. Names are resolved here
 * first, so a name that points at a refused address is refused too.
 *
 * guardedBackend(inner, { allowLan, ownAddresses, log }) wraps a backend ({ connect, udp, lookup,
 * close }) and returns one with the same shape.
 */
import dns from "node:dns";
import net from "node:net";
import wisp from "../vetro-shard/unkernel-net/wisp.js";

const OWN_TTL_MS = 30000; // the TV's addresses change with DHCP or Wi-Fi/Ethernet

export function guardedBackend(inner, { allowLan = () => false, ownAddresses = wisp.ownAddresses, log = () => {} } = {}) {
	let own = ownAddresses();
	let ownAt = Date.now();
	const ownNow = () => {
		if (Date.now() - ownAt > OWN_TTL_MS) {
			own = ownAddresses();
			ownAt = Date.now();
		}
		return own;
	};
	const stats = { allowed: 0, refused: 0 };

	// cb(why, ip): why is null when the connection may go ahead. Always asynchronous.
	function admit(kind, host, port, cb) {
		const decide = (err, ip) => {
			const why = err ? `unresolved (${err.code || err.message})` : wisp.refused(ip, !!allowLan(), ownNow());
			if (why) {
				stats.refused++;
				log(`[net] ${kind} ${host}:${port} refused: ${why}`);
			} else stats.allowed++;
			cb(why, ip);
		};
		if (net.isIPv4(host)) setImmediate(decide, null, host);
		else if (typeof host !== "string" || !/^[A-Za-z0-9.-]{1,253}$/.test(host)) setImmediate(decide, new Error("bad host name"));
		else dns.lookup(host, { family: 4 }, (err, ip) => decide(err, ip));
	}

	// A handle whose calls wait until the real one exists (or are dropped if it never will).
	function deferred(names) {
		let real = null;
		let dead = false;
		const queue = [];
		const h = {
			attach(r) {
				real = r;
				for (const f of queue.splice(0)) f(r);
			},
			kill() {
				dead = true;
				queue.length = 0;
			},
			get dead() {
				return dead;
			},
			api: {},
		};
		for (const n of names) {
			h.api[n] = (...a) => {
				if (real) return real[n](...a);
				if (!dead) queue.push((r) => r[n](...a));
			};
		}
		return { h, real: () => real };
	}

	return {
		stats,
		connect(target, ev) {
			const { h, real } = deferred(["write", "end", "pause", "resume"]);
			admit("tcp", target.host, target.port, (why, ip) => {
				if (h.dead) return;
				if (why) {
					h.kill();
					ev.onClose(new Error(`refused: ${why}`));
				} else h.attach(inner.connect({ ...target, host: ip }, ev));
			});
			return {
				...h.api,
				destroy() {
					const r = real();
					if (r) r.destroy();
					else h.kill();
				},
				get buffered() {
					const r = real();
					return r ? r.buffered : 0;
				},
			};
		},
		udp(target, ev) {
			const { h, real } = deferred(["send"]);
			admit("udp", target.host, target.port, (why, ip) => {
				if (h.dead) return;
				if (why) {
					h.kill();
					ev.onClose(new Error(`refused: ${why}`));
				} else h.attach(inner.udp({ ...target, host: ip }, ev));
			});
			return {
				...h.api,
				close() {
					const r = real();
					if (r) r.close();
					else h.kill();
				},
			};
		},
		lookup: (name) => inner.lookup(name),
		close: () => inner.close(),
	};
}
