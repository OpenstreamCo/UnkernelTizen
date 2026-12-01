// SPDX-License-Identifier: MIT
/**
 * Linux in the background service: boots the kernel, keeps it running while the app comes and
 * goes, and serves the app's terminal connections.
 *
 * The console's output also goes into a headless terminal (xterm.js without a screen): when the
 * app connects it gets the screen as it is (SCREEN), then the live output. That terminal is also
 * the one that answers Linux's queries (cursor position), so the app's own terminal must not.
 * Disk: a sparse file in the data folder (the template is written into it the first time; it
 * only grows). Network: real sockets behind the TV's rules (src/guarded-net.mjs). Port forwards
 * from the TV's own ports (forwards.mjs).
 */
import fs from "node:fs";
import path from "node:path";
import { BaseDisk, FileBase, FileDisk, bundledBoot, createKernel, directBackend, readKwsparse } from "unkernel";
import xtermHeadless from "@xterm/headless";
import xtermSerialize from "@xterm/addon-serialize";
import { guardedBackend } from "../src/guarded-net.mjs";
import { CHOICES, createConfigStore } from "./config.mjs";
import { NEEDS_RESTART, cleanSshKeys } from "./shared.mjs";
import { createForwards } from "./forwards.mjs";
import { BYTES, JSON_MSG, SCREEN, frame, jsonFrame, parseFrame } from "./protocol.mjs";

const { Terminal } = xtermHeadless;
const { SerializeAddon } = xtermSerialize;

const enc = new TextEncoder();
const SYNC_EVERY_MS = 60000; // Linux writes its disk cache to the file at least this often
const MAX_BACKLOG = 8 << 20; // a client this far behind is dropped (it reconnects and gets the screen)
const MAX_CLIENTS = 4;
const SCROLLBACK = 1000;
const SSH_SETUP_MS = 10 * 60000; // the first time it downloads dropbear

// sh: pid_of NAME PIDFILE prints the pid of a daemon's listener (its pid file, else the oldest
// process of that name), checked in /proc: a pid file can outlive its process, and pgrep -x misses
// OpenSSH 10's sshd. stop_named NAME PIDFILE stops it and waits.
const PIDS = `pid_of() {
	for p in $(cat "$2" 2>/dev/null) $(pgrep -o "$1" 2>/dev/null); do
		if [ "$(cat /proc/$p/comm 2>/dev/null)" = "$1" ]; then echo $p; return 0; fi
	done
	return 1
}
stop_named() {
	p=$(pid_of "$1" "$2") || return 0
	kill $p
	for i in 1 2 3 4 5 6 7 8 9 10; do pid_of "$1" "$2" >/dev/null || break; sleep 0.2; done
	if q=$(pid_of "$1" "$2"); then echo "$1 $q still running"; return 1; fi
	echo "$1 $p stopped"
}`;

/**
 * Run as root in Linux after each boot while ssh is on (config). The server is dropbear, not
 * OpenSSH: on the TV, OpenSSH 10 starts a new program for every connection that loads its 4.5 MB
 * libcrypto first, and the emulated CPU took tens of seconds per login before the banner. Installs
 * dropbear the first time (apk, from the internet; it stays on the data disk), keeps the ed25519
 * server key of an OpenSSH from before (0.5.0) if there is one, adds the allowed public keys
 * (UK_KEYS, one per line, from the environment: never part of the script) to user's
 * authorized_keys, stops OpenSSH's sshd and starts dropbear if it is not running. Last line: what
 * is running.
 */
export const SSH_SETUP = `set -e
${PIDS}
if [ ! -x /usr/sbin/dropbear ]; then
	echo "installing dropbear"
	apk add -q --no-progress dropbear dropbear-convert openssh-sftp-server
fi
hk=/etc/dropbear/dropbear_ed25519_host_key
if [ ! -s "$hk" ]; then
	mkdir -p /etc/dropbear
	[ ! -s /etc/ssh/ssh_host_ed25519_key ] || dropbearconvert openssh dropbear /etc/ssh/ssh_host_ed25519_key "$hk" >/dev/null 2>&1 || true
	[ -s "$hk" ] || dropbearkey -t ed25519 -f "$hk" >/dev/null 2>&1
fi
home=$(awk -F: '$1=="user"{print $6}' /etc/passwd)
n=0
if [ -n "$home" ]; then
	f="$home/.ssh/authorized_keys"
	if [ -n "$UK_KEYS" ]; then
		install -d -m 700 -o user -g user "$home/.ssh"
		touch "$f"
		printf '%s\\n' "$UK_KEYS" | while IFS= read -r k; do
			kb=$(printf '%s' "$k" | cut -d' ' -f1,2)
			[ -z "$kb" ] || grep -qF "$kb" "$f" || printf '%s\\n' "$k" >> "$f"
		done
		chown user:user "$f"
		chmod 600 "$f"
	fi
	[ -f "$f" ] && n=$(grep -c . "$f" || true)
fi
stop_named sshd /run/sshd.pid >/dev/null
pid_of dropbear /run/dropbear.pid >/dev/null || dropbear -w -r "$hk" -p 22 -P /run/dropbear.pid
echo "dropbear running (pid $(pid_of dropbear /run/dropbear.pid || echo ?)), $n key(s) for user"
`;

/** Stops the SSH server (SSH turned off in the settings). */
export const SSH_STOP = `${PIDS}
stop_named dropbear /run/dropbear.pid
stop_named sshd /run/sshd.pid
`;

/**
 * Writes the kernel's data disk template (kwsparse, maybe gzipped) into a new sparse file, like
 * the SDK's createImageFromKwsparse but without holding the thread: that one writes block by
 * block with writeSync, and the service's own server (same thread) stops answering meanwhile
 * (seconds on a PC, more on the TV, the first time). Runs of consecutive blocks go in one write.
 */
export async function createImage(file, template) {
	const img = await readKwsparse(template);
	const { indices, blockSize, data } = img;
	const tmp = `${file}.tmp-${process.pid}`;
	fs.rmSync(tmp, { force: true }); // left by a start that was cut off
	const fh = await fs.promises.open(tmp, "wx");
	try {
		await fh.truncate(img.size);
		for (let i = 0; i < indices.length; ) {
			let j = i + 1;
			while (j < indices.length && indices[j] === indices[j - 1] + 1 && j - i < 256) j++;
			await fh.write(data, i * blockSize, (j - i) * blockSize, indices[i] * blockSize);
			i = j;
		}
		await fh.sync();
	} catch (e) {
		await fh.close().catch(() => {});
		fs.rmSync(tmp, { force: true });
		throw e;
	}
	await fh.close();
	try {
		fs.linkSync(tmp, file); // fails rather than replace a disk that appeared meanwhile
	} finally {
		fs.rmSync(tmp, { force: true });
	}
	return { size: img.size, blocks: indices.length };
}

/**
 * opts: pkgDir (the package's files: unkernel.wasm, alpine.erofs), dataDir (writable), log(line),
 * version. Returns { attach(conn), status(), boot(), exec(script, opts), shutdown() }.
 */
export function createHost({ pkgDir, dataDir, log = () => {}, version = "" }) {
	const store = createConfigStore(dataDir, { log });
	const cfg = () => store.get();
	const diskPath = path.join(dataDir, "linux-disk.img");
	const S = { state: "stopped", vm: null, disk: null, net: null, memoryMiB: 0, bootMs: 0, startedAt: 0, lastExit: null, error: null, bootConfig: null, ssh: { state: "off", detail: null } };
	// Public keys built into the package (build-wgt --ssh-key): they may always log in.
	let pkgKeys = [];
	try {
		pkgKeys = cleanSshKeys(JSON.parse(fs.readFileSync(path.join(pkgDir, "settings.json"), "utf8")).service.sshKeys);
	} catch (e) {}
	let kernelModule = null;
	let distroBase = null;
	let plan = null; // what the running kernel's exit means: "restart", "stop" or "reset"
	let queued = null; // a plan asked for while Linux was still starting
	let crashes = 0;
	let retryTimer = null;
	let syncTimer = null;
	const clients = new Set();

	const term = new Terminal({ cols: cfg().console.cols, rows: cfg().console.rows, scrollback: SCROLLBACK, allowProposedApi: true });
	const serializer = new SerializeAddon();
	term.loadAddon(serializer);
	term.onData((d) => {
		if (S.state === "running") S.vm.write(d);
	});

	const forwards = createForwards({ vm: () => (S.state === "running" ? S.vm : null), log });
	forwards.configure(cfg().forwards);

	// ---- output and state ------------------------------------------------------------------

	function output(bytes) {
		term.write(bytes);
		const f = frame(BYTES, bytes);
		for (const c of clients) {
			if (c.pending) c.queue.push(f);
			else c.send(f);
		}
	}
	/** A line of the service's own in the terminal (yellow). */
	function say(text) {
		output(enc.encode(`\r\n\x1b[33m${text}\x1b[0m\r\n`));
	}

	function diskInfo() {
		try {
			const st = fs.statSync(diskPath);
			let free = null;
			try {
				const f = fs.statfsSync(dataDir);
				free = f.bavail * f.bsize;
			} catch (e) {}
			return { size: st.size, used: st.blocks * 512, free };
		} catch (e) {
			return null;
		}
	}

	function status() {
		const c = cfg();
		const restartNeeded = S.bootConfig && (S.state === "running" || S.state === "starting") ? NEEDS_RESTART.filter((k) => c[k] !== S.bootConfig[k]) : [];
		return {
			t: "state",
			version,
			state: S.state,
			error: S.error,
			lastExit: S.lastExit,
			memoryMiB: S.memoryMiB,
			bootMs: S.bootMs,
			uptimeMs: S.state === "running" ? Date.now() - S.startedAt : 0,
			config: c,
			forwards: forwards.state(c.forwards),
			disk: diskInfo(),
			net: S.net ? S.net.stats : null,
			ssh: S.ssh,
			restartNeeded,
			clients: clients.size,
		};
	}
	function broadcastState() {
		const f = jsonFrame(status());
		for (const c of clients) c.send(f);
	}

	// ---- the kernel ------------------------------------------------------------------------

	async function prepare() {
		if (!kernelModule) {
			const t0 = Date.now();
			kernelModule = await WebAssembly.compile(fs.readFileSync(path.join(pkgDir, "unkernel.wasm")));
			log(`[linux] kernel compiled in ${Date.now() - t0} ms`);
		}
		if (!distroBase) distroBase = new FileBase(path.join(pkgDir, "alpine.erofs"));
	}

	async function openDisk(sizeMiB) {
		if (!fs.existsSync(diskPath)) {
			const tpl = bundledBoot(kernelModule).datadisk;
			if (!tpl) throw new Error("el kernel no trae plantilla de disco");
			const t0 = Date.now();
			const made = await createImage(diskPath, tpl);
			log(`[disk] created ${diskPath} (${made.blocks} blocks written) in ${Date.now() - t0} ms`);
		}
		const want = sizeMiB * 1048576;
		if (fs.statSync(diskPath).size < want) {
			// Only grows: the guest grows its file system to fit.
			const fd = fs.openSync(diskPath, "r+");
			try {
				fs.ftruncateSync(fd, want);
			} finally {
				fs.closeSync(fd);
			}
			log(`[disk] grown to ${sizeMiB} MiB`);
		}
		return new FileDisk(diskPath);
	}

	function closeDisk() {
		const d = S.disk;
		S.disk = null;
		if (d) {
			try {
				d.close();
			} catch (e) {}
		}
	}

	async function boot() {
		if (S.state === "starting" || S.state === "running" || S.state === "stopping") return;
		clearTimeout(retryTimer);
		retryTimer = null;
		S.state = "starting";
		S.error = null;
		broadcastState();
		const c = cfg();
		const t0 = Date.now();
		try {
			await prepare();
			try {
				S.disk = await openDisk(c.diskMiB);
			} catch (e) {
				log(`[disk] ${e.stack || e.message}`);
				say(`Sin disco de datos (los cambios se pierden al apagar): ${e.message}`);
			}
			S.net = c.net ? guardedBackend(directBackend(), { allowLan: () => cfg().lan, log }) : null;
			S.bootConfig = { ...c };
			S.memoryMiB = 0;
			const vm = await createKernel({
				kernel: kernelModule,
				distro: new BaseDisk(distroBase),
				disks: S.disk ? [S.disk] : [],
				net: S.net || undefined,
				jit: c.jit,
				memoryMiB: c.memoryMiB,
				memoryFallbackMiB: CHOICES.memoryMiB.filter((m) => m < c.memoryMiB).reverse(),
				consoleSize: { cols: term.cols, rows: term.rows },
				log: (l) => log(`[sdk] ${l}`),
				onProgress: (p) => {
					if (p.stage === "memory" && p.mib) S.memoryMiB = p.mib;
				},
			});
			S.vm = vm;
			S.state = "running";
			S.startedAt = Date.now();
			S.bootMs = S.startedAt - t0;
			log(`[linux] running: ${S.memoryMiB} MiB, disk ${S.disk ? `${c.diskMiB} MiB` : "none"}, network ${S.net ? (c.lan ? "internet + home" : "internet") : "off"}, JIT ${c.jit ? "on" : "off"}, ${S.bootMs} ms`);
			vm.onOutput((b) => output(b.slice()));
			vm.exited.then(
				(res) => onExit(vm, res),
				(e) => onExit(vm, { kind: "fatal", code: -1, reason: String((e && e.message) || e) }),
			);
			syncTimer = setInterval(() => {
				if (S.vm === vm) vm.sync({ timeout: 10000 }).catch(() => {});
			}, SYNC_EVERY_MS);
			broadcastState();
			setupSsh(vm);
			if (queued) {
				const p = queued;
				queued = null;
				stopWith(p);
			}
		} catch (e) {
			S.state = "error";
			S.error = String((e && e.message) || e);
			S.vm = null;
			S.net = null;
			closeDisk();
			log(`[linux] boot failed: ${(e && e.stack) || e}`);
			say(`Linux no ha arrancado: ${S.error}`);
			broadcastState();
			queued = null;
			scheduleRetry();
		}
	}

	// ---- programs in Linux, started from here (the SDK's exec: no console involved) -------------

	/**
	 * script run by /bin/sh as user (root by default); resolves to { exitCode, signal, stdout, stderr }.
	 * connectMs: how long to wait for Linux's terminal server (kwtty), which comes up some time after
	 * the kernel: on a busy TV just switched on, more than the SDK's 30 s.
	 */
	function exec(script, { user = "root", timeoutMs = 120000, env, connectMs = 30000 } = {}) {
		if (S.state !== "running" || !S.vm) return Promise.reject(new Error(`Linux no está en marcha (${S.state})`));
		return S.vm.exec("/bin/sh", ["-c", String(script)], { user, env, timeout: Math.min(connectMs, timeoutMs), signal: AbortSignal.timeout(timeoutMs) });
	}

	// SSH set up and stopped one at a time: a stop still on its way must not kill the sshd that a
	// setup right after it found running.
	let sshChain = Promise.resolve();
	function sshTask(fn) {
		sshChain = sshChain.then(fn, fn).catch((e) => log(`[ssh] ${(e && e.stack) || e}`));
		return sshChain;
	}
	const setupSsh = (vm) => sshTask(() => (S.vm === vm ? (cfg().ssh ? doSetupSsh(vm) : stopSsh(vm)) : null));
	async function stopSsh(vm) {
		const r = await exec(SSH_STOP).catch((e) => ({ exitCode: null, stdout: "", stderr: String((e && e.message) || e) }));
		if (S.vm !== vm) return;
		const said = `${r.stdout}${r.stderr}`.trim();
		if (r.exitCode !== 0 || said) log(`[ssh] stop: exit ${r.exitCode}${said ? `: ${said.slice(0, 300)}` : ""}`);
		S.ssh = { state: "off", detail: null };
		broadcastState();
	}

	async function doSetupSsh(vm) {
		const keys = cleanSshKeys([...pkgKeys, ...cfg().sshKeys]);
		S.ssh = { state: "starting", detail: null };
		broadcastState();
		const t0 = Date.now();
		let res;
		// Right after a boot the terminal server may not be up yet: wait up to 3 minutes for it, and
		// try again (3 times) if it still is not there.
		for (let attempt = 1; ; attempt++) {
			try {
				res = await exec(SSH_SETUP, { timeoutMs: SSH_SETUP_MS, connectMs: 180000, env: { UK_KEYS: keys.join("\n") } });
			} catch (e) {
				res = { exitCode: null, stdout: "", stderr: String((e && e.message) || e) };
			}
			if (S.vm !== vm) return;
			if (res.exitCode !== null || !/no terminal server/.test(res.stderr) || attempt >= 3) break;
			log(`[ssh] Linux's terminal server is not up yet (attempt ${attempt}); trying again in 10 s`);
			await new Promise((r) => setTimeout(r, 10000));
			if (S.vm !== vm) return;
		}
		const lines = `${res.stdout}\n${res.stderr}`.split("\n").map((l) => l.trim()).filter(Boolean);
		if (res.exitCode === 0) {
			S.ssh = { state: "ready", detail: lines[lines.length - 1] || "sshd running" };
			log(`[ssh] ${S.ssh.detail} (${Date.now() - t0} ms)`);
		} else {
			S.ssh = { state: "error", detail: lines.slice(-3).join(" · ") || `exit ${res.exitCode}` };
			log(`[ssh] setup failed: ${lines.slice(-12).join(" | ")}`);
		}
		broadcastState();
	}

	function scheduleRetry() {
		crashes++;
		const s = Math.min(60, 5 * 2 ** Math.min(crashes - 1, 4));
		say(`Se vuelve a intentar en ${s} s (o pulsa OK).`);
		clearTimeout(retryTimer);
		retryTimer = setTimeout(() => {
			retryTimer = null;
			if (S.state === "error") boot();
		}, s * 1000);
	}

	function deleteDisk() {
		for (const f of [diskPath, `${diskPath}.kwsnap`]) {
			try {
				fs.rmSync(f, { force: true });
			} catch (e) {
				log(`[disk] could not delete ${f}: ${e.message}`);
			}
		}
		log("[disk] deleted");
	}

	async function onExit(vm, res) {
		if (S.vm !== vm) return;
		clearInterval(syncTimer);
		const uptime = Date.now() - S.startedAt;
		S.vm = null;
		S.net = null;
		S.ssh = { state: "off", detail: null };
		S.lastExit = { kind: res.kind, code: res.code, reason: res.reason, at: Date.now() };
		const p = plan;
		plan = null;
		log(`[linux] exited ${JSON.stringify(S.lastExit)}${p ? ` (${p})` : ""} after ${Math.round(uptime / 1000)} s`);
		try {
			await vm.settled();
		} catch (e) {}
		closeDisk();
		if (uptime > 300000) crashes = 0;
		if (p === "reset") deleteDisk();
		S.state = "stopped";
		if (p === "restart" || p === "reset") return boot();
		if (p === "stop") {
			say("Linux apagado. Pulsa OK para arrancarlo.");
			return broadcastState();
		}
		if (res.kind === "halt" && !res.code) {
			say("Linux se ha apagado. Pulsa OK para arrancarlo de nuevo.");
			return broadcastState();
		}
		if (res.kind === "halt") {
			// reboot from inside Linux
			say("Linux se reinicia…");
			return boot();
		}
		S.state = "error";
		S.error = res.reason || res.kind;
		say(`Linux se ha parado: ${S.error}`);
		broadcastState();
		scheduleRetry();
	}

	/** Stop the running kernel (after writing its disk cache) and then do p. */
	async function stopWith(p) {
		if (S.state === "starting") {
			queued = p;
			return;
		}
		if (S.state === "stopping") return;
		if (S.state !== "running") {
			clearTimeout(retryTimer);
			retryTimer = null;
			if (p === "reset") deleteDisk();
			if (p === "restart" || p === "reset") {
				S.state = "stopped";
				boot();
			}
			return;
		}
		const vm = S.vm;
		plan = p;
		S.state = "stopping";
		broadcastState();
		say(p === "stop" ? "Apagando Linux…" : p === "reset" ? "Borrando el disco y reiniciando Linux…" : "Reiniciando Linux…");
		await vm.sync({ timeout: 5000 }).catch(() => false);
		vm.stop({ code: 0, reason: p });
	}

	// ---- the app's connections -------------------------------------------------------------

	function resize(cols, rows) {
		if (!(Number.isInteger(cols) && Number.isInteger(rows) && cols >= 20 && cols <= 500 && rows >= 5 && rows <= 200)) return;
		if (cols === term.cols && rows === term.rows) return;
		term.resize(cols, rows);
		if (S.vm) S.vm.resize(cols, rows);
		store.update({ console: { cols, rows } });
	}

	function onJson(c, m) {
		switch (m && m.t) {
			case "hello":
				resize(m.cols, m.rows);
				// Everything written before this point is in the snapshot; what comes after waits in
				// c.queue until the snapshot has gone.
				term.write("", () => {
					c.send(frame(SCREEN, serializer.serialize({ scrollback: SCROLLBACK })));
					for (const f of c.queue) c.send(f);
					c.queue = [];
					c.pending = false;
				});
				c.send(jsonFrame(status()));
				break;
			case "resize":
				resize(m.cols, m.rows);
				break;
			case "config": {
				const changed = store.update(m.config || {});
				if (changed.includes("forwards")) forwards.configure(cfg().forwards);
				if (changed.length) log(`[config] changed: ${changed.join(", ")}`);
				// On, off or new keys while Linux runs (setupSsh stops sshd when ssh is off).
				if ((changed.includes("ssh") || changed.includes("sshKeys")) && S.state === "running") setupSsh(S.vm);
				broadcastState();
				break;
			}
			case "start":
				if (S.state === "stopped" || S.state === "error") boot();
				break;
			case "stop":
				stopWith("stop");
				break;
			case "restart":
				stopWith("restart");
				break;
			case "resetDisk":
				stopWith("reset");
				break;
			case "state":
				c.send(jsonFrame(status()));
				break;
			case "log":
				if (typeof m.line === "string") log(`[app] ${m.line.slice(0, 2000)}`);
				break;
		}
	}

	/**
	 * A new terminal connection. conn: { send(u8), close(), backlog() }. Returns its handlers:
	 * { message(u8), close() }.
	 */
	function attach(conn) {
		if (clients.size >= MAX_CLIENTS) {
			conn.close();
			return { message() {}, close() {} };
		}
		const c = {
			pending: true,
			queue: [],
			send(f) {
				if (conn.backlog() > MAX_BACKLOG) {
					log("[term] a client fell too far behind; dropped");
					conn.close();
					return;
				}
				conn.send(f);
			},
		};
		clients.add(c);
		return {
			message(u8) {
				const m = parseFrame(u8);
				if (m.type === BYTES) {
					if (S.state === "running") S.vm.write(m.bytes);
					else if ((S.state === "stopped" || S.state === "error") && m.bytes.includes(13)) boot();
				} else if (m.type === JSON_MSG) onJson(c, m.json);
			},
			close() {
				clients.delete(c);
			},
		};
	}

	if (cfg().autostart) boot();

	return {
		attach,
		status,
		boot,
		exec,
		/** The service is going away: write Linux's disk cache out. */
		async shutdown() {
			if (S.state === "running") await S.vm.sync({ timeout: 3000 }).catch(() => {});
		},
		close() {
			forwards.close();
			if (S.vm) S.vm.stop({ code: 0, reason: "service closed" });
		},
	};
}
