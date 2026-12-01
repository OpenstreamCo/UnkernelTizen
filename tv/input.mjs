// SPDX-License-Identifier: MIT
/**
 * The terminal's keyboard input, done here instead of by xterm.js.
 *
 * On the TV's web engine a key can arrive more than one way: keydown, keypress, and an input event
 * from the IME (the on-screen keyboard, or a USB/Bluetooth keyboard through the IME). xterm.js
 * listens to all of them on its hidden textarea and, there, some keys came twice and the space not
 * at all. This takes every keyboard event first (capture phase on window, so xterm never sees
 * them), turns each key into the bytes a terminal sends, from one source per key press, and
 * drops an input event that repeats what keydown already sent. xterm only draws, and still
 * answers the terminal's own queries (cursor position) through onData.
 */

const CSI = "\x1b[";

/** keyCode for keys that arrive with key "Unidentified" (some TV keyboards and remotes). */
const BY_KEYCODE = {
	8: "Backspace", 9: "Tab", 13: "Enter", 27: "Escape", 32: " ", 33: "PageUp", 34: "PageDown",
	35: "End", 36: "Home", 37: "ArrowLeft", 38: "ArrowUp", 39: "ArrowRight", 40: "ArrowDown", 45: "Insert", 46: "Delete",
};

const FN = { F1: "\x1bOP", F2: "\x1bOQ", F3: "\x1bOR", F4: "\x1bOS", F5: CSI + "15~", F6: CSI + "17~", F7: CSI + "18~", F8: CSI + "19~", F9: CSI + "20~", F10: CSI + "21~", F11: CSI + "23~", F12: CSI + "24~" };

/**
 * The bytes for a keydown, or null when keydown should not send anything (an IME composition,
 * a lone modifier, a key with no meaning in a terminal).
 * appCursor: the terminal asked for application cursor keys (DECCKM), as less and vi do.
 */
export function keyToBytes(e, appCursor = false) {
	if (e.isComposing || e.keyCode === 229) return null;
	let key = e.key;
	if (!key || key === "Unidentified") key = BY_KEYCODE[e.keyCode];
	if (!key) return null;
	const ss3 = (c) => (appCursor ? "\x1bO" + c : CSI + c);
	switch (key) {
		case "Enter": return "\r";
		case "Backspace": return e.altKey ? "\x1b\x7f" : e.ctrlKey ? "\x08" : "\x7f";
		case "Tab": return e.shiftKey ? CSI + "Z" : "\t";
		case "Escape": return "\x1b";
		case "ArrowUp": return ss3("A");
		case "ArrowDown": return ss3("B");
		case "ArrowRight": return ss3("C");
		case "ArrowLeft": return ss3("D");
		case "Home": return ss3("H");
		case "End": return ss3("F");
		case "Insert": return CSI + "2~";
		case "Delete": return CSI + "3~";
		case "PageUp": return CSI + "5~";
		case "PageDown": return CSI + "6~";
	}
	if (FN[key]) return FN[key];
	if (key.length !== 1 || e.metaKey) return null;
	if (e.ctrlKey && !e.altKey) {
		if (key === " " || key === "@") return "\x00";
		if (key === "?") return "\x7f";
		const c = key.toUpperCase().charCodeAt(0);
		return c >= 64 && c <= 95 ? String.fromCharCode(c - 64) : null;
	}
	if (e.altKey && !e.ctrlKey) return "\x1b" + key;
	return key;
}

/**
 * Takes over keyboard input for an xterm.js terminal.
 * term: the Terminal; send(bytes); isActive(): whether keys should go to the terminal now (no
 * menu or panel open); debug(line) or null: one line per event (diagnostics, off by default).
 * Returns { stop() }.
 */
export function createTerminalInput({ term, send, isActive = () => true, debug = null }) {
	const area = term.textarea;
	let last = { data: "", t: 0 }; // what keydown sent last, to drop the input event that repeats it
	const now = () => performance.now();
	const appCursor = () => !!(term.modes && term.modes.applicationCursorKeysMode);
	const trace = (e, sent) => {
		if (!debug) return;
		debug(`${e.type} key=${JSON.stringify(e.key)} code=${e.code || ""} kc=${e.keyCode || 0}` +
			(e.inputType ? ` it=${e.inputType}` : "") + (e.data !== undefined && e.data !== null ? ` data=${JSON.stringify(e.data)}` : "") +
			(e.isComposing ? " composing" : "") + (e.repeat ? " repeat" : "") + ` -> ${sent === null ? "-" : JSON.stringify(sent)}`);
	};
	// The terminal's textarea, or nothing focused. (window: no real key event targets it; tests do.)
	const ours = (e) => e.target === area || e.target === document.body || e.target === document.documentElement || e.target === window;
	const clear = () => {
		if (area) area.value = "";
	};
	const fromIme = (data) => {
		if (!data) return null;
		if (data === last.data && now() - last.t < 150) return null; // keydown already sent it
		return data.replace(/\n/g, "\r");
	};

	function onKeyDown(e) {
		if (!ours(e) || !isActive()) return;
		e.stopPropagation(); // xterm.js must not handle it too
		const bytes = keyToBytes(e, appCursor());
		trace(e, bytes);
		if (bytes === null) return; // IME composition: the input event brings the text
		e.preventDefault(); // no keypress, no input event for this key
		last = { data: bytes, t: now() };
		send(bytes);
	}
	function onKeyPress(e) {
		if (!ours(e)) return;
		e.stopPropagation();
		e.preventDefault();
	}
	function onInput(e) {
		if (!ours(e)) return;
		e.stopPropagation();
		if (e.isComposing || e.inputType === "insertCompositionText") {
			trace(e, null);
			return; // wait for compositionend
		}
		const data = fromIme(e.data !== undefined && e.data !== null ? e.data : area && area.value);
		trace(e, data);
		clear();
		if (data && isActive()) send(data);
	}
	function onComposition(e) {
		if (!ours(e)) return;
		e.stopPropagation();
		if (e.type !== "compositionend") return;
		const data = fromIme(e.data);
		trace(e, data);
		clear();
		if (data && isActive()) send(data);
	}

	const opts = { capture: true };
	window.addEventListener("keydown", onKeyDown, opts);
	window.addEventListener("keypress", onKeyPress, opts);
	window.addEventListener("input", onInput, opts);
	window.addEventListener("compositionstart", onComposition, opts);
	window.addEventListener("compositionupdate", onComposition, opts);
	window.addEventListener("compositionend", onComposition, opts);
	// Keep the keyboard focus in the terminal's textarea (the IME needs a focused text field), but
	// not under a menu: OK on a focused text field opens the TV's on-screen keyboard.
	const refocus = () => {
		if (isActive() && area && document.activeElement !== area) area.focus();
	};
	window.addEventListener("focus", refocus);
	return {
		stop() {
			window.removeEventListener("keydown", onKeyDown, opts);
			window.removeEventListener("keypress", onKeyPress, opts);
			window.removeEventListener("input", onInput, opts);
			window.removeEventListener("compositionstart", onComposition, opts);
			window.removeEventListener("compositionupdate", onComposition, opts);
			window.removeEventListener("compositionend", onComposition, opts);
			window.removeEventListener("focus", refocus);
		},
	};
}
