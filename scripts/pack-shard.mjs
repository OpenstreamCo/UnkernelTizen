// SPDX-License-Identifier: MIT
// build/unkernel-net-<version>.vplugin: the Vetro Shard that gives the TV app its network, packed
// with Vetro's own tool (it runs the checks the TV runs first).
//
//   node scripts/pack-shard.mjs      (Vetro's checkout in ../vetro, or set VETRO_DIR)
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const vetro = resolve(process.env.VETRO_DIR ?? resolve(root, "../vetro"));
const tool = resolve(vetro, "app/scripts/vetro-plugin.cjs");
if (!existsSync(tool)) {
	console.error(`Vetro's plugin tool not found at ${tool}: set VETRO_DIR to Vetro's checkout`);
	process.exit(1);
}
const shard = resolve(root, "vetro-shard/unkernel-net");
const out = resolve(root, "build");
mkdirSync(out, { recursive: true });
execFileSync(process.execPath, [tool, "check", shard], { stdio: "inherit" });
execFileSync(process.execPath, [tool, "pack", shard], { stdio: "inherit", cwd: out });
