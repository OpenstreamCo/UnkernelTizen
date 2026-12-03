// SPDX-License-Identifier: MIT
// The top of a release's notes (GitHub appends the list of changes): what the files are, what they
// need, and where the source of the bundled software is, as its licenses ask.
//
//   node scripts/release-notes.mjs > RELEASE-NOTES.md
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const version = json(resolve(root, "package.json")).version;
const unkernel = json(require.resolve("unkernel/package.json")).version;
const shard = json(resolve(root, "vetro-shard/unkernel-net/manifest.json")).version;
const unkernelTag = `https://github.com/pithings/unkernel/tree/v${unkernel}`;
// In GitHub Actions: this repository and the tag being released.
const repo = process.env.GITHUB_REPOSITORY || "OpenstreamCo/UnkernelTizen";
const tag = process.env.GITHUB_REF_TYPE === "tag" && process.env.GITHUB_REF_NAME ? process.env.GITHUB_REF_NAME : `v${version}`;

process.stdout.write(`> [!IMPORTANT]
> **Proof of concept.** A real Linux on a Samsung Tizen TV, in WebAssembly. It works and it is
> slow, and there is little room to make it much faster: the
> [README](https://github.com/${repo}/blob/${tag}/README.md#why-it-stays-a-proof-of-concept) explains why.

## Files

- **\`Unkernel.wgt\`** (version ${version}): the TV app and its background service, with the
  unkernel kernel rewritten by Asyncify and Alpine Linux inside. It is **unsigned**: sign it with
  your Samsung certificate, or install it with a tool that signs it for you, on a TV in Developer
  Mode. It has **no SSH keys** built in: set a password with \`passwd\` in Linux, or build your own
  package with \`node scripts/build-wgt.mjs --ssh-key=~/.ssh/id_ed25519.pub\`.
- **\`unkernel-net-${shard}.vplugin\`**: the optional Vetro Shard that gives Linux its network when it
  runs inside the app instead of the service. The service does not need it.
- **\`SHA256SUMS.txt\`**: checksums of both.

The background service needs the TV's Node 18 service engine. Only one TV has been tried: a 2025
model with Tizen 9.

## Source of the bundled software

- \`unkernel.wasm\` in the \`.wgt\` is [unkernel](https://github.com/pithings/unkernel) ${unkernel}
  (GPL-2.0-or-later; its Linux kernel is GPL-2.0), rewritten by \`scripts/transform.mjs\` from this
  release's source. unkernel's source for that version: <${unkernelTag}>. Its
  [THIRD-PARTY.md](${unkernelTag.replace("/tree/", "/blob/")}/THIRD-PARTY.md) lists what the kernel bundle carries.
- \`alpine.erofs\` is the Alpine Linux image published with that unkernel release. Alpine's package
  sources are at <https://gitlab.alpinelinux.org/alpine/aports>.
- Also bundled: [xterm.js](https://github.com/xtermjs/xterm.js) (MIT) and
  [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono) (OFL-1.1).
- This project's own code is MIT.

Not affiliated with Samsung or with the unkernel project.
`);
