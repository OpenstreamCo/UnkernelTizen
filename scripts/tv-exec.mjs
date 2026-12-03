// SPDX-License-Identifier: MIT
// Runs a command in the TV's Linux from this PC, without touching its console: over Vetro's SSH
// (root on the TV), curl posts it to the Unkernel service's POST /exec on 127.0.0.1:8791, which
// runs it with the SDK's exec. Prints its output and exits with its exit code.
//
//   node scripts/tv-exec.mjs --tv=<TV address> [--key=~/.ssh/id_ed25519] [--user=root]
//        [--timeout=s] [--known-hosts=file] -- "uname -a; df -h /"
//
// --tv and --key can also come from UNKERNEL_TV and UNKERNEL_TV_KEY. The key is the one Vetro's
// SSH (port 2222) accepts.
//
// Vetro's SSH carries no stdin and no port forwarding, so the script travels in the command line
// (base64). Long jobs: keep them under a minute per call, or start them with nohup / & in Linux.
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
const opts = Object.fromEntries((sep < 0 ? argv.filter((a) => a.startsWith("--")) : argv.slice(0, sep)).map((a) => {
	const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
	return m ? [m[1], m[2] ?? true] : [a, true];
}));
const script = (sep < 0 ? argv.filter((a) => !a.startsWith("--")) : argv.slice(sep + 1)).join(" ");
if (!script) {
	console.error('usage: node scripts/tv-exec.mjs --tv=ip [--key=file] [--user=root] [--timeout=s] -- "command"');
	process.exit(2);
}
const tv = typeof opts.tv === "string" ? opts.tv : process.env.UNKERNEL_TV;
if (!tv) {
	console.error("tv-exec: say which TV with --tv=<address> (or UNKERNEL_TV)");
	process.exit(2);
}
const key = String(typeof opts.key === "string" ? opts.key : process.env.UNKERNEL_TV_KEY || join(homedir(), ".ssh", "id_ed25519")).replace(/^~/, homedir());
const user = /^[a-z_][a-z0-9_-]*$|^\d+$/.test(opts.user || "") ? opts.user : "root";
const timeout = Math.min(Math.max(Number(opts.timeout) || 50, 1), 1800);

const b64 = Buffer.from(script).toString("base64");
const remote = `echo ${b64} | base64 -d | curl -s -m ${timeout + 5} -H 'X-Unkernel: 1' --data-binary @- 'http://127.0.0.1:8791/exec?user=${user}&timeout=${timeout}'`;
// --known-hosts=file: the TV's host key for a new address (DHCP), checked as strictly as usual.
const kh = typeof opts["known-hosts"] === "string" ? ["-o", `UserKnownHostsFile=${opts["known-hosts"]}`, "-o", "StrictHostKeyChecking=yes"] : [];
const r = spawnSync("ssh", ["-i", key, "-p", "2222", ...kh, "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "LogLevel=ERROR", `root@${tv}`, remote], { encoding: "utf8", maxBuffer: 64 << 20 });
if (r.error) {
	console.error(`ssh: ${r.error.message}`);
	process.exit(2);
}
const text = (r.stdout || "").trim();
let res;
try {
	res = JSON.parse(text.slice(text.indexOf("{")));
} catch (e) {
	console.error(`no answer from the Unkernel service (ssh exit ${r.status}): ${(text || r.stderr || "").trim().slice(0, 500)}`);
	process.exit(2);
}
if (res.error) {
	console.error(`Unkernel: ${res.error}`);
	process.exit(2);
}
process.stdout.write(res.stdout || "");
process.stderr.write(res.stderr || "");
process.exit(res.exitCode ?? 128 + (res.signal || 0));
