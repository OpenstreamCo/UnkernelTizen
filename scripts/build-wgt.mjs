// SPDX-License-Identifier: MIT
// build/Unkernel.wgt: the TV app (tv/), bundled for Chromium 94, and the background service that
// runs Linux (service/, for the TV's Node 18), with the transformed kernel and Alpine inside.
// Unsigned: sign it with your Samsung certificate, or let your installer do it.
//
//   node scripts/build-wgt.mjs        (run npm run transform first)
//
// Options: --ssh-key=file.pub[,...] (may log in to Linux's sshd as "user"; the service keeps sshd
// running, TV port 2500 -> 22 by default), --no-service (Linux only inside the app, as before 0.4),
// --no-net (no network), --wisp=url[,url] (the in-app mode's Wisp proxy; default: the Vetro Shard
// "Unkernel network" on the TV itself, ws://127.0.0.1:8790/; --wisp=pc: scripts/wisp-server.mjs on
// this PC, every local address, for development), --disk-mib=n (data disk size, default 4096),
// --memory=n (MiB, default 256), --no-jit (interpret user code only). All of these are defaults:
// the app's own settings (Yellow → Unkernel settings…) override them on the TV.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import * as esbuild from "esbuild";
import { makeIcon } from "./make-icon.mjs";
import { zip } from "./zip.mjs";
import { DEFAULT_PORT, lanAddresses, wispToken } from "./wisp-server.mjs";
import { buildService } from "./build-service.mjs";
import { SERVICE_ID, SERVICE_PORT, cleanSshKey } from "../service/shared.mjs";
import { homedir } from "node:os";

const args = Object.fromEntries(process.argv.slice(2).map((a) => {
	const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
	return m ? [m[1], m[2] ?? true] : [a, true];
}));

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const out = resolve(root, "build/wgt");
const kernel = resolve(root, "build/unkernel-asyncify.wasm");
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const version = pkg.version === "0.0.0" ? "0.1.0" : pkg.version;

if (!existsSync(kernel)) {
	console.error("missing build/unkernel-asyncify.wasm: run npm run transform first");
	process.exit(1);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "fonts"), { recursive: true });

// One classic script for Chromium 94. import.meta.url (the SDK builds URLs from it when it loads)
// becomes the document's address.
const result = await esbuild.build({
	entryPoints: [resolve(root, "tv/app.mjs")],
	outfile: join(out, "app.js"),
	bundle: true,
	format: "iife",
	platform: "browser",
	target: "chrome94",
	minify: true,
	legalComments: "eof",
	define: { "import.meta.url": "__unkernelBaseUrl" },
	banner: { js: "var __unkernelBaseUrl = document.baseURI;" },
	external: ["node:*"],
	logLevel: "warning",
	metafile: true,
});
const inputs = Object.keys(result.metafile.inputs).length;

const TV_SHARD_URL = `ws://127.0.0.1:${DEFAULT_PORT}/`;
const wisp = args["no-net"]
	? null
	: args.wisp === "pc"
		? lanAddresses().map((a) => `ws://${a.address}:${DEFAULT_PORT}/${wispToken()}/`)
		: typeof args.wisp === "string"
			? args.wisp.split(",").filter(Boolean)
			: [TV_SHARD_URL];
// Defaults only: the viewer changes them in the app's settings (tv/settings.mjs, ITEMS lists the
// values it accepts; the data disk template is 4 GiB already, and a disk never shrinks).
const withService = !args["no-service"];
let serviceModules = 0;
if (withService) serviceModules = (await buildService(join(out, "service"))).modules;
// --ssh-key=file.pub[,file.pub]: public keys that may log in to Linux over SSH as "user" (the
// service sets up sshd by itself; without a key, set a password with passwd in Linux).
const sshKeys = typeof args["ssh-key"] === "string"
	? args["ssh-key"].split(",").filter(Boolean).flatMap((f) => readFileSync(f.replace(/^~/, homedir()), "utf8").split(/\r?\n/)).map(cleanSshKey).filter(Boolean)
	: [];
if (args["ssh-key"] && !sshKeys.length) {
	console.error(`--ssh-key: no public key in ${args["ssh-key"]}`);
	process.exit(1);
}
const settings = { service: withService ? { id: SERVICE_ID, port: SERVICE_PORT, sshKeys } : null, wisp, net: !!wisp, diskMiB: Number(args["disk-mib"] ?? 4096), jit: !args["no-jit"], memoryMiB: Number(args.memory ?? 256), fontSize: 26 };
writeFileSync(join(out, "settings.json"), JSON.stringify(settings, null, "\t") + "\n");

let configXml = readFileSync(resolve(root, "tv/config.xml"), "utf8").replace("@VERSION@", version);
if (!withService) {
	configXml = configXml
		.replace(/\s*<!-- Linux runs here[^]*?<\/tizen:service>/, "")
		.replace(/\s*<feature name="http:\/\/tizen.org\/feature\/web.service"\/>/, "");
}
writeFileSync(join(out, "config.xml"), configXml);
copyFileSync(resolve(root, "tv/index.html"), join(out, "index.html"));
copyFileSync(require.resolve("@xterm/xterm/css/xterm.css"), join(out, "xterm.css"));
const fonts = dirname(require.resolve("@fontsource/jetbrains-mono/package.json"));
for (const w of [400, 700]) copyFileSync(join(fonts, `files/jetbrains-mono-latin-${w}-normal.woff2`), join(out, `fonts/jetbrains-mono-${w}.woff2`));
writeFileSync(join(out, "icon.png"), makeIcon());
copyFileSync(kernel, join(out, "unkernel.wasm"));
const { fetchDistro } = await import("unkernel");
copyFileSync(await fetchDistro("alpine"), join(out, "alpine.erofs"));

function files(dir) {
	return readdirSync(dir).flatMap((n) => {
		const p = join(dir, n);
		return statSync(p).isDirectory() ? files(p) : [p];
	});
}
const entries = files(out)
	.map((p) => ({ name: relative(out, p).split("\\").join("/"), data: readFileSync(p) }))
	.sort((a, b) => (a.name === "config.xml" ? -1 : b.name === "config.xml" ? 1 : a.name.localeCompare(b.name)));
const wgt = resolve(root, "build/Unkernel.wgt");
writeFileSync(wgt, zip(entries));

for (const e of entries) console.log(`  ${e.name.padEnd(34)} ${(e.data.length / 1024).toFixed(0).padStart(7)} KiB`);
console.log(`app.js: ${inputs} modules bundled${withService ? `; service: ${serviceModules} modules (Node 18)` : "; no service"}`);
const netNote = !wisp ? "none" : wisp.length === 1 && wisp[0] === TV_SHARD_URL ? `the TV's own proxy, ${TV_SHARD_URL} (Vetro Shard unkernel-net)` : `${wisp.join(", ")}`;
console.log(`network: ${netNote}; disk ${settings.diskMiB} MiB; JIT ${settings.jit ? "on" : "off"}`);
if (withService) console.log(`SSH into Linux: ${sshKeys.length ? `${sshKeys.length} public key(s) built in` : "no key built in (passwd in Linux, or --ssh-key)"}`);
console.log(`${wgt}: ${(statSync(wgt).size / 1048576).toFixed(1)} MiB, version ${version}`);
