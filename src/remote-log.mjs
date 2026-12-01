// SPDX-License-Identifier: MIT
/**
 * The app's log lines to the Vetro Shard (ws://127.0.0.1:<port>/log), which writes them to
 * app.log in its folder: Tizen keeps no console of web apps (dlog enable_apps is off), so this is
 * how the app can be followed from SSH. Lines wait in memory (the newest 500) until connected.
 */
export function createRemoteLog({ max = 500 } = {}) {
	const pending = [];
	let ws = null;
	let urls = null;
	let idx = 0;
	let retryMs = 2000;
	let stopped = false;

	function flush() {
		while (ws && ws.readyState === 1 && pending.length) ws.send(pending.shift());
	}
	function connect() {
		if (stopped || !urls) return;
		let s;
		let opened = false;
		const next = () => {
			// Try the next address at once; once all failed, back off.
			idx = (idx + 1) % urls.length;
			const wait = idx === 0 ? (retryMs = Math.min(retryMs * 2, 60000)) : 300;
			if (!stopped) setTimeout(connect, wait);
		};
		try {
			s = new WebSocket(urls[idx]);
		} catch (e) {
			next();
			return;
		}
		s.onopen = () => {
			opened = true;
			ws = s;
			retryMs = 2000;
			flush();
		};
		s.onerror = () => {};
		s.onclose = () => {
			if (ws === s) ws = null;
			if (opened) {
				if (!stopped) setTimeout(connect, retryMs);
			} else next();
		};
	}
	return {
		/** Start sending to url, or to the first of several that answers (lines logged before are sent first). */
		start(u) {
			if (urls) return;
			urls = Array.isArray(u) ? u : [u];
			if (!urls.length) return;
			connect();
		},
		line(text) {
			pending.push(text);
			if (pending.length > max) pending.splice(0, pending.length - max);
			flush();
		},
		stop() {
			stopped = true;
			if (ws) ws.close();
		},
	};
}
