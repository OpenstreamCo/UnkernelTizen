// SPDX-License-Identifier: MIT
// The background service, bundled for the TV's wrt-service (Node 18, CommonJS): service/main.js
// (the entry config.xml names) and service/linux.js (Linux, in a worker thread).
//
//   node scripts/build-service.mjs [outDir]       default build/wgt/service
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export async function buildService(outDir = resolve(root, "build/wgt/service")) {
	mkdirSync(outDir, { recursive: true });
	// CommonJS whatever folder holds it (this project's package.json says "module").
	writeFileSync(join(outDir, "package.json"), JSON.stringify({ type: "commonjs" }) + "\n");
	const common = {
		bundle: true,
		format: "cjs",
		platform: "node",
		target: "node18",
		minify: false, // readable stack traces in service.log
		legalComments: "eof",
		// The SDK builds URLs from import.meta.url as it loads: the bundle's own file.
		define: { "import.meta.url": "__unkernelModuleUrl" },
		banner: { js: '"use strict";\nvar __unkernelModuleUrl = require("url").pathToFileURL(__filename).href;' },
		logLevel: "warning",
		metafile: true,
	};
	const main = await esbuild.build({ ...common, entryPoints: [resolve(root, "service/main.mjs")], outfile: join(outDir, "main.js"), external: ["./linux.js"] });
	const linux = await esbuild.build({ ...common, entryPoints: [resolve(root, "service/linux.mjs")], outfile: join(outDir, "linux.js") });
	return {
		outDir,
		modules: Object.keys(main.metafile.inputs).length + Object.keys(linux.metafile.inputs).length,
	};
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
	const r = await buildService(process.argv[2] ? resolve(process.argv[2]) : undefined);
	console.log(`service: ${r.modules} modules bundled into ${r.outDir}`);
}
