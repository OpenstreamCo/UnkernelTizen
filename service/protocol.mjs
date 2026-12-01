// SPDX-License-Identifier: MIT
/**
 * The terminal connection between the app and the service (WebSocket at /term on the service's
 * port, binary messages): [type u8][payload].
 *
 *   BYTES  0  terminal bytes: keys (app → service) or Linux's console output (service → app)
 *   JSON   1  a control message, UTF-8 JSON with a "t" field
 *   SCREEN 2  service → app: the screen as it is now (reset the terminal, then write these bytes)
 *
 * App → service JSON: hello { cols, rows }, resize { cols, rows }, config { config }, start,
 * stop, restart, resetDisk, log { line }.
 * Service → app JSON: state { … } (after hello and on every change), notice { text }.
 */
export const BYTES = 0;
export const JSON_MSG = 1;
export const SCREEN = 2;

const enc = new TextEncoder();
const dec = new TextDecoder();

export function frame(type, payload) {
	const p = typeof payload === "string" ? enc.encode(payload) : payload || new Uint8Array(0);
	const b = new Uint8Array(1 + p.length);
	b[0] = type;
	b.set(p, 1);
	return b;
}

export const jsonFrame = (obj) => frame(JSON_MSG, JSON.stringify(obj));

/** { type, bytes } or { type, json } (null json if it does not parse). */
export function parseFrame(u8) {
	const type = u8[0];
	const bytes = u8.subarray(1);
	if (type !== JSON_MSG) return { type, bytes };
	try {
		return { type, json: JSON.parse(dec.decode(bytes)) };
	} catch (e) {
		return { type, json: null };
	}
}
