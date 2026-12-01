// SPDX-License-Identifier: MIT
// Boot Alpine in an old Chromium (headless) with the polyfill: serves the project, opens
// test/web/index.html and follows the page's console through Chromium's stderr log.
//
//   node test/boot-chromium.mjs --chrome=path\to\chrome.exe [--query="memory=256"] [--isolate]
//   [--timeout=s] [--port=n] [--path=build/wgt/index.html?autotest] [--file] [--wisp]
//   [--profile=dir] [--service]
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startServer } from "./serve.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const args = Object.fromEntries(process.argv.slice(2).map((a) => {
	const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
	return m ? [m[1], m[2] ?? true] : [a, true];
}));
// --chrome, or the CHROME94 environment variable (npm run chrome:service uses that).
if (!args.chrome && process.env.CHROME94) args.chrome = process.env.CHROME94;
if (!args.chrome) {
	console.error("usage: node test/boot-chromium.mjs --chrome=path\\to\\chrome.exe (or set CHROME94)");
	process.exit(2);
}
const port = Number(args.port ?? 8787);
const timeoutS = Number(args.timeout ?? 300);
const server = await startServer(port, { isolate: !!args.isolate });

// --wisp: a Wisp proxy on 127.0.0.1 for this run, passed to the page as ?wisp=.
// --wisp=shard: the Vetro Shard's server on 127.0.0.1:8790, where the built app looks on the TV
// (no ?wisp=, so the app's own settings.json is what is tested).
let wispServer = null;
if (args.wisp === "shard") {
	const { createRequire } = await import("node:module");
	const req = createRequire(import.meta.url);
	const wisp = req("../vetro-shard/unkernel-net/wisp.js");
	const hub = req("../vetro-shard/unkernel-net/forward.js").createHub({ bind: "127.0.0.1", log: (l) => console.log(`[shard] ${l}`) });
	const s = wisp.createServer({ log: (l) => console.log(`[shard] ${l}`), forward: hub });
	await new Promise((ok, fail) => s.listen(8790, "127.0.0.1", (e) => (e ? fail(e) : ok())));
	// One forward, as a user would add on the Shard's page: TV 2223 -> Linux 22.
	hub.configure([{ name: "ssh", tvPort: 2223, guestPort: 22, on: true }]);
	wispServer = { close: () => { hub.close(); s.close(); } };
} else if (args.wisp) {
	const { startWispServer } = await import("../scripts/wisp-server.mjs");
	const token = "test" + Math.random().toString(16).slice(2);
	wispServer = await startWispServer({ port: 0, host: "127.0.0.1", token, quiet: true });
	const w = `ws://127.0.0.1:${wispServer.http.address().port}/${token}/`;
	args.query = (args.query ? args.query + "&" : "") + "wisp=" + encodeURIComponent(w);
}
// --service: the built background service (build/wgt/service/linux.js, Linux in this process,
// fresh data folder) on 127.0.0.1:8791, where the built app connects as on the TV.
let service = null;
if (args.service) {
	const { createRequire } = await import("node:module");
	const req = createRequire(import.meta.url);
	const dataDir = mkdtempSync(join(tmpdir(), "unkernel-svc-"));
	const { run } = req(resolve(root, "build/wgt/service/linux.js"));
	const s = run({ pkgDir: resolve(root, "build/wgt"), dataDir, version: "test", log: (l) => console.log(`[service] ${l}`) });
	service = {
		// The app must hold exactly one connection (two showed Linux's output twice).
		clients: () => s.host.status().clients,
		close: () => {
			s.host.close();
			s.server.close();
			setTimeout(() => rmSync(dataDir, { recursive: true, force: true }), 1000);
		},
	};
}
// --path: another page of the project, e.g. --path="build/wgt/index.html?autotest" (the TV app).
// --file: open it from file://, as a Tizen web app is (the server still runs, unused).
const base = args.path ?? "";
const page = base + (args.query ? (base.includes("?") ? "&" : "?") + args.query : "");
const q = page.indexOf("?");
const url = args.file
	? pathToFileURL(resolve(root, q < 0 ? page : page.slice(0, q))).href + (q < 0 ? "" : page.slice(q))
	: `http://127.0.0.1:${port}/${page}`;
// --profile=dir keeps the browser profile (and so IndexedDB, the data disk) between runs.
const profile = typeof args.profile === "string" ? resolve(args.profile) : mkdtempSync(join(tmpdir(), "unkernel-chromium-"));

const chrome = spawn(args.chrome, [
	"--headless",
	// Without it, old headless Chromium quits when the page has loaded, before the async boot.
	"--remote-debugging-port=0",
	"--disable-gpu",
	"--no-first-run",
	"--no-default-browser-check",
	"--disable-extensions",
	`--user-data-dir=${profile}`,
	"--enable-logging=stderr",
	"--v=0",
	...(args.file ? ["--allow-file-access-from-files"] : []),
	url,
], { stdio: ["ignore", "ignore", "pipe"] });

let result = null;
let buf = "";
let pending = null; // a console message that spans several lines
const t0 = Date.now();
chrome.stderr.setEncoding("utf8");
chrome.stderr.on("data", (chunk) => {
	buf += chunk.replace(/\r/g, "");
	let i;
	while ((i = buf.indexOf("\n")) >= 0) {
		let line = buf.slice(0, i);
		buf = buf.slice(i + 1);
		if (pending !== null) {
			pending += "\n" + line;
			if (!/", source: /.test(line)) continue;
			line = pending;
			pending = null;
		} else if (/CONSOLE\(\d+\)\] "/.test(line) && !/", source: /.test(line)) {
			pending = line;
			continue;
		}
		// [..:INFO:CONSOLE(12)] "[page] message", source: http://... (12)
		const m = /CONSOLE\(\d+\)\] "([\s\S]*)", source: /.exec(line);
		if (m) {
			const msg = m[1].replace(/\\n/g, "\n").replace(/\\"/g, '"');
			console.log(msg);
			if (/^\[page\] RESULT (OK|FAIL)/.test(msg)) result = msg.endsWith("OK") ? 0 : 1;
		} else if (/:(ERROR|FATAL):/.test(line) && !/(gpu|GPU|dxva|DXVA|angle|ANGLE|gcm|USB|bluetooth|fallback_task)/.test(line)) {
			console.log(`[chromium] ${line}`);
		}
		if (result !== null) finish(result);
	}
});
chrome.on("exit", (code) => finish(result ?? 4, `chromium exited with ${code}`));
const timer = setTimeout(() => finish(3, `timeout after ${timeoutS} s`), timeoutS * 1000);

let finished = false;
function finish(code, why) {
	if (finished) return;
	finished = true;
	clearTimeout(timer);
	if (service && code === 0) {
		const n = service.clients();
		if (n !== 1) {
			code = 5;
			why = `the app holds ${n} connections to the service (expected 1)`;
		}
	}
	if (why) console.log(`[boot-chromium] ${why}`);
	console.log(`[boot-chromium] ${((Date.now() - t0) / 1000).toFixed(1)} s, result ${code}`);
	chrome.kill();
	server.close();
	wispServer?.close();
	service?.close();
	setTimeout(() => {
		try {
			if (typeof args.profile !== "string") rmSync(profile, { recursive: true, force: true });
		} catch {}
		process.exit(code);
	}, 1500);
}
