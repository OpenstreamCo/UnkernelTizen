// SPDX-License-Identifier: MIT
/**
 * The Unkernel background service (built into service/main.js; config.xml's <tizen:service>,
 * started when the TV boots and again if it stops). Keeps Linux running whether the app is open
 * or not: the app is only a terminal that connects to it.
 *
 * Small on purpose: on Tizen 6.5 and later every web service of every app runs inside one shared
 * wrt-service process, so the heavy part (service/linux.js) goes to a worker thread, restarted
 * here if it ends. Logs: service.log in the data folder (read it over SSH, or GET /status).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = typeof __dirname === "string" ? __dirname : path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(here, "..");
const LOG_MAX = 1 << 20;

/** The first folder the service can write: the package's private data folder on the TV. */
function pickDataDir() {
	const pkgId = path.basename(path.resolve(pkgDir, "..", "..")); // /opt/usr/apps/<pkg>/res/wgt
	const candidates = [
		process.env.UNKERNEL_DATA_DIR,
		`/opt/usr/home/owner/apps_rw/${pkgId}/data/unkernel`,
		path.join(os.homedir() || "/opt/usr/home/owner", "apps_rw", pkgId, "data", "unkernel"),
		"/opt/usr/home/owner/share/unkernel",
		path.join(os.tmpdir(), "unkernel"),
	].filter(Boolean);
	for (const dir of candidates) {
		try {
			fs.mkdirSync(dir, { recursive: true });
			const probe = path.join(dir, ".write-test");
			fs.writeFileSync(probe, "ok");
			fs.rmSync(probe, { force: true });
			return dir;
		} catch (e) {}
	}
	throw new Error(`no writable data folder (tried ${candidates.join(", ")})`);
}

let dataDir = null;
let logFile = null;
function log(line) {
	const text = `${new Date().toISOString()} ${line}\n`;
	try {
		console.log(`[unkernel] ${line}`);
	} catch (e) {}
	if (!logFile) return;
	try {
		if (fs.statSync(logFile).size > LOG_MAX) fs.renameSync(logFile, `${logFile}.1`);
	} catch (e) {}
	try {
		fs.appendFileSync(logFile, text);
	} catch (e) {}
}

function version() {
	try {
		const m = /<widget[^>]*\sversion="([^"]+)"/.exec(fs.readFileSync(path.join(pkgDir, "config.xml"), "utf8"));
		return m ? m[1] : "";
	} catch (e) {
		return "";
	}
}

let worker = null;
let inline = null;
let started = false;
let stopping = false;
let restarts = 0;
let lastStart = 0;

function startWorker() {
	let Worker;
	try {
		Worker = require("node:worker_threads").Worker;
	} catch (e) {
		Worker = null;
	}
	const data = { unkernel: true, pkgDir, dataDir, version: version() };
	if (Worker) {
		try {
			lastStart = Date.now();
			worker = new Worker(path.join(here, "linux.js"), { workerData: data });
		} catch (e) {
			log(`[service] no worker thread (${e.message}); Linux runs on the service's own thread`);
			worker = null;
		}
	}
	if (!worker) {
		inline = require("./linux.js").run({ ...data, log });
		return;
	}
	worker.on("message", (m) => {
		if (m && m.t === "log") log(m.line);
		else if (m && m.t === "fatal") log(`[service] Linux thread could not start: ${m.message}`);
	});
	worker.on("error", (e) => log(`[service] Linux thread error: ${(e && e.stack) || e}`));
	worker.on("exit", (code) => {
		log(`[service] Linux thread ended (code ${code})`);
		worker = null;
		if (stopping) return;
		if (Date.now() - lastStart > 600000) restarts = 0;
		const ms = Math.min(60000, 2000 * 2 ** restarts++);
		setTimeout(() => {
			if (!stopping && !worker) startWorker();
		}, ms);
	});
}

function start() {
	if (started) {
		// Started again after onExit in the same process: Linux kept running; restart the thread
		// only if it is gone.
		stopping = false;
		if (!worker && !inline && dataDir) startWorker();
		return;
	}
	started = true;
	try {
		dataDir = pickDataDir();
		logFile = path.join(dataDir, "service.log");
		log(`[service] Unkernel ${version()} starting; package ${pkgDir}; data ${dataDir}`);
		startWorker();
	} catch (e) {
		log(`[service] could not start: ${(e && e.stack) || e}`);
	}
}

/** Write Linux's disk cache out before the service goes (best effort: Tizen may not wait). */
function stop() {
	stopping = true;
	log("[service] stopping");
	if (worker) worker.postMessage({ t: "shutdown" });
	else if (inline) inline.shutdown().catch(() => {});
}

// wrt-service lifecycle. The work starts when the module loads (as Vetro's service does); these
// only make sure it has.
export function onStart() {
	start();
}
export function onRequest() {
	start();
}
export function onExit() {
	stop();
}
export function onStop() {
	stop();
}

start();
