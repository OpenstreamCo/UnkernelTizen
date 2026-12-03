// SPDX-License-Identifier: MIT
// The background service's pieces that need no kernel: its settings (validation, the Shard's
// forwards taken over once, saving) and the network rules of the direct sockets.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { DEFAULTS, cleanConfig, createConfigStore, forwardProblem } from "../service/config.mjs";
import { guardedBackend } from "../src/guarded-net.mjs";

test("settings keep only known keys and acceptable values", () => {
	const c = cleanConfig({ memoryMiB: 4000, jit: "yes", lan: true, diskMiB: 8192, evil: 1, console: { cols: 90, rows: 30 } });
	assert.equal(c.memoryMiB, DEFAULTS.memoryMiB);
	assert.equal(c.jit, DEFAULTS.jit);
	assert.equal(c.lan, true);
	assert.equal(c.diskMiB, 8192);
	assert.equal(c.evil, undefined);
	assert.deepEqual(c.console, { cols: 90, rows: 30 });
	const f = cleanConfig({ forwards: [{ tvPort: 2500, guestPort: 22, name: "ssh" }, { tvPort: 2500, guestPort: 80 }, { tvPort: 8098, guestPort: 1 }, { tvPort: 80, guestPort: 80 }] }).forwards;
	assert.deepEqual(f, [{ name: "ssh", tvPort: 2500, guestPort: 22, on: true }], "duplicates, reserved and low ports are dropped");
	assert.match(forwardProblem({ tvPort: 8791, guestPort: 22 }), /Vetro or Unkernel/);
	assert.equal(forwardProblem({ tvPort: 2501, guestPort: 22 }), null);
});

test("SSH: on by default with TV 2500 -> 22; only real public keys are kept, once", () => {
	const d = cleanConfig({});
	assert.equal(d.ssh, true);
	assert.deepEqual(d.forwards, [{ name: "ssh", tvPort: 2500, guestPort: 22, on: true }]);
	const key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK0wmN/Cr3JXqmLW7u+g9pTh+wyqDHpSQEIQczXkVx9q pc";
	const c = cleanConfig({ ssh: false, sshKeys: [key, ` ${key} `, "ssh-ed25519 AAAA'; rm -rf /", "ssh-dss AAAAB3Nza", 42, "ssh-rsa AAAAB3NzaC1yc2E= a\nb"] });
	assert.equal(c.ssh, false);
	assert.deepEqual(c.sshKeys, [key]);
	assert.deepEqual(cleanConfig({ sshKeys: "nope" }).sshKeys, []);
	// A change to the defaults' copy must not touch DEFAULTS.
	d.sshKeys.push(key);
	d.forwards[0].tvPort = 2600;
	assert.deepEqual(DEFAULTS.sshKeys, []);
	assert.equal(DEFAULTS.forwards[0].tvPort, 2500);
});

test("the first start takes the Shard's forwards; later changes are saved", () => {
	const dir = mkdtempSync(join(os.tmpdir(), "unkernel-cfg-"));
	try {
		const shard = join(dir, "shard.json");
		writeFileSync(shard, JSON.stringify({ forwards: [{ name: "ssh", tvPort: 2500, guestPort: 22, on: true }] }));
		const s = createConfigStore(dir, { shardConfig: shard });
		assert.deepEqual(s.get().forwards, [{ name: "ssh", tvPort: 2500, guestPort: 22, on: true }]);
		assert.deepEqual(s.update({ lan: true, memoryMiB: 256 }).sort(), ["lan", "memoryMiB"]);
		assert.deepEqual(s.update({ lan: true }), []);
		writeFileSync(shard, JSON.stringify({ forwards: [] }));
		const again = createConfigStore(dir, { shardConfig: shard });
		assert.equal(again.get().lan, true);
		assert.equal(again.get().forwards.length, 1, "the Shard is read only on the first start");
		assert.equal(JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).memoryMiB, 256);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("direct sockets refuse loopback, the TV itself and (unless allowed) the home network", async () => {
	const calls = [];
	const inner = {
		connect: (t) => (calls.push(t.host), { write() {}, end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0 }),
		udp: (t) => (calls.push(`udp ${t.host}`), { send() {}, close() {} }),
		lookup: async () => [],
		close() {},
	};
	let lan = false;
	const b = guardedBackend(inner, { allowLan: () => lan, ownAddresses: () => ({ "192.168.1.21": true }) });
	const attempt = (host) => new Promise((resolve) => {
		b.connect({ host, port: 80 }, { onClose: (e) => resolve(e ? e.message : "closed"), onConnect() {}, onData() {}, onEnd() {}, onDrain() {} });
		setTimeout(() => resolve("allowed"), 50);
	});
	assert.match(await attempt("127.0.0.1"), /reserved/);
	assert.match(await attempt("192.168.1.21"), /this TV/);
	assert.match(await attempt("192.168.1.1"), /private/);
	assert.equal(await attempt("93.184.215.14"), "allowed");
	lan = true;
	assert.equal(await attempt("192.168.1.1"), "allowed");
	assert.match(await attempt("192.168.1.21"), /this TV/, "the TV stays out even with the home network on");
	assert.deepEqual(calls, ["93.184.215.14", "192.168.1.1"]);
	assert.deepEqual(b.stats, { allowed: 2, refused: 4 });
});
