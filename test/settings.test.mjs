// SPDX-License-Identifier: MIT
// The TV app's settings: defaults < settings.json < the viewer's choices, unknown values dropped,
// and the disk reset flag that waits for the next start.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

const store = new Map();
globalThis.localStorage = {
	getItem: (k) => (store.has(k) ? store.get(k) : null),
	setItem: (k, v) => store.set(k, String(v)),
	removeItem: (k) => store.delete(k),
};
const { DEFAULTS, loadSettings, requestDiskReset, saveSettings, takeDiskReset } = await import("../tv/settings.mjs");

beforeEach(() => store.clear());

test("defaults, then settings.json, then the viewer's choices", () => {
	assert.deepEqual({ ...loadSettings({}), wisp: undefined, service: undefined }, { ...DEFAULTS, wisp: undefined, service: undefined });
	const file = { memoryMiB: 192, jit: false, wisp: ["ws://127.0.0.1:8790/"] };
	assert.equal(loadSettings(file).memoryMiB, 192);
	assert.equal(loadSettings(file).jit, false);
	assert.deepEqual(loadSettings(file).wisp, ["ws://127.0.0.1:8790/"]);
	saveSettings({ ...loadSettings(file), memoryMiB: 384, fontSize: 30 + 2 });
	const s = loadSettings(file);
	assert.equal(s.memoryMiB, 384);
	assert.equal(s.fontSize, 32);
	assert.equal(s.jit, false, "untouched keys keep the file's value");
});

test("values the panel does not offer are ignored", () => {
	assert.equal(loadSettings({ memoryMiB: 4000, diskMiB: 2048 }).memoryMiB, DEFAULTS.memoryMiB);
	assert.equal(loadSettings({ diskMiB: 2048 }).diskMiB, DEFAULTS.diskMiB);
	store.set("unkernel.settings", "{not json");
	assert.equal(loadSettings({}).memoryMiB, DEFAULTS.memoryMiB);
});

test("a disk reset is asked for once and taken at the next start", () => {
	assert.equal(takeDiskReset(), false);
	requestDiskReset();
	assert.equal(takeDiskReset(), true);
	assert.equal(takeDiskReset(), false);
});
