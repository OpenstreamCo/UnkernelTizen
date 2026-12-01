// SPDX-License-Identifier: MIT
// A minimal RGBA PNG encoder: pixel(x, y) -> [r, g, b, a].
import { crc32, deflateSync } from "node:zlib";

function chunk(type, data) {
	const head = Buffer.alloc(4);
	head.writeUInt32BE(data.length);
	const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(body));
	return Buffer.concat([head, body, crc]);
}

export function encodePng(width, height, pixel) {
	const raw = Buffer.alloc((width * 4 + 1) * height);
	let o = 0;
	for (let y = 0; y < height; y++) {
		raw[o++] = 0; // filter: none
		for (let x = 0; x < width; x++) {
			const [r, g, b, a] = pixel(x, y);
			raw[o++] = r;
			raw[o++] = g;
			raw[o++] = b;
			raw[o++] = a;
		}
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 6; // RGBA
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(raw, { level: 9 })),
		chunk("IEND", Buffer.alloc(0)),
	]);
}
