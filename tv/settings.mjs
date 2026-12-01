// SPDX-License-Identifier: MIT
// The TV app's settings and the panel that edits them with the remote.
//
// Two sets: with the background service (the usual case) Linux's settings and the port forwards
// live in the service (service/config.mjs) and the panel edits them there; letter size and the
// keyboard diagnostics stay in the app (localStorage). When Linux runs inside the app (no service),
// everything is local, as before: defaults from settings.json, the viewer's choices in localStorage.
import { SERVICE_CHOICES, forwardProblem } from "../service/shared.mjs";

const STORE = "unkernel.settings";
const RESET_FLAG = "unkernel.resetDisk";

export const DEFAULTS = { memoryMiB: 256, jit: true, net: true, fontSize: 26, diskMiB: 4096, debugKeys: false };

const onOff = (v) => (v ? "sí" : "no");
const FONT = { key: "fontSize", label: "Tamaño de letra", values: [20, 22, 24, 26, 28, 32], show: (v) => `${v} px` };
// Logs every key event (to the service's log, or the Shard's app.log), the characters too: for finding keyboard faults.
const DEBUG_KEYS = { key: "debugKeys", label: "Diagnóstico de teclado (registra lo que escribes)", values: [false, true], show: onOff };
const DISK = (values) => ({ key: "diskMiB", label: "Tamaño del disco (solo crece)", values, show: (v) => `${v / 1024} GiB` });

/** Linux inside the app (no service). */
export const ITEMS = [
	{ key: "memoryMiB", label: "Memoria de Linux", values: [128, 192, 256, 384, 512], show: (v) => `${v} MiB` },
	{ key: "jit", label: "JIT (código más rápido)", values: [true, false], show: onOff },
	{ key: "net", label: "Red", values: [true, false], show: onOff },
	FONT,
	DISK([4096, 8192, 16384]),
	DEBUG_KEYS,
	{ action: "resetDisk", label: "Borrar el disco de Linux" },
	{ action: "apply", label: "Guardar y reiniciar Linux" },
];

/** Linux in the background service. scope: where the value is kept. */
export const SERVICE_ITEMS = [
	{ key: "memoryMiB", label: "Memoria de Linux", values: SERVICE_CHOICES.memoryMiB, show: (v) => `${v} MiB`, scope: "service" },
	{ key: "jit", label: "JIT (código más rápido)", values: [true, false], show: onOff, scope: "service" },
	{ key: "net", label: "Internet desde Linux", values: [true, false], show: onOff, scope: "service" },
	{ key: "lan", label: "Red de casa desde Linux", values: [false, true], show: onOff, scope: "service" },
	{ key: "ssh", label: "Servidor SSH en Linux", values: [true, false], show: onOff, scope: "service" },
	{ ...DISK(SERVICE_CHOICES.diskMiB), scope: "service" },
	{ ...FONT, scope: "local" },
	{ ...DEBUG_KEYS, scope: "local" },
	{ forwards: true },
	{ action: "power" },
	{ action: "resetDisk", label: "Borrar el disco de Linux" },
	{ action: "apply", label: "Guardar" },
];

/** Ready-made forwards; "otro" asks for the two ports. */
export const FORWARD_PRESETS = [
	{ name: "ssh", tvPort: 2500, guestPort: 22 },
	{ name: "web", tvPort: 8080, guestPort: 80 },
];

const LOCAL_KEYS = ITEMS.filter((i) => i.key).map((i) => i.key);

function readLocal() {
	try {
		const v = JSON.parse(localStorage.getItem(STORE) || "{}");
		return v && typeof v === "object" ? v : {};
	} catch (e) {
		return {};
	}
}

/** Defaults, then settings.json, then the viewer's choices (only known keys and values). */
export function loadSettings(fromFile = {}) {
	const s = { ...DEFAULTS };
	for (const src of [fromFile, readLocal()]) {
		for (const item of ITEMS) {
			if (item.key && src[item.key] !== undefined && item.values.includes(src[item.key])) s[item.key] = src[item.key];
		}
	}
	s.wisp = fromFile.wisp;
	s.service = fromFile.service;
	return s;
}

export function saveSettings(s) {
	const out = { ...readLocal() };
	for (const k of LOCAL_KEYS) if (s[k] !== undefined) out[k] = s[k];
	try {
		localStorage.setItem(STORE, JSON.stringify(out));
		return true;
	} catch (e) {
		return false;
	}
}

/** The disk can only be forgotten while detached: ask for it now, do it at the next start (app mode). */
export function requestDiskReset() {
	try {
		localStorage.setItem(RESET_FLAG, "1");
	} catch (e) {}
}
export function takeDiskReset() {
	try {
		const v = localStorage.getItem(RESET_FLAG) === "1";
		localStorage.removeItem(RESET_FLAG);
		return v;
	} catch (e) {
		return false;
	}
}

const K = { ENTER: 13, LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, BACK: 10009, RED: 403, YELLOW: 405 };
const digitOf = (e) => (e.keyCode >= 48 && e.keyCode <= 57 ? e.keyCode - 48 : e.keyCode >= 96 && e.keyCode <= 105 ? e.keyCode - 96 : /^[0-9]$/.test(e.key || "") ? Number(e.key) : -1);
const fwdText = (f) => `tele :${f.tvPort} → Linux :${f.guestPort}${f.name ? ` (${f.name})` : ""}`;

/**
 * The panel. el: its container (with h3, #settings-list, #settings-fwd); items: ITEMS or
 * SERVICE_ITEMS; current(): the settings in use (with forwards in service mode); onApply(draft);
 * forwards(): the forwards' live state ({ tvPort, listening, error }...), [], null (no answer yet) or
 * undefined (no forwarding); power(): { label } of the power action or null; onPower();
 * notes(): extra lines under the list; onOpen() and onClose(): the app moves the keyboard focus
 * away from the terminal and back.
 */
export function createSettingsPanel({ el, items = ITEMS, current, onApply, forwards = () => undefined, power = () => null, onPower = () => {}, notes = () => [], onOpen = () => {}, onClose = () => {} }) {
	let open = false;
	let sel = 0;
	let draft = null;
	let armed = null; // a row waiting for its second press: "resetDisk" or "del:<index>"
	let edit = null; // the custom forward being typed: { tvPort, guestPort, field }
	let msg = "";
	const list = el.querySelector("#settings-list");
	const fwd = el.querySelector("#settings-fwd");
	const h3 = el.querySelector("h3");
	const cur = () => (typeof current === "function" ? current() : current);
	const editable = items.some((i) => i.forwards);

	/** The rows on screen: the items, with the forwards expanded. */
	function rows() {
		const out = [];
		for (const item of items) {
			if (!item.forwards) {
				if (item.action === "power" && !power()) continue;
				out.push({ item });
				continue;
			}
			draft.forwards.forEach((f, i) => out.push({ fwd: i }));
			for (const p of FORWARD_PRESETS) if (!draft.forwards.some((f) => f.tvPort === p.tvPort)) out.push({ preset: p });
			out.push({ custom: true });
		}
		return out;
	}

	function liveOf(f) {
		const live = forwards();
		return Array.isArray(live) ? live.find((x) => x.tvPort === f.tvPort) : null;
	}

	function render() {
		el.hidden = !open;
		if (!open) return;
		list.textContent = "";
		const rs = rows();
		if (sel >= rs.length) sel = rs.length - 1;
		const base = cur();
		rs.forEach((r, i) => {
			const li = document.createElement("li");
			if (i === sel) li.className = "sel";
			const a = document.createElement("span");
			const b = document.createElement("span");
			const here = i === sel;
			if (r.item && r.item.key) {
				const item = r.item;
				const changed = draft[item.key] !== base[item.key];
				a.textContent = item.label + (changed ? " •" : "");
				b.textContent = here ? `◀ ${item.show(draft[item.key])} ▶` : item.show(draft[item.key]);
			} else if (r.item && r.item.action === "resetDisk") {
				a.textContent = r.item.label + (draft.resetDisk ? " •" : "");
				b.textContent = draft.resetDisk ? (editable ? "se borrará al guardar" : "se borrará al reiniciar") : armed === "resetDisk" && here ? "Enter otra vez para confirmar" : "Enter";
				if (armed === "resetDisk" && here) li.classList.add("warn");
			} else if (r.item && r.item.action === "power") {
				a.textContent = power().label;
				b.textContent = "Enter";
			} else if (r.item) {
				a.textContent = r.item.label;
				b.textContent = "Enter";
			} else if (r.fwd !== undefined) {
				const f = draft.forwards[r.fwd];
				const live = liveOf(f);
				const st = !f.on ? "no" : live ? (live.listening ? "sí · escuchando" : live.error ? `sí · ${live.error}` : "sí · …") : "sí";
				a.textContent = `Puerto ${fwdText(f)}`;
				b.textContent = armed === `del:${r.fwd}` && here ? "Rojo otra vez para borrar" : here ? `◀ ${st} ▶` : st;
				if (armed === `del:${r.fwd}` && here) li.classList.add("warn");
			} else if (r.preset) {
				a.textContent = `Añadir puerto ${fwdText(r.preset)}`;
				b.textContent = "Enter";
			} else if (r.custom) {
				if (edit) {
					const show = (v, on) => (on ? `[${v || " "}]` : v || "?");
					a.textContent = `Nuevo: tele :${show(edit.tvPort, edit.field === 0)} → Linux :${show(edit.guestPort, edit.field === 1)}`;
					b.textContent = "números · ◀▶ · Enter";
				} else {
					a.textContent = "Añadir otro puerto…";
					b.textContent = "Enter";
				}
			}
			li.append(a, b);
			list.appendChild(li);
		});
		const lines = [];
		if (msg) lines.push(msg);
		if (editable) {
			if (h3) h3.textContent = "Notas";
			lines.push(...notes());
			if (draft.forwards.length) lines.push("Puertos: ◀▶ los enciende o apaga · Rojo dos veces los borra. Desde la red de casa se entra por la IP de la tele.");
		} else {
			if (h3) h3.textContent = "Puertos de la red de casa a Linux";
			const f = forwards();
			if (f === undefined) lines.push("Necesita la red de la tele (Red: sí y el Shard «Unkernel network» de Vetro).");
			else if (f === null) lines.push("El Shard «Unkernel network» no responde: enciéndelo en Vetro.");
			else if (!f.length) lines.push("Ninguno. Se añaden en Vetro → Vetro Shards → Unkernel network, desde el navegador.");
			else for (const x of f) lines.push(`${fwdText(x)} · ${!x.on ? "apagado" : x.listening ? "escuchando" : x.error || "…"}`);
		}
		fwd.textContent = lines.join("\n");
		if (h3) h3.hidden = !lines.length;
	}

	function change(item, dir) {
		const vals = item.values;
		const i = vals.indexOf(draft[item.key]);
		draft[item.key] = vals[(i + dir + vals.length) % vals.length];
	}

	function addForward(f) {
		const why = forwardProblem(f, draft.forwards.concat(f));
		if (why) {
			msg = `No se puede añadir: ${why}.`;
			return false;
		}
		draft.forwards.push({ name: f.name || "", tvPort: f.tvPort, guestPort: f.guestPort, on: true });
		msg = `Añadido ${fwdText(f)}. Se aplica al guardar.`;
		return true;
	}

	function close() {
		open = false;
		edit = null;
		render();
		onClose();
	}

	/** Keys while typing a custom forward. */
	function editKey(e) {
		const k = e.keyCode;
		const d = digitOf(e);
		const field = edit.field === 0 ? "tvPort" : "guestPort";
		if (d >= 0) {
			if (edit[field].length < 5) edit[field] += String(d);
		} else if (k === K.LEFT || k === K.RIGHT) edit.field = 1 - edit.field;
		else if (k === K.RED || k === 8) edit[field] = edit[field].slice(0, -1);
		else if (k === K.ENTER) {
			if (edit.field === 0 && edit.tvPort) edit.field = 1;
			else if (addForward({ name: "", tvPort: Number(edit.tvPort), guestPort: Number(edit.guestPort) })) edit = null;
		} else if (k === K.BACK || k === K.YELLOW || e.key === "Escape") {
			edit = null;
			msg = "";
		}
		render();
		return true;
	}

	return {
		isOpen: () => open,
		refresh: () => render(),
		open() {
			const base = cur();
			draft = { ...base, resetDisk: false, forwards: (base.forwards || []).map((f) => ({ ...f })) };
			sel = 0;
			armed = null;
			edit = null;
			msg = "";
			open = true;
			onOpen();
			render();
		},
		close,
		/** Handles a key while open; returns true when it used it. */
		onKey(e) {
			if (!open) return false;
			if (edit) return editKey(e);
			const k = e.keyCode;
			const rs = rows();
			const r = rs[sel] || {};
			const was = armed;
			armed = null;
			if (k === K.UP) sel = (sel + rs.length - 1) % rs.length;
			else if (k === K.DOWN) sel = (sel + 1) % rs.length;
			else if (k === K.LEFT || k === K.RIGHT) {
				const dir = k === K.LEFT ? -1 : 1;
				if (r.item && r.item.key) change(r.item, dir);
				else if (r.fwd !== undefined) draft.forwards[r.fwd].on = !draft.forwards[r.fwd].on;
			} else if (k === K.RED && r.fwd !== undefined) {
				if (was === `del:${r.fwd}`) {
					const f = draft.forwards.splice(r.fwd, 1)[0];
					msg = `Quitado ${fwdText(f)}. Se aplica al guardar.`;
				} else armed = `del:${r.fwd}`;
			} else if (k === K.ENTER) {
				if (r.item && r.item.key) change(r.item, 1);
				else if (r.fwd !== undefined) draft.forwards[r.fwd].on = !draft.forwards[r.fwd].on;
				else if (r.preset) addForward(r.preset);
				else if (r.custom) {
					edit = { tvPort: "", guestPort: "", field: 0 };
					msg = "Escribe el puerto de la tele con los números del mando (1024-65535), Enter, y el de Linux.";
				} else if (r.item && r.item.action === "resetDisk") {
					if (draft.resetDisk) draft.resetDisk = false;
					else if (was === "resetDisk") draft.resetDisk = true;
					else armed = "resetDisk";
				} else if (r.item && r.item.action === "power") {
					close();
					onPower();
					return true;
				} else if (r.item && r.item.action === "apply") {
					open = false;
					render();
					onClose();
					onApply({ ...draft, forwards: draft.forwards.map((f) => ({ ...f })) });
					return true;
				}
			} else if (k === K.BACK || k === K.YELLOW || e.key === "Escape") {
				close();
				return true;
			}
			// Anything else is swallowed while the panel is open.
			render();
			return true;
		},
	};
}
