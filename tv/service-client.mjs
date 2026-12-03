// SPDX-License-Identifier: MIT
/**
 * The app's connection to the background service (service/protocol.mjs over a WebSocket at
 * /term). Tries each address in turn (127.0.0.1, then the TV's LAN addresses: Tizen's access policy
 * may refuse the loopback to a web app) and reconnects by itself if the service restarts; each
 * connection starts with hello { cols, rows } and the service answers with the screen and its
 * state.
 *
 * connectService({ urls, size(), onBytes(u8), onScreen(text), onState(state), onLink(up), log,
 * firstTimeoutMs, slowMs, onSlow() }) resolves on the first connection, or rejects after
 * firstTimeoutMs without one. onSlow runs once if there is none after slowMs (the app starts the
 * service then) and the same client keeps trying: there is only ever one connection, so the
 * output is never shown twice. Returns { sendBytes(stringOrU8), json(obj), close(), url() }.
 */
import { BYTES, JSON_MSG, SCREEN, frame, jsonFrame, parseFrame } from "../service/protocol.mjs";

export function connectService({ urls, size, onBytes, onScreen, onState, onLink = () => {}, log = () => {}, firstTimeoutMs = 4000, slowMs = 0, onSlow = null }) {
	const dec = new TextDecoder();
	let ws = null; // the open connection
	let trying = null; // the connection on its way, if any
	let at = 0;
	let closed = false;
	let everConnected = false;
	let current = null;
	let retryMs = 500;

	return new Promise((resolve, reject) => {
		let slowTimer = null;
		let firstTimer = null;
		const stop = () => {
			closed = true;
			clearTimeout(slowTimer);
			clearTimeout(firstTimer);
			for (const s of [ws, trying]) {
				try {
					if (s) s.close();
				} catch (e) {}
			}
			ws = trying = null;
		};
		if (onSlow && slowMs > 0) {
			slowTimer = setTimeout(() => {
				if (everConnected || closed) return;
				retryMs = 500;
				onSlow();
			}, slowMs);
		}
		firstTimer = setTimeout(() => {
			if (everConnected) return;
			stop();
			reject(new Error(`the Linux service does not answer (${urls.join(", ")})`));
		}, firstTimeoutMs);

		const api = {
			sendBytes(d) {
				if (ws && ws.readyState === 1) ws.send(frame(BYTES, typeof d === "string" ? new TextEncoder().encode(d) : d));
			},
			json(obj) {
				if (ws && ws.readyState === 1) ws.send(jsonFrame(obj));
			},
			close: stop,
			url: () => current,
		};

		function next() {
			at = (at + 1) % urls.length;
			// Before the first connection the service may be starting: look again soon.
			const wait = at === 0 ? (retryMs = Math.min(retryMs * 2, everConnected ? 5000 : 2000)) : 100;
			if (!closed) setTimeout(open, wait);
		}

		function open() {
			if (closed || ws || trying) return;
			let s;
			let up = false;
			try {
				s = new WebSocket(urls[at]);
			} catch (e) {
				next();
				return;
			}
			trying = s;
			s.binaryType = "arraybuffer";
			s.onopen = () => {
				if (trying === s) trying = null;
				if (closed) {
					s.close();
					return;
				}
				up = true;
				ws = s;
				current = urls[at];
				retryMs = 500;
				const { cols, rows } = size();
				s.send(jsonFrame({ t: "hello", cols, rows }));
				if (!everConnected) {
					everConnected = true;
					clearTimeout(firstTimer);
					clearTimeout(slowTimer);
					log(`[service] connected to ${current}`);
					resolve(api);
				} else log(`[service] reconnected to ${current}`);
				onLink(true);
			};
			s.onmessage = (e) => {
				if (s !== ws) return; // not the connection in use (one given up on)
				const m = parseFrame(new Uint8Array(e.data));
				if (m.type === BYTES) onBytes(m.bytes);
				else if (m.type === SCREEN) onScreen(dec.decode(m.bytes));
				else if (m.type === JSON_MSG && m.json && m.json.t === "state") onState(m.json);
			};
			s.onerror = () => {};
			s.onclose = () => {
				if (trying === s) trying = null;
				if (ws === s) ws = null;
				if (closed) return;
				if (up) {
					onLink(false);
					setTimeout(open, retryMs);
				} else next();
			};
		}
		open();
	});
}
