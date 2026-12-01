// SPDX-License-Identifier: MIT
/**
 * The service's settings: config.json in its data folder. The app edits them over the terminal
 * connection; the first start takes the port forwards from the Vetro Shard "Unkernel network" if
 * that Shard had any, so moving to the service keeps them.
 */
import fs from "node:fs";
import path from "node:path";
import { SERVICE_CHOICES, SERVICE_DEFAULTS, cleanSshKeys, forwardProblem } from "./shared.mjs";

export { SERVICE_PORT, RESERVED_PORTS, forwardProblem } from "./shared.mjs";
export const DEFAULTS = SERVICE_DEFAULTS;
export const CHOICES = SERVICE_CHOICES;

function cleanForwards(list) {
	if (!Array.isArray(list)) return [];
	const out = [];
	for (const f of list.slice(0, 32)) {
		const g = {
			name: typeof f?.name === "string" ? f.name.slice(0, 24) : "",
			tvPort: Number(f?.tvPort),
			guestPort: Number(f?.guestPort),
			on: f?.on !== false,
		};
		if (!forwardProblem(g, out.concat(g))) out.push(g);
	}
	return out;
}

/** Only known keys with acceptable values; anything else keeps the default. */
export function cleanConfig(c, base = DEFAULTS) {
	const out = { ...base, console: { ...base.console }, forwards: base.forwards.map((f) => ({ ...f })), sshKeys: [...(base.sshKeys || [])] };
	if (!c || typeof c !== "object") return out;
	for (const k of ["memoryMiB", "diskMiB"]) if (CHOICES[k].includes(c[k])) out[k] = c[k];
	for (const k of ["jit", "net", "lan", "autostart", "ssh"]) if (typeof c[k] === "boolean") out[k] = c[k];
	if (c.forwards !== undefined) out.forwards = cleanForwards(c.forwards);
	if (c.sshKeys !== undefined) out.sshKeys = cleanSshKeys(c.sshKeys);
	const s = c.console;
	if (s && Number.isInteger(s.cols) && Number.isInteger(s.rows) && s.cols >= 20 && s.cols <= 500 && s.rows >= 5 && s.rows <= 200) out.console = { cols: s.cols, rows: s.rows };
	return out;
}

export function createConfigStore(dir, { log = () => {}, shardConfig = "/opt/usr/home/owner/share/vetro-plugins/unkernel-net/config.json" } = {}) {
	const file = path.join(dir, "config.json");
	let config;
	try {
		config = cleanConfig(JSON.parse(fs.readFileSync(file, "utf8")));
	} catch (e) {
		config = cleanConfig({});
		try {
			const shard = JSON.parse(fs.readFileSync(shardConfig, "utf8"));
			const forwards = cleanForwards(shard.forwards);
			if (forwards.length) {
				config.forwards = forwards;
				log(`[config] took ${forwards.length} port forward(s) from the Vetro Shard`);
			}
			if (shard.allowLan === true) config.lan = true;
		} catch (e2) {}
		save();
	}
	function save() {
		const tmp = `${file}.tmp`;
		try {
			fs.writeFileSync(tmp, JSON.stringify(config, null, "\t") + "\n");
			fs.renameSync(tmp, file);
			return true;
		} catch (e) {
			log(`[config] not saved: ${e.message}`);
			return false;
		}
	}
	return {
		get: () => config,
		/** Merges a change (validated) and saves; returns the keys that changed. */
		update(change) {
			const next = cleanConfig({ ...config, ...change });
			const changed = Object.keys(next).filter((k) => JSON.stringify(next[k]) !== JSON.stringify(config[k]));
			config = next;
			if (changed.length) save();
			return changed;
		},
	};
}
