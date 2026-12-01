# Unkernel network

The network of the Unkernel TV app (Linux on WebAssembly, unkernel): a Wisp v1 proxy that runs on
the TV inside Vetro and carries the guest Linux's TCP and UDP connections.

- Listens on `127.0.0.1:8790` only: the app connects to `ws://127.0.0.1:8790/`.
- Names are resolved on the TV (IPv4) and checked after resolving. Loopback, link-local, multicast,
  reserved addresses and the TV's own addresses are always refused, so Linux cannot reach the TV
  itself (Vetro's own port runs commands as root, and its dashboard is on the TV's LAN address).
  Other home network addresses are refused unless you allow them on the Shard's page.
- No permissions: it uses Node's `http`, `net`, `dgram`, `dns` and `crypto` only, in plain ES5.
- Wisp has no half-close: a program that shuts down its sending side and waits for the server to
  see end of file hangs (the same as with any Wisp proxy).
