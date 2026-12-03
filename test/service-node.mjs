// SPDX-License-Identifier: MIT
// The background service end to end, in Node (run it with Node 18 too: the TV's engine).
// Builds service/*.js, runs service/linux.js in this process, and plays the app: connects to
// /term, waits for the shell, runs commands, leaves and comes back (the screen must be kept),
// resizes, uses a port forward, writes a file, restarts Linux (the file must still be there),
// stops it, starts it with Enter, reads /status, runs a command with POST /exec and, with --net,
// turns SSH on (openssh installed from the internet, sshd answering on a forwarded port).
//
//   node test/service-node.mjs [--net] [--keep] [--timeout=s]
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildService } from "../scripts/build-service.mjs";

const require = createRequire(import.meta.url);
const WebSocket = require("ws");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = Object.fromEntries(process.argv.slice(2).map((a) => {
	const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
	return m ? [m[1], m[2] ?? true] : [a, true];
}));
const PORT = 18791;
const FWD_PORT = 18222;
const t0 = Date.now();
const ms = () => `${String(Date.now() - t0).padStart(6)} ms`;
const step = (s) => console.error(`[test] ${ms()} ${s}`);
setTimeout(() => {
	console.error(`[test] timeout after ${args.timeout ?? (args.net ? 480 : 240)} s`);
	process.exit(3);
}, Number(args.timeout ?? (args.net ? 480 : 240)) * 1000).unref();

// The package's files, as on the TV: unkernel.wasm (Asyncify kernel) and alpine.erofs.
const pkgDir = resolve(root, "build/svc-pkg");
mkdirSync(pkgDir, { recursive: true });
if (!existsSync(join(pkgDir, "unkernel.wasm"))) copyFileSync(resolve(root, "build/unkernel-asyncify.wasm"), join(pkgDir, "unkernel.wasm"));
if (!existsSync(join(pkgDir, "alpine.erofs"))) {
	const { fetchDistro } = await import("unkernel");
	copyFileSync(await fetchDistro("alpine"), join(pkgDir, "alpine.erofs"));
}
const out = await buildService(resolve(root, "build/svc-test"));
const dataDir = mkdtempSync(join(os.tmpdir(), "unkernel-svc-"));
const WEB = { name: "web", tvPort: FWD_PORT, guestPort: 8080, on: true };
// SSH off until the end (with --net it is turned on there, as from the app's settings).
writeFileSync(join(dataDir, "config.json"), JSON.stringify({ memoryMiB: 192, jit: true, net: !!args.net, ssh: false, forwards: [WEB] }));
step(`Node ${process.versions.node}; data ${dataDir}`);

const { run } = require(join(out.outDir, "linux.js"));
const svc = run({ pkgDir, dataDir, version: "test", port: PORT, log: (l) => console.error(`[svc] ${l}`) });

// ---- a client like the app -------------------------------------------------------------------
function client(cols, rows) {
	const ws = new WebSocket(`ws://127.0.0.1:${PORT}/term`);
	ws.binaryType = "nodebuffer";
	const c = { ws, text: "", screen: null, state: null, waiters: [] };
	const check = () => {
		c.waiters = c.waiters.filter((w) => {
			if (!w.test()) return true;
			w.ok();
			return false;
		});
	};
	ws.on("open", () => ws.send(Buffer.concat([Buffer.from([1]), Buffer.from(JSON.stringify({ t: "hello", cols, rows }))])));
	ws.on("message", (m) => {
		const type = m[0];
		const body = m.subarray(1);
		if (type === 0) c.text += body.toString("utf8");
		else if (type === 2) c.screen = body.toString("utf8");
		else if (type === 1) c.state = JSON.parse(body.toString("utf8"));
		check();
	});
	c.wait = (test, what, s = 60) => new Promise((ok, fail) => {
		if (test()) return ok();
		const timer = setTimeout(() => fail(new Error(`timed out waiting for ${what}`)), s * 1000);
		c.waiters.push({ test, ok: () => (clearTimeout(timer), ok()) });
	});
	c.until = (re, s) => c.wait(() => re.test(c.text), String(re), s);
	c.type = (s) => ws.send(Buffer.concat([Buffer.from([0]), Buffer.from(s)]));
	c.json = (o) => ws.send(Buffer.concat([Buffer.from([1]), Buffer.from(JSON.stringify(o))]));
	c.opened = new Promise((ok, fail) => {
		ws.once("open", ok);
		ws.once("error", fail);
	});
	c.close = () => new Promise((r) => {
		ws.once("close", r);
		ws.close();
	});
	return c;
}

async function connectRetry(cols, rows) {
	for (let i = 0; ; i++) {
		const c = client(cols, rows);
		try {
			await c.opened;
			return c;
		} catch (e) {
			if (i > 50) throw e;
			await new Promise((r) => setTimeout(r, 200));
		}
	}
}

function tcpRead(port, until, s = 20) {
	return new Promise((ok, fail) => {
		let got = "";
		const sock = net.connect(port, "127.0.0.1");
		const timer = setTimeout(() => {
			sock.destroy();
			fail(new Error(`forward: got ${JSON.stringify(got)}`));
		}, s * 1000);
		sock.on("data", (d) => {
			got += d.toString();
			if (until.test(got)) {
				clearTimeout(timer);
				sock.destroy();
				ok(got);
			}
		});
		sock.on("error", (e) => {
			clearTimeout(timer);
			fail(e);
		});
	});
}

let failed = false;
try {
	const a = await connectRetry(100, 30);
	step("connected");
	await a.wait(() => a.screen !== null, "the screen");
	await a.until(/Welcome to/, 90);
	step("shell up");
	a.type("echo A-$((40+2)); stty size\n");
	await a.until(/A-42/);
	await a.until(/30 100/);
	step("commands and the app's size (30x100) work");

	// A listener in Linux for the forward: TV port 18222 -> Linux 8080.
	a.type("(while true; do echo HELLO-FWD | nc -l -p 8080; done) >/dev/null 2>&1 &\n");
	await new Promise((r) => setTimeout(r, 1500));
	const got = await tcpRead(FWD_PORT, /HELLO-FWD/);
	step(`port forward: ${JSON.stringify(got.trim())}`);

	a.type("echo kept-on-disk > ~/persist.txt; sync; echo WROTE\n");
	await a.until(/WROTE/);
	await a.close();
	step("app gone; Linux keeps running");

	const b = await connectRetry(80, 25);
	await b.wait(() => b.screen !== null, "the screen on reconnect");
	if (!/A-42/.test(b.screen)) throw new Error(`the screen on reconnect lacks earlier output: ${JSON.stringify(b.screen.slice(-300))}`);
	step(`reconnected: screen kept (${b.screen.length} bytes)`);
	b.type("stty size\n");
	await b.until(/25 80/);
	step("resized to 25x80");

	b.json({ t: "restart" });
	await b.wait(() => b.state && b.state.state === "stopping", "stopping");
	await b.wait(() => b.state && b.state.state === "running", "running again", 90);
	b.text = "";
	await b.until(/Welcome to/, 90);
	b.type("cat ~/persist.txt\n");
	await b.until(/kept-on-disk/);
	step("restart: the disk kept the file");

	b.json({ t: "stop" });
	await b.wait(() => b.state && b.state.state === "stopped", "stopped", 30);
	step("stopped");
	b.text = "";
	b.type("\r");
	await b.wait(() => b.state && b.state.state === "running", "running after Enter", 90);
	await b.until(/Welcome to/, 90);
	step("Enter started it again");

	const st = await fetch(`http://127.0.0.1:${PORT}/status`).then((r) => r.json());
	step(`/status: ${st.state}, ${st.memoryMiB} MiB, disk ${(st.disk.used / 1048576).toFixed(1)} of ${(st.disk.size / 1048576).toFixed(0)} MiB, forwards ${JSON.stringify(st.forwards.map((f) => [f.tvPort, f.listening]))}`);

	// POST /exec: a program run as root, outside the console; refused without X-Unkernel.
	const exec = (script) => fetch(`http://127.0.0.1:${PORT}/exec`, { method: "POST", headers: { "x-unkernel": "1" }, body: script }).then((r) => r.json());
	const ex = await exec("id -u; echo EXEC-OK");
	if (ex.exitCode !== 0 || ex.stdout !== "0\nEXEC-OK\n") throw new Error(`/exec: ${JSON.stringify(ex)}`);
	const denied = await fetch(`http://127.0.0.1:${PORT}/exec`, { method: "POST", body: "id" });
	if (denied.status !== 403) throw new Error(`/exec without X-Unkernel: ${denied.status}`);
	step("/exec runs as root; without X-Unkernel it is refused");

	if (args.net) {
		// As 0.5.0 left the TV: OpenSSH installed and its sshd running. The setup must stop it and
		// keep its ed25519 server key for dropbear (clients see the same server).
		const old = await exec("apk add -q --no-progress openssh-server openssh-keygen && ssh-keygen -A >/dev/null && /usr/sbin/sshd && cut -d' ' -f2 /etc/ssh/ssh_host_ed25519_key.pub");
		if (old.exitCode !== 0) throw new Error(`openssh as in 0.5.0: ${JSON.stringify(old)}`);
		const oldKey = old.stdout.trim();
		step("OpenSSH running, as 0.5.0 left it");

		// SSH by itself, turned on from the settings: dropbear from the internet the first time,
		// running, the key in user's authorized_keys; TV 18022 -> Linux 22.
		const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK0wmN/Cr3JXqmLW7u+g9pTh+wyqDHpSQEIQczXkVx9q unkernel-test";
		b.json({ t: "config", config: { ssh: true, sshKeys: [KEY], forwards: [WEB, { name: "ssh", tvPort: 18022, guestPort: 22, on: true }] } });
		await b.wait(() => b.state && b.state.ssh && (b.state.ssh.state === "ready" || b.state.ssh.state === "error"), "ssh set up", 300);
		if (b.state.ssh.state !== "ready") throw new Error(`ssh: ${b.state.ssh.detail}`);
		// What TV port 18022 says first: sshd's banner, or null (closed, refused, silent).
		const bannerOf = () => new Promise((ok) => {
			const s = net.connect(18022, "127.0.0.1");
			const done = (v) => {
				s.destroy();
				ok(v);
			};
			s.once("data", (d) => done(d.toString().trim()));
			s.once("error", () => done(null));
			s.once("close", () => done(null));
			setTimeout(() => done(null), 15000);
		});
		const banner = await bannerOf();
		if (!/^SSH-2\.0-dropbear/.test(banner || "")) throw new Error(`banner: ${banner}`);
		const ak = await exec("cat /home/user/.ssh/authorized_keys");
		if (!ak.stdout.includes(KEY)) throw new Error(`authorized_keys: ${JSON.stringify(ak)}`);
		const after = await exec("for p in $(pgrep sshd); do cat /proc/$p/comm; done | grep -cx sshd || true; dropbearkey -y -f /etc/dropbear/dropbear_ed25519_host_key | grep '^ssh-ed25519' | cut -d' ' -f2");
		const [sshds, newKey] = after.stdout.trim().split("\n");
		if (sshds !== "0") throw new Error(`OpenSSH still running: ${after.stdout}`);
		if (newKey !== oldKey) throw new Error(`server key changed: ${oldKey} -> ${newKey}`);
		step(`SSH by itself: ${b.state.ssh.detail}; OpenSSH stopped, same server key; TV port 18022 answers ${banner}`);

		// Off and on again while Linux runs: dropbear stops; then the setup finds none and starts one.
		b.json({ t: "config", config: { ssh: false } });
		await b.wait(() => b.state && b.state.ssh && b.state.ssh.state === "off", "ssh off", 30);
		if ((await bannerOf()) !== null) throw new Error("the SSH server still answers with SSH off");
		b.json({ t: "config", config: { ssh: true } });
		await b.wait(() => b.state && b.state.ssh && (b.state.ssh.state === "ready" || b.state.ssh.state === "error"), "ssh on again", 120);
		if (b.state.ssh.state !== "ready") throw new Error(`ssh on again: ${b.state.ssh.detail}`);
		if (!/^SSH-2\.0-dropbear/.test((await bannerOf()) || "")) throw new Error("no banner with SSH on again");
		step(`SSH off and on again: ${b.state.ssh.detail}`);
	}

	b.json({ t: "stop" });
	await b.wait(() => b.state && b.state.state === "stopped", "stopped", 30);
	await b.close();
	console.error("SERVICE-TEST-OK");
} catch (e) {
	failed = true;
	console.error(`[test] FAILED: ${e.stack || e}`);
}
svc.host.close();
// A failed run may leave a client connected, and the server's close waits for it.
setTimeout(() => process.exit(failed ? 1 : 0), 3000).unref();
await svc.server.close();
if (!args.keep) rmSync(dataDir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
