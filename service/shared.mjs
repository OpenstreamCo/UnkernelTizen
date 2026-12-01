// SPDX-License-Identifier: MIT
// What the service and the app both need to know (no Node or browser APIs here).

export const SERVICE_ID = "UnkernlTV1.Service";
export const SERVICE_PORT = 8791;

export const SERVICE_DEFAULTS = {
	memoryMiB: 192,
	jit: true,
	net: true,
	lan: false, // reach the home network (private addresses) from Linux
	diskMiB: 4096,
	autostart: true, // boot Linux when the service starts
	ssh: true, // keep an SSH server running in Linux (installed the first time: needs internet)
	sshKeys: [], // public keys that may log in as "user", besides the package's (settings.json)
	forwards: [{ name: "ssh", tvPort: 2500, guestPort: 22, on: true }], // { name, tvPort, guestPort, on }
	console: { cols: 120, rows: 34 },
};

const SSH_KEY = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]+={0,3}( [^\r\n]{0,200})?$/;

/** An OpenSSH public key line, trimmed, or null if it is not one. */
export function cleanSshKey(k) {
	if (typeof k !== "string") return null;
	const t = k.trim();
	return t.length <= 4096 && SSH_KEY.test(t) ? t : null;
}

/** The keys of a list that are public keys, without repeats (at most 16). */
export function cleanSshKeys(list) {
	if (!Array.isArray(list)) return [];
	return [...new Set(list.map(cleanSshKey).filter(Boolean))].slice(0, 16);
}

export const SERVICE_CHOICES = {
	memoryMiB: [128, 192, 256, 384],
	diskMiB: [4096, 8192, 16384],
};

/** Settings that only take effect when Linux starts again. */
export const NEEDS_RESTART = ["memoryMiB", "jit", "net", "diskMiB"];

/** TV ports a forward may not take: Vetro (2222, 8001, 8002, 8098, 8099), its Shard (8790), this service. */
export const RESERVED_PORTS = [2222, 8001, 8002, 8098, 8099, 8790, SERVICE_PORT];

/** Why a forward is not acceptable, or null. others: the list it goes into. */
export function forwardProblem(f, others = []) {
	if (!f || typeof f !== "object") return "no es una redirección";
	if (!(Number.isInteger(f.tvPort) && f.tvPort >= 1024 && f.tvPort <= 65535)) return "el puerto de la tele va de 1024 a 65535";
	if (RESERVED_PORTS.includes(f.tvPort)) return `el puerto ${f.tvPort} de la tele lo usa Vetro o Unkernel`;
	if (!(Number.isInteger(f.guestPort) && f.guestPort >= 1 && f.guestPort <= 65535)) return "el puerto de Linux va de 1 a 65535";
	if (others.some((o) => o !== f && o.tvPort === f.tvPort)) return `el puerto ${f.tvPort} de la tele ya está en la lista`;
	return null;
}
