// SPDX-License-Identifier: MIT
// The PC side of the TV's network: a Wisp proxy (wisp-js) that carries the guest's TCP and UDP.
//
//   node scripts/wisp-server.mjs [--port=8790] [--host=0.0.0.0] [--lan]
//
// Only WebSocket upgrades on /<token>/ are accepted: the token lives in .wisp-token (made on first
// run) and build-wgt.mjs puts the same URL into the app, so the proxy is not open to everyone on
// the network. Private and loopback addresses stay blocked unless --lan, so the guest reaches the
// internet but not the home network.
import { createServer } from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { logging, server as wisp } from "@mercuryworkshop/wisp-js/server";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_PORT = 8790;

/** The shared secret, made once. */
export function wispToken() {
	const file = resolve(root, ".wisp-token");
	if (!existsSync(file)) writeFileSync(file, randomBytes(16).toString("hex") + "\n");
	return readFileSync(file, "utf8").trim();
}

/** IPv4 addresses of this PC on the local network, most likely first. */
export function lanAddresses() {
	const out = [];
	for (const [name, addrs] of Object.entries(networkInterfaces())) {
		for (const a of addrs ?? []) {
			if (a.family !== "IPv4" || a.internal || a.address.startsWith("169.254.")) continue;
			const virtual = /vEthernet|VirtualBox|VMware|WSL|Hyper-V|Loopback|Tailscale|ZeroTier/i.test(name);
			const lan = /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address);
			out.push({ name, address: a.address, score: (lan ? 2 : 0) + (virtual ? 0 : 1) });
		}
	}
	return out.sort((a, b) => b.score - a.score);
}

export async function startWispServer({ port = DEFAULT_PORT, host = "0.0.0.0", token = wispToken(), lan = false, quiet = false } = {}) {
	logging.set_level(quiet ? logging.ERROR : logging.WARN);
	wisp.options.allow_private_ips = lan;
	wisp.options.allow_loopback_ips = false;
	const prefix = `/${token}/`;
	const http = createServer((req, res) => {
		res.writeHead(404).end();
	});
	http.on("upgrade", (req, socket, head) => {
		if (!req.url || !req.url.startsWith(prefix)) {
			socket.destroy();
			return;
		}
		wisp.routeRequest(req, socket, head);
	});
	await new Promise((ok, fail) => {
		http.once("error", fail);
		http.listen(port, host, ok);
	});
	return { http, prefix, close: () => new Promise((r) => http.close(r)) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const args = Object.fromEntries(process.argv.slice(2).map((a) => {
		const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
		return m ? [m[1], m[2] ?? true] : [a, true];
	}));
	const port = Number(args.port ?? DEFAULT_PORT);
	const { prefix } = await startWispServer({ port, host: args.host ?? "0.0.0.0", lan: !!args.lan });
	console.log(`Wisp proxy on port ${port}${args.lan ? " (home network allowed)" : ""}. The TV app connects to:`);
	for (const a of lanAddresses()) console.log(`  ws://${a.address}:${port}${prefix}   (${a.name})`);
	console.log("Ctrl+C stops it.");
}
