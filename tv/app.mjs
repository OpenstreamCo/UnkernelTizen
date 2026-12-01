// SPDX-License-Identifier: MIT
// Unkernel for Samsung TVs: a terminal for Linux (unkernel) driven by a keyboard or the remote.
// Bundled into one classic script (app.js) by scripts/build-wgt.mjs: Tizen web apps load from
// file://, where ES modules and fetch() are unsafe.
//
// Linux runs in the package's background service (service/), so it keeps running when the app
// closes: the app connects to it and shows its console. If the service does not answer, the app
// can still boot Linux inside itself as before (Blue on the error screen, or ?local), with the
// network through the Vetro Shard.
//
// ?autotest runs a few commands, logs "[page] RESULT OK|FAIL" and powers Linux off (for
// test/boot-chromium.mjs). ?local: Linux inside the app.
import { installJspiPolyfill, stats as polyfillStats } from "../src/jspi-polyfill.mjs";
import { guardStats, installYieldGuard } from "../src/yield-guard.mjs";
import { asyncJitStats, installAsyncJit } from "../src/jit-async.mjs";
import { startPortForwarding } from "../src/port-forward.mjs";
import { createRemoteLog } from "../src/remote-log.mjs";
import { NEEDS_RESTART, SERVICE_ID, SERVICE_PORT } from "../service/shared.mjs";
import { ITEMS, SERVICE_ITEMS, createSettingsPanel, loadSettings, requestDiskReset, saveSettings, takeDiskReset } from "./settings.mjs";
import { createTerminalInput } from "./input.mjs";
import { connectService } from "./service-client.mjs";
import { BaseDisk, bundledBoot, createKernel, openDataDisk, resetDataDisk, wispBackend } from "unkernel";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";

const MEMORY_FALLBACK_MIB = [384, 256, 192, 160, 128, 96];
const AUTOTEST = /[?&]autotest\b/.test(location.search);
// ?cmd=... replaces the autotest commands (they must echo UNKERNEL-TIZEN-OK).
const AUTOTEST_CMD = new URLSearchParams(location.search).get("cmd");
const DEFAULT_TEST_CMD = "uname -a; head -2 /proc/meminfo; cat /etc/alpine-release; echo UNKERNEL-TIZEN-OK; poweroff";

const KEY = { ENTER: 13, UP: 38, DOWN: 40, BACK: 10009, RED: 403, GREEN: 404, YELLOW: 405, BLUE: 406 };
// [command, what it is, action]: an action opens something in the app instead of typing.
const COMMANDS = [
	["Ajustes de Unkernel…", "memoria, red, disco, puertos", "settings"],
	["uname -a", "kernel"],
	["cat /etc/os-release", "distribución"],
	["free -m", "memoria"],
	["df -h / /data", "discos"],
	["top", "procesos (Rojo sale)"],
	["ip -4 addr show eth0", "red"],
	["wget -qO- http://example.com | head -5", "prueba de red"],
	["doas apk update", "actualizar índice"],
	["doas apk add htop", "instalar htop"],
	["htop", "htop (Rojo sale)"],
	["dmesg | tail -25", "log del kernel"],
	["sync", "guardar el disco"],
	["poweroff", "apagar Linux"],
];

const $ = (id) => document.getElementById(id);
const t0 = performance.now();
const elapsed = () => performance.now() - t0;
const fmt = (ms) => (ms < 1000 ? `${ms.toFixed(0)} ms` : `${(ms / 1000).toFixed(1)} s`);
const gib = (bytes) => `${(bytes / 1073741824).toFixed(bytes < 10737418240 ? 1 : 0)} GiB`;

// Log lines go to the service (its service.log) once connected, or to the Vetro Shard (app.log)
// when Linux runs in the app. Lines before that wait in a short buffer.
const remoteLog = createRemoteLog();
let logSink = null;
const early = [];
function log(s) {
	console.log("[page] " + s);
	const line = `${(performance.now() / 1000).toFixed(2)} ${s}`;
	if (logSink) logSink(line);
	else {
		early.push(line);
		if (early.length > 200) early.shift();
		remoteLog.line(line);
	}
}
function setLogSink(sink) {
	logSink = sink;
	for (const l of early.splice(0)) sink(l);
}
window.addEventListener("error", (e) => log(`window error: ${e.message} @ ${e.filename}:${e.lineno}`));
window.addEventListener("unhandledrejection", (e) => log(`unhandled rejection: ${e.reason && (e.reason.stack || e.reason.message || e.reason)}`));

function toast(text, ms = 2000) {
	const el = $("toast");
	el.textContent = text;
	el.hidden = false;
	clearTimeout(toast.timer);
	toast.timer = setTimeout(() => (el.hidden = true), ms);
}

/** A boot step on the boot screen, with its duration. */
async function step(label, fn) {
	const li = document.createElement("li");
	li.className = "run";
	li.innerHTML = `<span></span><span class="t">…</span>`;
	li.firstChild.textContent = label;
	$("steps").appendChild(li);
	const start = performance.now();
	try {
		const r = await fn((detail) => (li.lastChild.textContent = detail));
		const ms = performance.now() - start;
		li.className = "done";
		li.lastChild.textContent = fmt(ms);
		log(`${label}: ${fmt(ms)}`);
		return r;
	} catch (e) {
		li.className = "fail";
		li.lastChild.textContent = "error";
		throw e;
	}
}

/** The TV's own IPv4 addresses (Tizen systeminfo), [] elsewhere. */
function tvAddresses(timeoutMs = 1500) {
	return new Promise((resolve) => {
		const out = new Set();
		let pending = 0;
		const finish = () => resolve([...out]);
		try {
			for (const prop of ["ETHERNET_NETWORK", "WIFI_NETWORK"]) {
				pending++;
				tizen.systeminfo.getPropertyValue(prop, (v) => {
					if (v && v.ipAddress && v.ipAddress !== "0.0.0.0") out.add(v.ipAddress);
					if (--pending === 0) finish();
				}, () => {
					if (--pending === 0) finish();
				});
			}
		} catch (e) {
			finish();
			return;
		}
		setTimeout(finish, timeoutMs);
	});
}

/**
 * Addresses to try for a server on the TV: 127.0.0.1 first (config.xml names it for Tizen's access
 * policy), then the TV's LAN addresses, which the wildcard covers; the server keeps only
 * connections from the TV itself.
 */
function localTargets(base, lan) {
	const out = [base];
	for (const ip of lan) out.push(base.replace("127.0.0.1", ip));
	return [...new Set(out)];
}

/** XHR, not fetch: it reads the app's own files on file:// (Tizen answers with status 0). */
function loadBytes(url, progress) {
	return new Promise((resolve, reject) => {
		const x = new XMLHttpRequest();
		x.open("GET", url);
		x.responseType = "arraybuffer";
		x.onprogress = (e) => progress && e.total && progress(`${Math.round((100 * e.loaded) / e.total)} %`);
		x.onload = () => {
			if ((x.status === 200 || x.status === 0) && x.response) resolve(new Uint8Array(x.response));
			else reject(new Error(`${url}: HTTP ${x.status}`));
		};
		x.onerror = () => reject(new Error(`${url}: no se pudo leer`));
		x.send();
	});
}

function showError(e, help = "Enter: volver a intentarlo · Amarillo: ajustes (p. ej. menos memoria) · Atrás ×2: salir") {
	const el = $("error");
	const lines = [`${e && e.name && e.name !== "Error" ? e.name + ": " : ""}${e && e.message ? e.message : e}`];
	if (e && e.stack && !state.canLocal) lines.push(...String(e.stack).split("\n").slice(1, 10).map((l) => "  " + l.trim()));
	if (e && e.cause) lines.push(`causa: ${e.cause.message || e.cause}`);
	lines.push("", help);
	el.textContent = lines.join("\n");
	el.hidden = false;
	$("boot").hidden = false;
	for (const line of lines) log("ERROR " + line);
	log("RESULT FAIL");
	state.failed = true;
}

// ---------------------------------------------------------------------------------------------
// Remote

const state = {
	mode: null, // "service" (Linux in the background service) or "local" (in this app)
	vm: null, term: null, fit: null, disk: null, menu: -1, backAt: 0, failed: false, halted: false, exiting: false, shell: false, queued: [],
	settings: null, panel: null, forwards: undefined, // local mode: undefined: no forwarding; null: no answer yet
	svc: null, svcState: null, link: false, canLocal: false,
};

/**
 * The terminal's hidden textarea must not keep the focus under a menu or the settings: on the TV,
 * OK on a focused text field opens the on-screen keyboard.
 */
function releaseTerminalFocus() {
	const a = state.term && state.term.textarea;
	if (a && document.activeElement === a) a.blur();
}
function restoreTerminalFocus() {
	if (state.term && !state.halted && state.menu < 0 && !(state.panel && state.panel.isOpen())) state.term.focus();
}

/** Local mode: save the settings, remember a disk reset, save the disk and start again. */
async function applyLocalSettings(draft) {
	saveSettings(draft);
	if (draft.resetDisk) requestDiskReset();
	toast("Guardando y reiniciando…", 10000);
	if (!draft.resetDisk) await saveDisk();
	location.reload();
}

/**
 * Keys to Linux. Local mode: input waits until the shell is up (console input that nothing reads
 * yet keeps the kernel's poll_oneoff from sleeping; yield-guard.mjs keeps that from deadlocking,
 * but it costs CPU). The service needs no such wait.
 */
function send(data) {
	if (state.mode === "service") {
		if (state.svc) state.svc.sendBytes(data);
		return;
	}
	if (!state.vm || state.halted) return;
	if (state.shell) state.vm.write(data);
	else state.queued.push(data);
}

function shellReady() {
	if (state.shell) return;
	state.shell = true;
	const q = state.queued.splice(0);
	if (q.length) setTimeout(() => q.forEach((d) => state.vm.write(d)), 150);
}

function registerKeys() {
	try {
		for (const k of ["ColorF0Red", "ColorF1Green", "ColorF2Yellow", "ColorF3Blue"]) tizen.tvinputdevice.registerKey(k);
	} catch (e) {
		// Not on a TV: the colour keys simply never arrive.
	}
	try {
		// The number keys type the ports of a new forward in the settings.
		for (let d = 0; d <= 9; d++) tizen.tvinputdevice.registerKey(String(d));
	} catch (e) {}
}

/** Local mode: write the guest's dirty pages and the disk's pending blocks to IndexedDB. */
async function saveDisk(timeout = 8000) {
	if (state.mode !== "local" || !state.vm || state.halted || !state.disk) return true;
	try {
		return await state.vm.sync({ timeout });
	} catch (e) {
		log(`sync failed: ${e && e.message}`);
		return false;
	}
}

async function exitApp() {
	if (state.exiting) return;
	state.exiting = true;
	if (state.mode === "local") toast("Guardando el disco…", 10000);
	else if (state.mode === "service") toast("Linux sigue en marcha en segundo plano", 3000);
	const saved = await saveDisk();
	if (!saved) toast("No se pudo guardar todo el disco", 3000);
	setTimeout(() => {
		try {
			tizen.application.getCurrentApplication().exit();
		} catch (e) {
			state.exiting = false;
			toast("Aquí no se puede salir (no es una tele)");
		}
	}, state.mode === "service" ? 800 : 0);
}

function renderMenu() {
	const ol = $("menu-list");
	ol.textContent = "";
	COMMANDS.forEach(([cmd, what], i) => {
		const li = document.createElement("li");
		if (i === state.menu) li.className = "sel";
		const a = document.createElement("span");
		a.textContent = cmd;
		const b = document.createElement("span");
		b.textContent = what;
		li.append(a, b);
		ol.appendChild(li);
	});
	$("menu").hidden = state.menu < 0;
}

function onKey(e) {
	const k = e.keyCode;
	if (state.panel && state.panel.onKey(e)) {
		e.preventDefault();
		e.stopImmediatePropagation();
		return;
	}
	if (state.menu >= 0) {
		if (k === KEY.UP) state.menu = (state.menu + COMMANDS.length - 1) % COMMANDS.length;
		else if (k === KEY.DOWN) state.menu = (state.menu + 1) % COMMANDS.length;
		else if (k === KEY.ENTER) {
			const [cmd, , action] = COMMANDS[state.menu];
			state.menu = -1;
			if (action === "settings" && state.panel) state.panel.open();
			else {
				send(cmd + "\r");
				restoreTerminalFocus();
			}
		} else if (k === KEY.YELLOW || k === KEY.BACK || e.key === "Escape") {
			state.menu = -1;
			restoreTerminalFocus();
		}
		renderMenu();
	} else if (state.canLocal && k === KEY.BLUE) {
		// The service did not answer: Linux inside the app instead.
		state.canLocal = false;
		state.failed = false;
		$("error").hidden = true;
		$("steps").textContent = "";
		runLocal().catch((err) => showError(err));
	} else if (k === KEY.YELLOW && (state.failed || state.halted) && state.panel) {
		state.panel.open();
	} else if (k === KEY.BACK) {
		if (performance.now() - state.backAt < 2000) exitApp();
		else {
			state.backAt = performance.now();
			toast("Pulsa Atrás otra vez para salir");
		}
	} else if ((state.failed || state.halted) && k === KEY.ENTER) {
		location.reload();
	} else if (k === KEY.RED) send("\x03");
	else if (k === KEY.GREEN) send("\t");
	else if (k === KEY.BLUE) send("\x0c");
	else if (k === KEY.YELLOW) {
		if (!state.vm && !state.svc) return;
		releaseTerminalFocus();
		state.menu = 0;
		renderMenu();
	} else return; // everything else goes to the terminal
	e.preventDefault();
	e.stopImmediatePropagation();
}

// ---------------------------------------------------------------------------------------------

async function openTerminal(fontSize) {
	try {
		await document.fonts.load(`${fontSize}px "JetBrains Mono"`);
		await document.fonts.load(`bold ${fontSize}px "JetBrains Mono"`);
	} catch (e) {
		// A missing font only changes how it looks.
	}
	const term = new Terminal({
		fontFamily: '"JetBrains Mono", monospace',
		fontSize,
		cursorBlink: true,
		scrollback: 3000,
		theme: { background: "#0b0f14", foreground: "#d6dde6", cursor: "#f5c542", selectionBackground: "#2b3a4d" },
	});
	const fit = new FitAddon();
	term.loadAddon(fit);
	term.open($("term"));
	fit.fit();
	state.fit = fit;
	return term;
}

function showTerminal(term) {
	$("boot").hidden = true;
	$("term").style.visibility = "visible";
	term.focus();
}

/** Our own keyboard layer (tv/input.mjs) in front of xterm.js, which only draws. */
function takeKeyboard(term) {
	term.attachCustomKeyEventHandler(() => false);
	createTerminalInput({
		term,
		send,
		isActive: () => state.menu < 0 && !(state.panel && state.panel.isOpen()),
		debug: (line) => {
			if (state.settings.debugKeys) log(`[keys] ${line}`);
		},
	});
}

function launchService(id) {
	try {
		tizen.application.launch(id, () => log(`[service] launched ${id}`), (e) => log(`[service] launch ${id}: ${e && e.message}`));
	} catch (e) {
		log(`[service] no tizen.application (${e && e.message})`);
	}
}

// ---------------------------------------------------------------------------------------------
// Linux in the background service

const STATE_LABEL = { starting: "Linux arrancando…", running: "Linux en marcha", stopping: "Linux parándose…", stopped: "Linux apagado (OK: arrancar)", error: "Linux parado" };

function showServiceStatus() {
	const s = state.svcState;
	if (!state.link) {
		$("status").textContent = "reconectando con el servicio…";
		return;
	}
	if (!s) return;
	const c = s.config || {};
	const on = (s.forwards || []).filter((f) => f.listening).length;
	$("status").textContent = [
		STATE_LABEL[s.state] || s.state,
		s.state === "running" && s.memoryMiB ? `${s.memoryMiB} MiB` : null,
		s.disk ? `disco ${gib(s.disk.size)}` : null,
		c.net ? (c.lan ? "red + casa" : "red") : "sin red",
		on ? `${on} puerto${on > 1 ? "s" : ""}` : null,
		c.jit ? "JIT" : null,
		"en segundo plano",
	].filter(Boolean).join(" · ");
}

function serviceNotes() {
	const s = state.svcState;
	if (!s) return [];
	const lines = [];
	const parts = [STATE_LABEL[s.state] || s.state];
	if (s.state === "running") parts.push(`${s.memoryMiB} MiB`, `arranque ${fmt(s.bootMs)}`);
	if (s.error) parts.push(s.error);
	lines.push(parts.join(" · "));
	if (s.disk) lines.push(`Disco: usa ${gib(s.disk.used)} de ${gib(s.disk.size)}${s.disk.free !== null ? ` · quedan ${gib(s.disk.free)} libres en la tele` : ""}`);
	const ssh = s.ssh;
	if (ssh && ssh.state !== "off") {
		const fwd = (s.forwards || []).find((f) => f.guestPort === 22 && f.on);
		const where = fwd && state.lan && state.lan.length ? ` · ssh -p ${fwd.tvPort} user@${state.lan[0]}` : "";
		lines.push(ssh.state === "ready" ? `SSH listo${where}` : ssh.state === "starting" ? "SSH: preparándolo (la primera vez instala dropbear)…" : `SSH: ${ssh.detail || "no ha arrancado"}`);
	}
	if (s.restartNeeded && s.restartNeeded.length) lines.push("Hay cambios que esperan a reiniciar Linux.");
	if (state.lan && state.lan.length && (s.forwards || []).length) lines.push(`IP de la tele: ${state.lan.join(", ")}`);
	if (s.version) lines.push(`Servicio ${s.version}`);
	return lines;
}

function applyFont(term, size) {
	if (term.options.fontSize === size) return;
	term.options.fontSize = size;
	try {
		state.fit.fit();
	} catch (e) {}
}

function applyServiceSettings(draft) {
	const s = state.svcState;
	if (!state.svc || !s) return;
	const change = { forwards: draft.forwards };
	for (const item of SERVICE_ITEMS) if (item.scope === "service") change[item.key] = draft[item.key];
	state.svc.json({ t: "config", config: change });
	state.settings.fontSize = draft.fontSize;
	state.settings.debugKeys = draft.debugKeys;
	saveSettings(state.settings);
	applyFont(state.term, draft.fontSize);
	const restart = NEEDS_RESTART.some((k) => draft[k] !== s.config[k]);
	const running = s.state === "running" || s.state === "starting";
	if (draft.resetDisk) {
		state.svc.json({ t: "resetDisk" });
		toast("Borrando el disco y reiniciando Linux…", 4000);
	} else if (restart && running) {
		state.svc.json({ t: "restart" });
		toast("Reiniciando Linux con los ajustes nuevos…", 4000);
	} else toast("Guardado");
	restoreTerminalFocus();
}

async function runService(service) {
	const settings = state.settings;
	const q = new URLSearchParams(location.search);
	const lan = await tvAddresses();
	state.lan = lan;
	if (lan.length) log(`TV addresses: ${lan.join(", ")}`);
	const port = service.port || SERVICE_PORT;
	const urls = q.get("service") ? [q.get("service")] : localTargets(`ws://127.0.0.1:${port}/term`, lan);
	const term = await openTerminal(settings.fontSize);
	state.term = term;

	let seen = "";
	const handlers = {
		urls,
		size: () => ({ cols: term.cols, rows: term.rows }),
		onBytes: (b) => {
			term.write(b);
			if (AUTOTEST) seen += new TextDecoder().decode(b);
		},
		onScreen: (text) => {
			term.reset();
			term.write(text);
		},
		onState: (s) => {
			const before = state.svcState;
			state.svcState = s;
			showServiceStatus();
			if (state.panel) state.panel.refresh();
			if (before && before.state !== s.state) log(`[service] Linux ${s.state}${s.error ? `: ${s.error}` : ""}`);
		},
		onLink: (up) => {
			state.link = up;
			showServiceStatus();
		},
		log,
	};
	// One client, which keeps trying: if the service does not answer in 3 s it may not be running
	// (a public certificate may not get the start at boot), so it is started and the same client
	// waits for it. A second client would show Linux's output twice once both got through.
	const svc = await step("Conectando con Linux", (detail) => connectService({
		...handlers,
		slowMs: 3000,
		onSlow: () => {
			detail("arrancando el servicio…");
			launchService(service.id || SERVICE_ID);
		},
		firstTimeoutMs: 28000,
	}));
	state.svc = svc;
	state.mode = "service";
	setLogSink((line) => svc.json({ t: "log", line }));
	log(`connected to the service at ${svc.url()}`);

	state.panel = createSettingsPanel({
		el: $("settings"),
		items: SERVICE_ITEMS,
		current: () => ({ ...(state.svcState ? state.svcState.config : {}), fontSize: settings.fontSize, debugKeys: settings.debugKeys }),
		onApply: applyServiceSettings,
		forwards: () => (state.svcState ? state.svcState.forwards : null),
		power: () => {
			const s = state.svcState;
			if (!s) return null;
			return { label: s.state === "running" || s.state === "starting" ? "Apagar Linux (sigue en el servicio, apagado)" : "Arrancar Linux" };
		},
		onPower: () => {
			const s = state.svcState;
			svc.json({ t: s && (s.state === "running" || s.state === "starting") ? "stop" : "start" });
			restoreTerminalFocus();
		},
		notes: serviceNotes,
		onOpen: releaseTerminalFocus,
		onClose: restoreTerminalFocus,
	});
	if (q.has("panel")) state.panel.open(); // screenshots

	window.addEventListener("resize", () => {
		try {
			state.fit.fit();
		} catch (e) {}
	});
	term.onResize(({ cols, rows }) => svc.json({ t: "resize", cols, rows }));
	showTerminal(term);
	$("exit-hint").textContent = "Atrás ×2: salir (Linux sigue)";
	takeKeyboard(term);
	// xterm.js's own answers to Linux's queries (term.onData) are not sent: the service's
	// terminal answers them, whether the app is connected or not.

	if (AUTOTEST) {
		const wait = (test, ms) => new Promise((ok, fail) => {
			const start = performance.now();
			const tick = () => (test() ? ok() : performance.now() - start > ms ? fail(new Error("autotest timeout")) : setTimeout(tick, 100));
			tick();
		});
		try {
			await wait(() => state.svcState && state.svcState.state === "running", 120000);
			await new Promise((r) => setTimeout(r, 1500));
			send((AUTOTEST_CMD ?? DEFAULT_TEST_CMD) + "\r");
			await wait(() => /UNKERNEL-TIZEN-OK\r?\n/.test(seen), 120000);
			for (const line of seen.split(/\r?\n/)) if (line.trim()) console.log("[out] " + line);
			log("RESULT OK");
		} catch (e) {
			log(`autotest: ${e.message}`);
			log("RESULT FAIL");
		}
	}
}

// ---------------------------------------------------------------------------------------------
// Linux inside the app (no service)

async function runLocal() {
	state.mode = "local";
	const settings = state.settings;
	const q = new URLSearchParams(location.search);
	const jspi = installJspiPolyfill();
	installYieldGuard();
	installAsyncJit({ log });
	log(`JSPI: ${jspi}`);
	state.panel = createSettingsPanel({
		el: $("settings"),
		items: ITEMS,
		current: settings,
		onApply: applyLocalSettings,
		forwards: () => state.forwards,
		onOpen: releaseTerminalFocus,
		onClose: restoreTerminalFocus,
	});
	if (q.has("panel")) state.panel.open(); // screenshots

	const wasm = await step("Leyendo el kernel", (p) => loadBytes("unkernel.wasm", p));
	const module = await step(`Compilando el kernel (${(wasm.length / 1048576).toFixed(1)} MiB)`, () => WebAssembly.compile(wasm));
	const erofs = await step("Leyendo Alpine Linux", (p) => loadBytes("alpine.erofs", p));

	if (takeDiskReset()) {
		await step("Borrando el disco de Linux", () => resetDataDisk({ log }));
	}

	// The data disk: the guest's changes, kept in IndexedDB between runs. Without it, they live
	// in memory until the guest powers off.
	const diskMiB = settings.diskMiB;
	const disk = await step("Abriendo el disco", async (detail) => {
		try {
			return await openDataDisk({
				template: bundledBoot(module).datadisk,
				size: diskMiB * 1048576,
				log,
				onError: (e) => {
					log(`disk error: ${e && e.message}`);
					toast(`Error del disco: ${e && e.message}`, 5000);
				},
			});
		} catch (e) {
			log(`no data disk: ${e && e.message}`);
			detail("sin disco");
			return null;
		}
	});
	state.disk = disk;

	const configured = settings.net && Array.isArray(settings.wisp) && settings.wisp.length ? settings.wisp : null;
	const wispOnTv = !!configured && configured.every((u) => /^wss?:\/\/127\.0\.0\.1[:/]/.test(u));
	// The TV's own Shard: 127.0.0.1, then the TV's LAN addresses (see localTargets).
	const shardUrl = Array.isArray(settings.wisp) && settings.wisp.find((u) => /^wss?:\/\/127\.0\.0\.1[:/]/.test(u));
	const lan = shardUrl ? await tvAddresses() : [];
	const shardBases = shardUrl ? localTargets(shardUrl.replace(/\/?$/, "/"), lan) : [];
	if (lan.length) log(`TV addresses: ${lan.join(", ")}`);
	// The log goes to the Shard whenever one is configured, even with the network off.
	if (shardBases.length) remoteLog.start(shardBases.map((b) => new URL("log", b).href));
	const wisp = configured ? (wispOnTv ? shardBases : configured) : null;
	// The SDK says when the proxy does not answer; on the TV that means the Shard is off.
	const netLog = (line) => {
		log(line);
		if (/unavailable; guest network offline/.test(line)) {
			toast(wispOnTv ? "Sin red: enciende el Shard «Unkernel network» en Vetro" : "Sin red: el proxy Wisp no responde", 8000);
		}
	};
	const term = state.term || (await openTerminal(settings.fontSize));
	state.term = term;

	let memoryMiB = 0;
	const vm = await step("Arrancando Linux", (detail) => createKernel({
		kernel: module,
		distro: new BaseDisk({ size: erofs.length, identity: "unkernel-tizen alpine", read: (off, len) => erofs.subarray(off, off + len) }),
		disks: disk ? [disk] : [],
		net: wisp ? wispBackend(wisp, { log: netLog }) : undefined,
		jit: !!settings.jit,
		memoryMiB: settings.memoryMiB,
		memoryFallbackMiB: MEMORY_FALLBACK_MIB.filter((m) => m < settings.memoryMiB),
		consoleSize: { cols: term.cols, rows: term.rows },
		log,
		onProgress: (p) => {
			if (p.stage === "memory" && p.mib) memoryMiB = p.mib;
			detail(p.stage);
		},
	}));
	state.vm = vm;
	const bootMs = elapsed();
	const showStatus = () => {
		const on = (state.forwards || []).filter((f) => f.listening).length;
		$("status").textContent = [
			`${memoryMiB} MiB`,
			disk ? `disco ${(diskMiB / 1024).toFixed(0)} GiB` : "sin disco",
			wisp ? (wispOnTv ? "red en la tele" : "red por el PC") : "sin red",
			on ? `${on} puerto${on > 1 ? "s" : ""} abierto${on > 1 ? "s" : ""}` : null,
			settings.jit ? "JIT" : "sin JIT",
			`arranque ${fmt(bootMs)}`,
			jspi === "native" ? "JSPI nativo" : "polyfill",
			"en la app",
		].filter(Boolean).join(" · ");
	};
	showStatus();

	// Port forwarding from the home network: the Shard announces connections on /fwd of the same
	// server as the proxy (only when the proxy is the TV's own).
	if (wisp && wispOnTv) {
		state.forwards = null;
		startPortForwarding({
			urls: shardBases.map((b) => new URL("fwd", b).href),
			vm,
			log,
			onInfo: (list) => {
				state.forwards = list;
				showStatus();
				state.panel.refresh();
			},
		});
	}
	document.addEventListener("visibilitychange", () => {
		if (document.hidden) saveDisk();
	});
	showTerminal(term);

	// Alpine greets before its first prompt; a distro that does not still gets input after 20 s.
	const greet = new TextDecoder();
	let seen = "";
	vm.onOutput((bytes) => {
		term.write(bytes);
		if (!state.shell) {
			seen = (seen + greet.decode(bytes, { stream: true })).slice(-200);
			if (/Welcome to /.test(seen)) shellReady();
		}
	});
	setTimeout(shellReady, 20000);
	// xterm.js answers the terminal's queries (cursor position reports) through onData.
	term.onData((d) => send(d));
	takeKeyboard(term);
	if (AUTOTEST) {
		const dec = new TextDecoder();
		let all = "";
		let pending = "";
		vm.onOutput((bytes) => {
			const s = dec.decode(bytes, { stream: true });
			all += s;
			pending += s;
			const lines = pending.split(/\r?\n/);
			pending = lines.pop();
			for (const line of lines) if (line.trim()) console.log("[out] " + line);
		});
		const finalCmd = (AUTOTEST_CMD ?? DEFAULT_TEST_CMD) + "\n";
		// ?type=text: type it as keydown events on xterm's textarea once the shell is up (the whole
		// keyboard path: tv/input.mjs in front of xterm.js), then the commands.
		const typed = q.get("type");
		if (typed !== null) {
			const wait = setInterval(() => {
				if (!state.shell) return;
				clearInterval(wait);
				setTimeout(() => {
					for (const ch of typed) {
						term.textarea.dispatchEvent(new KeyboardEvent("keydown", { key: ch === "\n" ? "Enter" : ch, bubbles: true, cancelable: true }));
					}
					setTimeout(() => send(finalCmd), 500);
				}, 400);
			}, 100);
		} else send(finalCmd);
		let jitStats = null;
		const statsTimer = setInterval(() => {
			try {
				jitStats = vm.stats().jit;
			} catch (e) {}
		}, 250);
		vm.exited.then(() => {
			clearInterval(statsTimer);
			if (jitStats) log(`jit enabled=${jitStats.enabled} compiled=${jitStats.compiled} failed=${jitStats.failed} bytes=${jitStats.bytes} compileMs=${Math.round(jitStats.compileMs)} async=${JSON.stringify(asyncJitStats)}`);
			log(`polyfill ${JSON.stringify(polyfillStats)}, guard ${JSON.stringify(guardStats)}`);
			log(/UNKERNEL-TIZEN-OK\r?\n/.test(all) ? "RESULT OK" : "RESULT FAIL");
		});
	}

	const exit = await vm.exited;
	state.halted = true;
	term.write(`\r\n\x1b[33mLinux se ha apagado (${exit.kind}, código ${exit.code}). Enter: arrancar de nuevo · Amarillo: ajustes · Atrás ×2: salir\x1b[0m\r\n`);
}

// ---------------------------------------------------------------------------------------------

async function main() {
	registerKeys();
	window.addEventListener("keydown", onKey, true);
	log(navigator.userAgent);

	// settings.json (made by build-wgt.mjs) gives the defaults; the viewer's choices win.
	let fileSettings = {};
	try {
		fileSettings = JSON.parse(new TextDecoder().decode(await loadBytes("settings.json")));
	} catch (e) {
		log(`no settings.json: ${e && e.message}`);
	}
	const settings = loadSettings(fileSettings);
	state.settings = settings;
	// Tests: ?wisp=url (another proxy), ?jit=0|1, ?local (Linux in the app), ?service=url.
	const q = new URLSearchParams(location.search);
	if (q.get("wisp")) settings.wisp = [q.get("wisp")];
	if (q.get("jit") !== null) settings.jit = q.get("jit") !== "0";

	if (settings.service && !q.has("local")) {
		try {
			await runService(settings.service);
			return;
		} catch (e) {
			state.canLocal = true;
			showError(e, "Enter: volver a intentarlo · Azul: arrancar Linux dentro de la app (se apaga al salir) · Atrás ×2: salir");
			return;
		}
	}
	await runLocal();
}

main().catch((e) => showError(e));
