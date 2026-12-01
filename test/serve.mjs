// SPDX-License-Identifier: MIT
// Static server for the browser tests: the project folder, plus /distro/<file> from unkernel's
// download cache. Range requests (the SDK reads http disks in pieces), only on 127.0.0.1.
//
//   node test/serve.mjs [port]
import { createServer } from "node:http";
import { createReadStream, statSync } from "node:fs";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const TYPES = {
	".html": "text/html; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".json": "application/json",
	".wasm": "application/wasm",
	".css": "text/css",
};

async function distroDir() {
	const { defaultCacheDir } = await import("unkernel");
	const { version } = (await import("unkernel/package.json", { with: { type: "json" } })).default;
	return join(defaultCacheDir(), `v${version}`);
}

function inside(base, rel) {
	const p = normalize(join(base, rel));
	return p === base || p.startsWith(base + sep) ? p : null;
}

export async function startServer(port = 8787, { isolate = false } = {}) {
	const distro = await distroDir();
	const server = createServer((req, res) => {
		const url = new URL(req.url, "http://localhost");
		const path = decodeURIComponent(url.pathname);
		const file = path.startsWith("/distro/") ? inside(distro, path.slice(8)) : inside(root, path === "/" ? "test/web/index.html" : path.slice(1));
		let st;
		try {
			st = file && statSync(file);
		} catch {}
		if (!st || !st.isFile()) {
			res.writeHead(404).end("not found");
			return;
		}
		const headers = {
			"Content-Type": TYPES[extname(file)] ?? "application/octet-stream",
			"Accept-Ranges": "bytes",
			"Cache-Control": "no-store",
		};
		if (isolate) {
			headers["Cross-Origin-Opener-Policy"] = "same-origin";
			headers["Cross-Origin-Embedder-Policy"] = "require-corp";
		}
		const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
		if (m) {
			let start = m[1] ? Number(m[1]) : st.size - Number(m[2]);
			let end = m[1] && m[2] ? Number(m[2]) : st.size - 1;
			if (!m[1] && !m[2]) start = 0;
			end = Math.min(end, st.size - 1);
			if (start > end || start >= st.size) {
				res.writeHead(416, { "Content-Range": `bytes */${st.size}` }).end();
				return;
			}
			res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${st.size}`, "Content-Length": end - start + 1 });
			if (req.method === "HEAD") res.end();
			else createReadStream(file, { start, end }).pipe(res);
			return;
		}
		res.writeHead(200, { ...headers, "Content-Length": st.size });
		if (req.method === "HEAD") res.end();
		else createReadStream(file).pipe(res);
	});
	await new Promise((r) => server.listen(port, "127.0.0.1", r));
	return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const port = Number(process.argv[2] ?? 8787);
	await startServer(port, { isolate: process.argv.includes("--isolate") });
	console.log(`http://127.0.0.1:${port}/`);
}
