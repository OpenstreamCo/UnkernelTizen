// SPDX-License-Identifier: MIT
// The TV terminal's keyboard layer (tv/input.mjs): key mapping, one byte sequence per key press
// whichever way the key arrives (keydown, IME input, composition), and the space.
import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.window = new EventTarget();
globalThis.document = { body: {}, documentElement: {}, activeElement: null };
const { keyToBytes, createTerminalInput } = await import("../tv/input.mjs");

const ev = (type, props = {}) => {
	const e = new Event(type, { cancelable: true });
	for (const [k, v] of Object.entries(props)) Object.defineProperty(e, k, { value: v });
	return e;
};
const key = (k, props = {}) => ev("keydown", { key: k, keyCode: props.keyCode ?? 0, ...props });

function setup({ appCursor = false, active = true } = {}) {
	const sent = [];
	const term = { textarea: { value: "", focus() {} }, modes: { applicationCursorKeysMode: appCursor } };
	const input = createTerminalInput({ term, send: (b) => sent.push(b), isActive: () => active });
	return { sent, term, stop: () => input.stop() };
}

test("keyToBytes: special keys, control, alt, application cursor mode", () => {
	assert.equal(keyToBytes({ key: "Enter" }), "\r");
	assert.equal(keyToBytes({ key: "Backspace" }), "\x7f");
	assert.equal(keyToBytes({ key: "Tab", shiftKey: true }), "\x1b[Z");
	assert.equal(keyToBytes({ key: "ArrowUp" }), "\x1b[A");
	assert.equal(keyToBytes({ key: "ArrowUp" }, true), "\x1bOA");
	assert.equal(keyToBytes({ key: "Delete" }), "\x1b[3~");
	assert.equal(keyToBytes({ key: "F5" }), "\x1b[15~");
	assert.equal(keyToBytes({ key: "c", ctrlKey: true }), "\x03");
	assert.equal(keyToBytes({ key: "d", ctrlKey: true }), "\x04");
	assert.equal(keyToBytes({ key: "b", altKey: true }), "\x1bb");
	assert.equal(keyToBytes({ key: "ñ" }), "ñ");
	assert.equal(keyToBytes({ key: " " }), " ");
	assert.equal(keyToBytes({ key: "Shift" }), null);
	assert.equal(keyToBytes({ key: "Process", keyCode: 229 }), null);
	assert.equal(keyToBytes({ key: "a", isComposing: true }), null);
});

test("keys with key 'Unidentified' go by keyCode (the space included)", () => {
	assert.equal(keyToBytes({ key: "Unidentified", keyCode: 32 }), " ");
	assert.equal(keyToBytes({ key: "Unidentified", keyCode: 13 }), "\r");
	assert.equal(keyToBytes({ key: "", keyCode: 8 }), "\x7f");
	assert.equal(keyToBytes({ key: "Unidentified", keyCode: 38 }), "\x1b[A");
});

test("a key sent on keydown is not sent again by the input event that follows", () => {
	const { sent, stop } = setup();
	for (const ch of "ls -la") {
		window.dispatchEvent(key(ch));
		window.dispatchEvent(ev("input", { inputType: "insertText", data: ch }));
	}
	window.dispatchEvent(key("Enter", { keyCode: 13 }));
	assert.equal(sent.join(""), "ls -la\r");
	stop();
});

test("an IME key (keyCode 229) sends once, from the input event", () => {
	const { sent, stop } = setup();
	for (const ch of "echo hello world") {
		window.dispatchEvent(key("Process", { keyCode: 229 }));
		window.dispatchEvent(ev("input", { inputType: "insertText", data: ch }));
	}
	assert.equal(sent.join(""), "echo hello world");
	stop();
});

test("a composition sends its result once, at compositionend", () => {
	const { sent, stop } = setup();
	window.dispatchEvent(ev("compositionstart", { data: "" }));
	window.dispatchEvent(ev("input", { inputType: "insertCompositionText", data: "n", isComposing: true }));
	window.dispatchEvent(ev("compositionupdate", { data: "ñ" }));
	window.dispatchEvent(ev("compositionend", { data: "ñ" }));
	assert.deepEqual(sent, ["ñ"]);
	stop();
});

test("the same character typed twice on purpose is sent twice", async () => {
	const { sent, stop } = setup();
	window.dispatchEvent(key("o"));
	await new Promise((r) => setTimeout(r, 200));
	window.dispatchEvent(key("o"));
	assert.equal(sent.join(""), "oo");
	stop();
});

test("keydown is cancelled (no keypress or input event follows) and nothing is sent while inactive", () => {
	let { sent, stop } = setup();
	const e = key("a");
	window.dispatchEvent(e);
	assert.equal(e.defaultPrevented, true);
	stop();
	({ sent, stop } = setup({ active: false }));
	window.dispatchEvent(key("a"));
	window.dispatchEvent(ev("input", { inputType: "insertText", data: "a" }));
	assert.deepEqual(sent, []);
	stop();
});

test("arrows follow the terminal's cursor key mode", () => {
	const { sent, stop } = setup({ appCursor: true });
	window.dispatchEvent(key("ArrowDown", { keyCode: 40 }));
	assert.deepEqual(sent, ["\x1bOB"]);
	stop();
});
