// SPDX-License-Identifier: MIT
/**
 * Port forwarding, the app's side: the Vetro Shard (vetro-shard/unkernel-net/forward.js) accepts
 * connections on TV ports and announces each one on a control WebSocket (ws://127.0.0.1:<port>/fwd);
 * this opens it in the guest with the SDK's vm.connect(port) (TCP to the guest's 127.0.0.1 over
 * vsock) and moves the bytes both ways, half-close included. Reconnects while the app runs.
 *
 * Messages: [type u8][id u32 LE][payload]. OPEN 1 (guest port u16), ACCEPT 2, DATA 3, CLOSE 4,
 * END 5, INFO 6 (JSON { forwards }).
 */

const OPEN = 1;
const ACCEPT = 2;
const DATA = 3;
const CLOSE = 4;
const END = 5;
const INFO = 6;
const CHUNK = 65536;

function message(type, id, payload) {
	const b = new Uint8Array(5 + (payload ? payload.length : 0));
	b[0] = type;
	new DataView(b.buffer).setUint32(1, id, true);
	if (payload) b.set(payload, 5);
	return b;
}

/**
 * opts: url (the Shard's control WebSocket) or urls (several, the first that answers), vm (the
 * kernel handle), log(line), onInfo(forwards). Returns { stop(), stats }.
 */
export function startPortForwarding({ url, urls, vm, log = () => {}, onInfo = () => {} }) {
	const targets = urls && urls.length ? urls : [url];
	let target = 0;
	const conns = new Map();
	const stats = { opened: 0, refused: 0, active: 0 };
	const enc = new TextEncoder();
	let ws = null;
	let stopped = false;
	let retryMs = 1000;
	let announced = false;

	const send = (m) => {
		if (ws && ws.readyState === 1) ws.send(m);
	};

	function finish(id, tellShard) {
		const c = conns.get(id);
		if (!c) return;
		conns.delete(id);
		stats.active--;
		try {
			c.sock.close();
		} catch (e) {}
		if (tellShard) send(message(CLOSE, id));
	}

	function maybeDone(id, c) {
		if (c.readDone && c.writeDone) finish(id, true);
	}

	async function open(id, port) {
		let sock;
		try {
			sock = await vm.connect(port);
		} catch (e) {
			stats.refused++;
			const why = String((e && (e.code || e.message)) || "refused");
			log(`[fwd] Linux port ${port}: ${why}${/REFUSED/i.test(why) ? " (nothing listens there in Linux)" : ""}`);
			send(message(CLOSE, id, enc.encode(why)));
			return;
		}
		if (stopped || !ws) {
			try {
				sock.close();
			} catch (e) {}
			return;
		}
		const c = { sock, writer: sock.writable.getWriter(), reader: sock.readable.getReader(), queue: Promise.resolve(), readDone: false, writeDone: false };
		conns.set(id, c);
		stats.opened++;
		stats.active++;
		send(message(ACCEPT, id));
		(async () => {
			try {
				for (;;) {
					const { value, done } = await c.reader.read();
					if (done) break;
					for (let o = 0; o < value.length; o += CHUNK) send(message(DATA, id, value.subarray(o, o + CHUNK)));
				}
				if (!conns.has(id)) return;
				send(message(END, id));
				c.readDone = true;
				maybeDone(id, c);
			} catch (e) {
				finish(id, true);
			}
		})();
	}

	function onMessage(m) {
		if (m.length < 5) return;
		const dv = new DataView(m.buffer, m.byteOffset, m.byteLength);
		const type = m[0];
		const id = dv.getUint32(1, true);
		if (type === INFO) {
			try {
				onInfo(JSON.parse(new TextDecoder().decode(m.subarray(5))).forwards || []);
			} catch (e) {}
			return;
		}
		if (type === OPEN) {
			if (m.length >= 7) open(id, dv.getUint16(5, true));
			return;
		}
		const c = conns.get(id);
		if (!c) return;
		if (type === DATA) {
			const bytes = m.slice(5);
			c.queue = c.queue.then(() => c.writer.write(bytes)).catch(() => finish(id, true));
		} else if (type === END) {
			c.queue = c.queue
				.then(() => c.writer.close())
				.then(() => {
					c.writeDone = true;
					maybeDone(id, c);
				})
				.catch(() => finish(id, true));
		} else if (type === CLOSE) {
			finish(id, false);
		}
	}

	function connect() {
		if (stopped) return;
		let s;
		let opened = false;
		const next = () => {
			// The next address at once; once all failed, back off.
			target = (target + 1) % targets.length;
			if (!stopped) setTimeout(connect, target === 0 ? (retryMs = Math.min(retryMs * 2, 30000)) : 300);
		};
		try {
			s = new WebSocket(targets[target]);
		} catch (e) {
			next();
			return;
		}
		s.binaryType = "arraybuffer";
		s.onopen = () => {
			opened = true;
			ws = s;
			retryMs = 1000;
			if (!announced) log(`[fwd] connected to ${targets[target]}`);
			announced = true;
		};
		s.onmessage = (e) => onMessage(new Uint8Array(e.data));
		s.onerror = () => {};
		s.onclose = () => {
			if (ws === s) ws = null;
			for (const id of [...conns.keys()]) finish(id, false);
			if (opened) {
				if (!stopped) setTimeout(connect, retryMs);
			} else next();
		};
	}

	connect();
	return {
		stats,
		stop() {
			stopped = true;
			for (const id of [...conns.keys()]) finish(id, true);
			if (ws) ws.close();
		},
	};
}
