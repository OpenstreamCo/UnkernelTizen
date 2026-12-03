# Unkernel for Tizen TVs

**A real Linux on a stock Samsung TV, in WebAssembly. A proof of concept.**

> [!IMPORTANT]
> **This is a proof of concept, not a product.** It shows that a real Linux kernel with an
> unmodified Alpine user space can run on a Samsung Tizen TV inside the TV's own web engine, with no
> root, no native code and no firmware changes. It works, and it is slow. The reasons it is slow
> are in the platform, not in this code, so there is little room to make it much faster.
> [Why it stays a proof of concept](#why-it-stays-a-proof-of-concept) explains why.

This project packages [unkernel](https://github.com/pithings/unkernel), Linux 7.x compiled to
WebAssembly by the unkernel authors, as a Tizen TV app. unkernel needs JSPI (JavaScript Promise
Integration), which no TV engine has, so this project adds a replacement built on Binaryen's
Asyncify, plus the app, a background service and the glue to make Linux usable from a sofa.

What you get on the TV:

- **Alpine Linux (aarch64) in a background service.** It keeps running when the app is closed and
  boots in about 2.4 s.
- **A terminal app** for the remote or a USB/Bluetooth keyboard, with a command menu and a
  settings panel.
- **Internet from Linux.** The home network is reachable only if you allow it, and the TV itself
  never is.
- **Port forwards** from the TV's ports into Linux, and an SSH server that sets itself up:
  `ssh -p 2500 user@<TV address>`.
- **A persistent disk**, kept as a sparse file in the app's data folder.

Not affiliated with Samsung or with the unkernel project. "Unkernel" is only the app's name on the
TV.

## Contents

- [Why it stays a proof of concept](#why-it-stays-a-proof-of-concept)
- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Build and install](#build-and-install)
- [Using it](#using-it)
- [The background service](#the-background-service)
- [Linux inside the app (no service)](#linux-inside-the-app-no-service)
- [Tests](#tests)
- [Status](#status)
- [Security notes](#security-notes)
- [Licenses](#licenses)

## Why it stays a proof of concept

### What it proves

- **A TV that runs only signed code can still run a full Linux**, with its own kernel, MMU,
  `fork`, ext4, TCP/IP and package manager. To the TV, Linux is not code: it is a WebAssembly
  module and some data that Samsung's own signed engine runs. No security feature of the TV is
  bypassed.
- **JSPI can be replaced on engines from 2021** (Chromium 94, Node 18) by Asyncify, at a small
  cost: about 8 % on the time from boot to power-off in Node (0.489 s against 0.453 s with
  native JSPI).

### Where the time goes

Every command typed on the TV goes through this chain:

```
aarch64 program (Alpine)
  → kwemu: an aarch64 CPU emulated inside the kernel (an interpreter, and a JIT to wasm for hot code)
    → the Linux kernel, compiled to wasm and rewritten by Asyncify
      → V8, in the TV's web engine or its service engine (a 32-bit ARM build on the TV tried)
        → the TV's ARM CPU, shared with everything else the TV is doing
```

unkernel makes the kernel fast: on a desktop, syscalls and `fork` run at close to native speed.
User programs run on the emulated CPU, though, and that is where they spend their time. Nothing
in this project can remove that layer.

### Why there is little room to improve

1. **Emulation is the only way in.** Tizen checks the signature of every executable: an unsigned
   binary does not run, wherever it is stored. That rules out native Linux, a chroot, containers
   and KVM. Getting around it would mean defeating Samsung's platform security, which this
   project does not do and will not do. Code that the TV treats as data, inside its signed engine,
   is the only way in, and that means a CPU emulator.
2. **A 32-bit engine running a 64-bit machine.** The TV tried runs a 32-bit (armv7l) user space,
   so its V8 is a 32-bit build. The emulated aarch64 CPU works on 64-bit registers, and a 32-bit V8
   splits every 64-bit wasm operation into 32-bit halves. Desktop benchmarks do not carry over.
3. **One slow CPU, shared.** Linux runs on one CPU here, because unkernel's SMP patch applies to the
   original kernel and the Asyncify rewrite drops it. Even ported, SMP would add a core or two of
   a low-power TV chip that is also decoding video and drawing the TV's own interface. On the TV
   tried, the load average was often above 30 while other apps ran.
4. **Little memory.** That TV has 1.5 GiB of RAM, and about 330 MiB was free with its own apps
   running. Linux gets 192 MiB by default (128 to 384), reserved for the whole session, and Tizen
   closes apps when memory runs short.
5. **No JSPI, and native JSPI would barely help.** JSPI arrived in Chrome 137. Samsung TVs ship
   Chromium 94 (2023 models), 108 (2024), 120 (2025) and 130 (2026), and the background service
   runs on Node 18. Once a TV engine has JSPI, Asyncify can go: the kernel shrinks from 15.5 to
   12.1 MiB and task switches get cheaper. That saves about 8 %, and the emulated CPU stays.
6. **The network stays in user mode.** Neither a web app nor the TV's Node can open raw sockets or
   a TUN/TAP device without native code. Linux's TCP and UDP travel over the engine's ordinary
   sockets, so there is no bridged adapter, no ping beyond the gateway and no IPv6. Connections
   come in only through port forwards that you set up.
7. **A terminal, not a desktop.** In desktop browsers unkernel can drive a framebuffer, GL and
   sound. This app only offers a terminal, and with the CPU it has, a graphical session is not
   realistic.
8. **The platform controls the app's lifecycle.** All web services on the TV share one
   `wrt-service` process. With a public certificate, Tizen registers the service without starting
   it at boot or restarting it. The firmware also decides what the app may reach: on the TV tried,
   `127.0.0.1` stays blocked even when `config.xml` declares it, and a firmware update could
   change any of this.

### What it feels like

Measured on one TV: Tizen 9 (a 2025 model), armv7l, 1.5 GiB of RAM.

| Task | Time |
| --- | --- |
| Linux boot in the service | about 2.4 s |
| SSH login (dropbear, with a key) | 6 to 8 s with `-o KexAlgorithms=curve25519-sha256`; about 16 s with the default key exchange of Windows' OpenSSH (`mlkem768x25519`) |
| OpenSSH 10's `sshd` | more than 60 s per connection before the banner. Each connection starts a new `sshd-session`, which loads 4.5 MB of `libcrypto` first. `ssh-keygen -l` took 3.3 s and `sshd -t` 7.5 to 29 s. This is why the service sets up dropbear instead |
| `apk add` | minutes: downloads and checks are OpenSSL work on the emulated CPU |

For comparison, on a desktop PC, the same app in Chromium 94 hashes 16 MiB with `sha256sum` in
2.69 s on the interpreter and in 0.49 s with the JIT.

### What is left to try, and why it is small

- **Native JSPI**, once a TV engine has it: a few percent.
- **SMP**: port unkernel's SMP patch to the transformed kernel, for one or two more cores of a busy
  TV chip.
- **Newer unkernel releases**: a faster kwemu or a wider JIT come with a new kernel (run
  `npm run transform` again).
- **Lighter software in the guest**: dropbear instead of OpenSSH, and `curve25519-sha256` instead
  of post-quantum key exchange. So far this has made the biggest difference.

None of these changes the overall picture. The TV can run a shell, small scripts and a small
always-on server, such as SSH or a tiny web server. It is not suited to compiling, heavy
cryptography or anything where speed matters.

## How it works

### The problem: JSPI

unkernel switches tasks with JSPI (`WebAssembly.Suspending` and `WebAssembly.promising`). Each
kernel task is a wasm stack that suspends in `wasm_switch_to` and resumes later. Everything else
fits: `unkernel.wasm` uses only the wasm MVP plus `memory.copy` and `memory.fill`, which Chromium 94
already has, with no SIMD, atomics (one CPU), exceptions, tail calls or memory64.

### The solution: Asyncify

JavaScript alone cannot imitate JSPI, because JSPI freezes a wasm stack. Asyncify (Binaryen) can,
by rewriting the module so that it can unwind its stack into a buffer and rebuild it later.

- `src/transform.mjs` and `scripts/transform.mjs` run Asyncify on the kernel, with the imports
  that suspend: `wasm_switch_to`, `wasm_snapshot_point` and, from WASI, `poll_oneoff`,
  `sched_yield` and `proc_exit`. The transform takes 16 pages (1 MiB) off the only `memory.size`,
  the one in `_start` that computes `memory_end`. The kernel no longer touches that area, and the
  Asyncify buffer goes there. The transform also writes a `jspi-polyfill` section with what the
  polyfill needs, and keeps the sections the SDK reads: initramfs, command line, data disk and
  `target_features`. Without `target_features` the SDK assumes memory64 and asks for a
  `WebAssembly.Memory` with BigInt sizes, which Chromium 94 rejects. It takes about 160 s, and the
  kernel grows from 12.1 to 15.5 MiB.
- `src/jspi-polyfill.mjs` implements `WebAssembly.Suspending` and `WebAssembly.promising` on top of
  Asyncify. Each call to a `promising()` function is a fiber. When it suspends, its stack unwinds
  into the buffer and the bytes are copied out to JavaScript; when it resumes, they are copied
  back and the stack is rebuilt. The unkernel SDK is used unchanged.
- `src/yield-guard.mjs`: with input waiting on the console, the kernel's `poll_oneoff` returns at
  once and tasks wake each other in microtasks. The event loop never reaches the host's I/O, and
  an asynchronous disk waits forever. This also happens with native JSPI. The guard delays those
  answers by one macrotask once they have run for more than 8 ms without a break.
- `src/jit-async.mjs`: Chrome refuses synchronous compilation of more than 4 KB of wasm on the
  main thread, so every larger JIT block failed. Such a compilation now gets a stub that hands
  control back to the interpreter (`jl << 8`: nothing executed; `jitcore.enter` records the block
  before the call), while `WebAssembly.compile` builds the real module. When the compilation
  finishes, the module replaces the stub, if that same stub is still in its table slot.
- The JIT is safe with Asyncify because compiled code is never on the stack when a task suspends:
  page faults go back to the interpreter, and tasks suspend only from the scheduler.

### The pieces on the TV

```
.wgt package UnkernlTV1
├── the app (tv/)              terminal, remote and keyboard, settings
│        │ WebSocket /term (port 8791, from the TV itself only)
└── the service (service/)     Node 18, in the TV's shared wrt-service
         └── worker thread     unkernel + Alpine; disk file; network; port forwards
```

The app is a terminal that connects to the service and disconnects again; Linux lives in the
service. If the service does not answer, the app can still boot Linux inside itself, as versions
before 0.4 did ([Linux inside the app](#linux-inside-the-app-no-service)).

## Requirements

- **A Samsung Tizen TV in Developer Mode**, and a way to install an unsigned `.wgt` on it: sign it
  with your Samsung certificate (Tizen Studio) or use an installer that signs it for you.
- **The background service needs a Node 18 service engine**, the one found on the Tizen 9 TV tried
  (Node 18.18.2). Older TVs ship older service engines, and there the service will not start. The
  in-app mode targets Chromium 94 (2023 models). It was tested in a desktop Chromium 94 and on the
  Tizen 9 TV, but not on a 2023 TV.
- **Only one TV has been tried**: a 2025 model with Tizen 9, armv7l and 1.5 GiB of RAM. Other
  models and firmware may behave differently.
- **[Vetro](https://github.com/andrearicci93/vetro) is optional.** It is a third-party TV manager
  that can give root on some models. The service does not need it. It is needed for the in-app
  mode's network (the `unkernel-net` Shard), for `scripts/tv-exec.mjs`, and to have the service
  started at boot (Vetro: Startup → Start at boot).
- **To build it:** Node 24 and npm.

## Build and install

**Ready-made packages**: GitHub Actions (`.github/workflows/main.yml`) builds `Unkernel.wgt` and
the Vetro Shard on every push and pull request; you can download them from the run's artifacts. A
version tag (`v0.6.0`, `v0.7.0-beta.1`…) publishes them as a release, with checksums. These
packages are unsigned and have no SSH keys built in: set a password with `passwd` in Linux, or
build your own package with your key.

To build it yourself:

```sh
npm install --ignore-scripts
npm test                        # unit tests
npm run transform               # build/unkernel-asyncify.wasm (about 3 minutes)
node scripts/build-wgt.mjs --ssh-key=~/.ssh/id_ed25519.pub
```

The result is `build/Unkernel.wgt`, unsigned, about 10 MiB, with the app, the service, the
transformed kernel and Alpine. esbuild bundles the app into one classic script for Chromium 94
(`app.js`), because Tizen apps load from `file://`, where ES modules and `fetch()` are unreliable.
The service is bundled for Node 18 (CommonJS).

Options of `build-wgt.mjs`. They are all defaults; the settings panel on the TV overrides them.

| Option | Meaning |
| --- | --- |
| `--ssh-key=file.pub[,...]` | public keys allowed to log in as `user` over SSH |
| `--no-service` | no background service: Linux only inside the app |
| `--no-net` | no network |
| `--wisp=url[,url]` | the in-app mode's Wisp proxy; default: the Vetro Shard on the TV, `ws://127.0.0.1:8790/`. `--wisp=pc` uses `scripts/wisp-server.mjs` on your PC (development only) |
| `--disk-mib=n` | data disk size (default 4096) |
| `--memory=n` | in-app mode memory in MiB (default 256) |
| `--no-jit` | interpret user code only |

## Using it

Open **Unkernel** on the TV. The first time it starts the service, which creates the disk and
boots Linux; after that the app attaches to the running Linux and shows the screen as it is.

| Remote key | Action |
| --- | --- |
| Yellow | command menu (arrows and Enter), with **Unkernel settings…** at the top |
| Red | Ctrl+C |
| Green | Tab |
| Blue | clear the screen |
| Back, twice | exit the app (Linux keeps running in the service) |
| number keys | type ports in the settings |

With a USB or Bluetooth keyboard you type normally. The guest's user is `user`; use `doas` for
root.

**Settings** (Yellow → Unkernel settings…): Linux memory, JIT, internet, home network, SSH server,
disk size (4, 8 or 16 GiB; it only grows), text size, keyboard diagnostics, port forwards, power
Linux off or on, and erase the disk. The home network, SSH and port forwards apply when you save;
the memory, JIT, internet and disk settings restart Linux.

**SSH**: new installs forward TV port 2500 to Linux's port 22, and the service installs and starts
dropbear the first time Linux has internet. With a key built into the package:

```sh
ssh -p 2500 -o KexAlgorithms=curve25519-sha256 user@<TV address>
```

Without a key, set a password with `passwd` in Linux first.

## The background service

Linux runs in a Tizen web service in the same package (`<tizen:service id="UnkernlTV1.Service">`,
`service/`), not in the app, so it keeps running when the app is closed.

- **Engine**: the service runs in the TV's `wrt-service`, which is **Node 18.18.2** and, since
  Tizen 6.5, **one process for the services of every app** (Vetro's too). So `service/main.js` is
  small and starts Linux (`service/linux.js`) in **a thread of its own** (`worker_threads`), and the
  kernel does not hold up the other services. Without threads it would run in the service's own.
  Node 18 has no global `crypto`; `src/node-compat.mjs` adds it.
- **Terminal**: Linux's console also feeds a headless terminal (`@xterm/headless`). When the app
  connects it gets the screen as it is, with its scrollback (`@xterm/addon-serialize`), and then the
  live output. That terminal answers Linux's queries (cursor position) whether the app is connected
  or not. Protocol: `service/protocol.mjs`, a WebSocket on port **8791** (`/term`), for connections
  from the TV itself only. The app comes in through the TV's LAN address. `GET /status` returns the
  state as JSON (over SSH: `curl 127.0.0.1:8791/status`).
- **Network**: real sockets (the SDK's `directBackend()`) behind the rules in
  `src/guarded-net.mjs`: never loopback, link-local, multicast, reserved addresses or the TV's own
  addresses; the home network only with "Home network from Linux" on.
- **Ports**: the service listens on the TV's ports and opens each connection in Linux with
  `vm.connect()` (`service/forwards.mjs`), over vsock to the guest's 127.0.0.1. You set them up in
  the app's settings with the remote: presets for SSH (2500 → 22) and web (8080 → 80), or any other
  pair typed with the number keys. Ports 2222, 8001, 8002, 8098, 8099 (Vetro), 8790 (the Shard) and
  8791 (the service) are reserved. If the Shard is still on and uses the same port, the service
  finds it taken: turn the Shard off.
- **Disk**: a sparse file, `linux-disk.img`, in the package's data folder
  (`/opt/usr/home/owner/apps_rw/UnkernlTV1/data/unkernel/`), made from the kernel's template the
  first time. It only takes the space written (the TV tried has 1.4 GB free on `/opt`). Linux writes
  its cache out to the file every minute and before a restart or power-off.
- **Settings** (`service/config.mjs`, `config.json` in the same folder): memory (128 to 384 MiB,
  192 by default, because Linux keeps all of its memory), JIT, internet, home network, SSH, disk
  and ports. Text size and keyboard diagnostics stay in the app.
- **Lifecycle**: if Linux powers off (`poweroff`), it stays off until you press OK. If it crashes,
  it boots again by itself after 5 s, then 10 s, and so on up to 60 s. If the thread dies,
  `main.js` starts it again. Logs go to `service.log` in the data folder (rotated at 1 MB), and the
  app sends its own log lines there too.
- **Starting with the TV**: with a public certificate, Tizen may register the service without
  `on-boot`. The app starts it when it opens if it does not answer (`tizen.application.launch`),
  and Vetro can set "Start at boot" for `UnkernlTV1.Service`.
- **SSH set up by the service**: with "SSH server in Linux" on (the default), the service runs a
  script as root after every boot (`SSH_SETUP` in `service/host.mjs`), through the SDK's `exec`,
  without touching the console. The first time it installs **dropbear** with `apk` (this needs
  internet; it stays on the disk). It creates an ed25519 host key, or converts one left by an
  earlier OpenSSH so clients see the same server, adds the allowed public keys to
  `/home/user/.ssh/authorized_keys`, and starts dropbear. Keys come from the package
  (`--ssh-key`) or from `sshKeys` in `config.json`.
- **Why dropbear and not OpenSSH**: OpenSSH 10 starts a new program for every connection
  (`sshd-session`), which first loads its 4.5 MB `libcrypto`. On the TV's emulated CPU that cost
  tens of seconds per connection before the banner. Dropbear does not use OpenSSL and serves each
  connection with a `fork`. The script stops OpenSSH's `sshd` if it finds one running.
- **Commands from a PC**: `POST /exec` on port 8791 runs a script in Linux (as root by default,
  `?user=user`, `?timeout=s`) and returns `{ exitCode, stdout, stderr }`. It accepts requests only
  from the TV itself, with the header `X-Unkernel: 1` and without `Origin`, so a web page cannot
  call it. `node scripts/tv-exec.mjs --tv=<TV address> --key=<key> -- "uname -a; df -h /"` uses it
  over Vetro's SSH, which carries no stdin and no tunnels, so the script travels in base64.
- **Without the service**: if the service does not answer, the error screen offers to boot Linux
  inside the app (Blue). `?local` in the URL does the same, and `node scripts/build-wgt.mjs
  --no-service` builds a `.wgt` without the service.

## Linux inside the app (no service)

This is the mode of versions before 0.4: Linux lives in the app and stops when the app closes. The
app reads the kernel and Alpine with XHR, gives Alpine to the SDK as an in-memory `BaseDisk`, and
boots with 256 MiB (falling back to 192, 160, 128 and 96 if that fails). The terminal is xterm.js
with JetBrains Mono (OFL) bundled.

- **Network, on the TV itself**: the SDK sends the guest's TCP and UDP through a Wisp proxy, and
  the proxy is a Vetro Shard, `vetro-shard/unkernel-net` (`npm run shard` →
  `build/unkernel-net-<version>.vplugin`). It is a Wisp v1 server in ES5 that uses only Node's own
  modules, because Vetro runs Shards on the TV's Node (4.4 on old models). It resolves names on the
  TV and refuses loopback, link-local, multicast, reserved addresses and the TV's own addresses
  (Vetro's port runs commands as root, and its dashboard is on the TV's LAN address). The home
  network is refused unless you allow it on the Shard's page. Without the Shard, the app boots
  without a network and says so.
- **A proxy on the PC, for development**: `npm run wisp` (`scripts/wisp-server.mjs`, wisp-js, with a
  token in the path) and `node scripts/build-wgt.mjs --wisp=pc`.
- **Port forwards**: on the Shard's page you add rows "TV port → Linux port". The Shard listens on
  the TV port and tells the app over a control WebSocket (`/fwd`, `forward.js`). The app
  (`src/port-forward.mjs`) opens the connection in Linux with the SDK's `vm.connect(port)` and moves
  the bytes. This works only while the app is open.
- **Disk**: the SDK's `openDataDisk()` in IndexedDB, made from the kernel's template; it keeps only
  the blocks written. Changes to `/` (packages, `/home`) survive a restart. It is separate from the
  service's disk.
- **Input**: keys wait until Alpine's "Welcome to" banner, because console input that nothing reads
  yet keeps the kernel's `poll_oneoff` from sleeping.
- **Settings**: memory (128 to 512 MiB), JIT, network, text size, disk size, erase the disk (done at
  the next start, with the disk detached). They are stored in the app's `localStorage` on top of
  `settings.json` and apply when Linux restarts (`tv/settings.mjs`).

### Things learned on the way

- **The keyboard** (`tv/input.mjs`): in the TV's web engine one key press can arrive as `keydown`,
  `keypress` and an IME `input` event. xterm.js listens to all three, so keys came out twice and
  the space bar was lost. The app takes those events before xterm.js does (capture phase on
  `window`), turns each key into what a terminal sends (using `keyCode` when the key arrives as
  "Unidentified"), uses one source per key press and drops the `input` event that repeats a
  `keydown`. xterm.js only draws and answers the terminal's queries.
- **Logs**: Tizen does not keep web apps' console output (`dlog enable_apps` is off). With the
  service, the app sends its lines to `service.log`. In the in-app mode it sends them to the Shard
  (`/log`), which writes them to `app.log` in its folder
  (`/opt/usr/home/owner/share/vetro-plugins/unkernel-net/app.log`, rotated at 512 KB). The
  "Keyboard diagnostics" setting (off by default) logs every key event, including what is typed.
- **Loopback on Tizen**: the web app access policy does not let `<access origin="*">` reach
  `127.0.0.1`, and on the TV tried it stays blocked even when named in `config.xml`. The app
  therefore also tries the TV's LAN addresses (from `tizen.systeminfo`), which the wildcard covers,
  and the servers listen on every interface but drop any connection that does not come from the
  TV itself.
- **Vetro and uninstalls**: Vetro's "Keep removed apps removed" (Quick settings → General) removes
  every 10 minutes the apps that were once removed with Vetro, even when you install them again.
  It looks as if the app crashed and uninstalled itself. Press "Allow again" for the app, or turn
  that switch off.

## Tests

```sh
npm test                        # 36 unit tests
npm run boot                    # Alpine in Node 24 without JSPI, with the polyfill
node --experimental-wasm-jspi test/boot-node.mjs --native   # the same with native JSPI, for reference
npm run test:service            # the service end to end in Node 24
npm run node18:service          # the same in Node 18 (build/node18/node.exe)
npm run chrome:service          # the .wgt's app in Chromium 94, attached to the service (CHROME94=path to chrome.exe)
node test/attach-node.mjs       # attach to a service that is already running
npm run shard                   # the Vetro Shard (needs Vetro's checkout in ../vetro, or VETRO_DIR)
node scripts/release-notes.mjs  # the top of a release's notes
```

The workflow runs the unit tests, builds the packages, and runs `test/service-node.mjs` in Node 24
and in Node 18.18.2, the TV's service engine.

`test:service` covers boot, commands, leaving and coming back with the screen intact, resizing, a
port forward, a restart with the disk intact, and powering off and on again with Enter.
`test/boot-chromium.mjs --chrome=path/to/chrome.exe` serves the project on `127.0.0.1:8787`, opens a
page headless and follows its console; `--file --path="build/wgt/index.html?autotest"` tests the
packaged app. A portable Chromium 94 is in the official snapshots
(`chromium-browser-snapshots/Win_x64/911498`, 94.0.4606.0). The `node18*` scripts expect a Node 18
binary at `build/node18/node.exe`.

## Status

As of 2026-12-03, with unkernel 0.3.0-261130-3ef745b:

| Test | Result |
| --- | --- |
| Unit tests | 36 of 36 (`npm test`) |
| Kernel transform | 12.1 → 15.5 MiB in about 160 s; `memory.size` found in `_start` |
| Alpine in Node 24 **without JSPI**, with the polyfill | boots, runs commands and powers off: kernel off at 0.489 s (0.453 s with native JSPI); 733 suspensions, 102 fibers, largest saved stack 2.6 KB; `MemTotal` 1 MiB lower (the Asyncify buffer) |
| Alpine in headless Chromium 94.0.4606.0, without `SharedArrayBuffer` | boots, runs commands and powers off: kernel off at 1.454 s, commands done 1.6 s after the page opened |
| The app in Chromium 94, over HTTP and from `file://` | boots in about 0.6 s after compiling, with 256 MiB |
| Network over Wisp (Node and Chromium 94) | DHCP, DNS, `wget http://example.com`, `doas apk update`, `doas apk add htop` |
| `unkernel-net` Shard (ES5, Vetro's validator) | blocked addresses (also `localhost` by name and the TV's own address), 4 MiB TCP echo with flow control, UDP, lifecycle; Alpine networked through it in Node and in Chromium 94 |
| Persistent disk in Chromium 94 | a file and `htop` survive a power-off and a new boot |
| JIT in Node with the polyfill | `sha256sum` of 16 MiB: 1.98 → 0.28 s (native JSPI with JIT: 0.26 s) |
| JIT in Chromium 94 with `jit-async` | 2.69 → 0.49 s, no failed compilations (without it, every block over 4 KB fails) |
| Port forwards | end to end in Node (`test/forward-node.mjs`: TV port → `nc` in Linux, data both ways), and the app in Chromium 94 on the `/fwd` control |
| Keyboard in Chromium 94 | a line with several spaces, typed as synthetic events, arrives once and with its spaces |
| Alpine in Node 18.18.2 (the TV's service engine) | boots and runs commands in 1.1 s |
| The service end to end (Node 24 and Node 18.18.2) | everything above; the packaged `service/main.js`, with Linux in its thread, boots in 2.7 s and handles reconnection |
| SSH set up by the service (Node 24, with network) | installs dropbear, stops a running OpenSSH and keeps its ed25519 host key; the forwarded port answers `SSH-2.0-dropbear`; the key in `authorized_keys`; SSH on and off while running; `POST /exec` as root, refused without `X-Unkernel` |
| The app in Chromium 94 with the service | attaches, runs the test, and fails if more than one connection remains (fixed in 0.4.1, `test/service-client.test.mjs`) |
| **On the TV** (Tizen 9, armv7l) | 0.4.1 as a service: Linux in its thread of `wrt-service` (Node 18.18.2, ARM), boot in 2.4 s, disk created in under 1 s, settings and the 2500 → 22 forward applied, SSH login with a key. Tizen registers the service without `on-boot` or `auto-restart` (public certificate). 0.5.1: dropbear logins in 6 to 8 s, but the automatic SSH setup timed out on a TV just switched on and busy (Linux's terminal server was not up within 30 s), and dropbear was started by hand. 0.5.2 waits up to 3 minutes and tries 3 times. 0.5.2 and 0.6.0 (this version, English interface) not yet tried on the TV |

Not done or not tried:

- One CPU only (see above).
- Snapshots (save and restore a running machine) not tried.
- The SDK's `checkSupport()` still reports no JSPI, because its probe module is not transformed.
  `createKernel()` only checks that `Suspending` and `promising` exist.

## Security notes

- Linux never reaches the TV itself: loopback and the TV's own addresses are refused, and so is the
  home network unless you turn it on.
- The service's port 8791 accepts connections only from the TV itself. `/term` does not check the
  WebSocket's `Origin` yet (it logs it), so another app on the same TV could open Linux's console.
- Forwarded ports are open to your whole home network. SSH accepts the keys you built in or added;
  without them, `user` needs a password, and dropbear refuses empty ones.
- Nothing here weakens the TV's own security, and nothing should be read as a way to do so.

## Licenses

The code in this repository is MIT. The unkernel kernel is GPL-2.0 and its SDK MIT: if you share
the transformed `.wasm` (it is inside the `.wgt`), you must also offer its source. The `.wgt` also
bundles xterm.js (MIT), JetBrains Mono (OFL-1.1) and Alpine Linux, whose packages carry their own
licenses.
