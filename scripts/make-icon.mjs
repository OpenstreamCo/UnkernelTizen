// SPDX-License-Identifier: MIT
// The app icon: a penguin on a rounded night-blue square, drawn in code (512x512 PNG, 4x4
// supersampling, transparent corners). An original drawing, not Tux.
//
//   node scripts/make-icon.mjs [out.png]
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { encodePng } from "./png.mjs";

const S = 512;
const RADIUS = 110;
const SS = 4;

const ellipse = (x, y, cx, cy, rx, ry) => ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1;
const circle = (x, y, cx, cy, r) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
function rotated(x, y, cx, cy, rx, ry, deg) {
	const a = (deg * Math.PI) / 180;
	const dx = x - cx;
	const dy = y - cy;
	return ellipse(dx * Math.cos(a) + dy * Math.sin(a), -dx * Math.sin(a) + dy * Math.cos(a), 0, 0, rx, ry);
}
function inRoundRect(x, y) {
	const cx = Math.min(Math.max(x, RADIUS), S - RADIUS);
	const cy = Math.min(Math.max(y, RADIUS), S - RADIUS);
	return (x - cx) ** 2 + (y - cy) ** 2 <= RADIUS * RADIUS;
}

const INK = [24, 27, 34];
const WING = [34, 38, 48];
const SNOW = [246, 243, 236];
const BEAK = [247, 168, 36];
const BEAK_LOW = [224, 132, 18];
const FEET = [240, 150, 30];

/** Colour at (x, y), or null outside the icon. Top-most shapes first. */
function sample(x, y) {
	if (!inRoundRect(x, y)) return null;
	// Eyes: highlight, pupil, white patch.
	if (circle(x, y, 233, 172, 4.5) || circle(x, y, 289, 172, 4.5)) return SNOW;
	if (circle(x, y, 229, 178, 13) || circle(x, y, 285, 178, 13)) return INK;
	// Beak: two halves.
	if (ellipse(x, y, 257, 214, 31, 15)) return y < 214 ? BEAK : BEAK_LOW;
	if (circle(x, y, 224, 180, 36) || circle(x, y, 290, 180, 36)) return SNOW;
	// Feet, wings, belly, then the body and head.
	if (ellipse(x, y, 204, 452, 50, 18) || ellipse(x, y, 310, 452, 50, 18)) return FEET;
	if (rotated(x, y, 152, 318, 32, 96, 14) || rotated(x, y, 362, 318, 32, 96, -14)) return WING;
	if (ellipse(x, y, 257, 326, 84, 118)) return SNOW;
	if (ellipse(x, y, 257, 304, 118, 158) || circle(x, y, 257, 176, 96)) return INK;
	// Background: night blue, a soft glow behind the penguin.
	const t = y / S;
	const glow = Math.max(0, 1 - Math.hypot(x - 256, y - 270) / 300) * 26;
	return [Math.round(30 - 18 * t + glow * 0.5), Math.round(62 - 40 * t + glow), Math.round(104 - 68 * t + glow * 1.4)];
}

export function makeIcon() {
	return encodePng(S, S, (x, y) => {
		let r = 0;
		let g = 0;
		let b = 0;
		let n = 0;
		for (let i = 0; i < SS; i++) {
			for (let j = 0; j < SS; j++) {
				const c = sample(x + (i + 0.5) / SS, y + (j + 0.5) / SS);
				if (c) {
					r += c[0];
					g += c[1];
					b += c[2];
					n++;
				}
			}
		}
		if (!n) return [0, 0, 0, 0];
		return [Math.round(r / n), Math.round(g / n), Math.round(b / n), Math.round((255 * n) / (SS * SS))];
	});
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const out = resolve(process.argv[2] ?? "icon.png");
	writeFileSync(out, makeIcon());
	console.log(out);
}
