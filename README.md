# unkernel-tizen

[unkernel](https://github.com/pithings/unkernel) (Linux 7.x compilado a WebAssembly) en motores sin
JSPI, con el objetivo de llevarlo a una tele Samsung con Tizen 7.0 (Chromium 94).

## El problema

unkernel cambia de tarea con JSPI (`WebAssembly.Suspending` / `WebAssembly.promising`): cada tarea
del kernel es una pila de Wasm que se suspende en `wasm_switch_to` y se reanuda más tarde. JSPI llegó
en Chrome 137, y las teles Samsung llevan Chromium 94 (2023), 108 (2024), 120 (2025) y 130 (2026).

El resto sí encaja: el `unkernel.wasm` solo usa MVP más `memory.copy`/`memory.fill`, que Chromium 94
ya tiene, sin SIMD, atómicos (con una CPU), excepciones, tail calls ni memory64.

## La solución

JSPI no se puede imitar solo con JavaScript, porque congela la pila de Wasm. Asyncify (Binaryen) sí lo
consigue reescribiendo el módulo para que sepa desenrollar su pila a un buffer y reconstruirla
después. Este proyecto tiene tres piezas:

- `src/transform.mjs` y `scripts/transform.mjs`: pasan Asyncify al kernel con las importaciones que
  suspenden (`wasm_switch_to`, `wasm_snapshot_point` y, de WASI, `poll_oneoff`, `sched_yield` y
  `proc_exit`). Resta 16 páginas (1 MiB) al único `memory.size`, el de `_start`, que calcula
  `memory_end`: el kernel ya no toca esa zona y ahí va el buffer de Asyncify. Además escriben la
  sección `jspi-polyfill` con lo que necesita el polyfill y conservan las secciones que lee el SDK
  (initramfs, línea de comandos, disco de datos y `target_features`: sin esta, el SDK supone
  memory64 y pide un `WebAssembly.Memory` con BigInt que Chromium 94 rechaza).
- `src/jspi-polyfill.mjs`: `WebAssembly.Suspending` y `WebAssembly.promising` sobre Asyncify. Cada
  llamada a un `promising()` es una fibra. Al suspenderse se desenrolla al buffer, los bytes se
  copian a JavaScript, y al reanudarse se devuelven y se reconstruye la pila. El SDK de unkernel no
  se toca.
- `test/boot-node.mjs`: arranca Alpine en Node 24, que sin `--experimental-wasm-jspi` no tiene JSPI
  y por eso sirve de banco de pruebas.

## Uso

```sh
npm install --ignore-scripts
npm test                       # tests del polyfill y de la transformación
npm run transform              # build/unkernel-asyncify.wasm (unos minutos)
npm run boot                   # Alpine con el polyfill
node --experimental-wasm-jspi test/boot-node.mjs --native   # referencia con JSPI nativo
```

Para Chromium 94 (lo más parecido a la tele en el PC): `node test/boot-chromium.mjs
--chrome=ruta\chrome.exe` sirve el proyecto en `127.0.0.1:8787`, abre `test/web/index.html` sin
interfaz y sigue la consola de la página. Un Chromium 94 portátil está en los snapshots oficiales
(`chromium-browser-snapshots/Win_x64/911498`, 94.0.4606.0).

## La app para la tele

```sh
npm run transform
node scripts/build-wgt.mjs     # build/Unkernel.wgt, sin firmar
```

`tv/` tiene la app: `config.xml` (paquete `UnkernlTV1`, nombre «Unkernel», icono de pingüino
dibujado por `scripts/make-icon.mjs`), `index.html` y `app.mjs`. esbuild lo junta todo en un único
script clásico para Chromium 94 (`app.js`), porque las apps de Tizen se abren desde `file://`, donde
los módulos ES y `fetch()` no son de fiar. Lee el kernel y Alpine con XHR, pasa Alpine al SDK como
`BaseDisk` en memoria y arranca con 256 MiB (si no hay, prueba 192, 160, 128 y 96). El terminal es
xterm.js con JetBrains Mono (OFL) incluida.

Mando: Amarillo abre un menú de comandos (flechas y Enter), Rojo es Ctrl+C, Verde es Tab, Azul
limpia la pantalla y Atrás dos veces sale. Con un teclado USB o Bluetooth se escribe normal.

### Linux en segundo plano (servicio, desde 0.4.0)

Linux corre en un servicio web de Tizen dentro del mismo paquete (`<tizen:service
id="UnkernlTV1.Service" on-boot auto-restart>`, `service/`), no en la app: sigue funcionando con la
app cerrada, y la app es un terminal que se conecta y se desconecta.

- **Motor**: el servicio corre en el `wrt-service` de la tele, que es **Node 18.18.2**, y que desde
  Tizen 6.5 es **un único proceso para los servicios de todas las apps** (también el de Vetro). Por
  eso `service/main.js` es pequeño y lanza Linux (`service/linux.js`) en un **hilo propio**
  (`worker_threads`): el kernel no frena a los demás servicios. Si no hubiera hilos, correría en el
  del servicio. Node 18 no trae `crypto` global: `src/node-compat.mjs` lo pone.
- **Terminal**: la consola de Linux va también a un terminal sin pantalla (`@xterm/headless`). Al
  conectarse, la app recibe la pantalla tal cual está (`@xterm/addon-serialize`, con el historial) y
  luego la salida en directo; ese terminal es el que contesta las consultas de Linux (posición del
  cursor), haya app o no. Protocolo: `service/protocol.mjs`, WebSocket en el puerto **8791** (`/term`),
  solo para conexiones de la propia tele; la app entra por la IP de la tele en la red local, como
  con el Shard. `GET /status` da el estado en JSON (por SSH: `curl 127.0.0.1:8791/status`).
- **Red**: sockets de verdad (`directBackend()` del SDK) detrás de las reglas del Shard
  (`src/guarded-net.mjs`: nunca loopback, enlace local, multidifusión, reservadas ni la propia tele;
  la red de casa solo con «Red de casa desde Linux»). Ya no hacen falta ni Wisp ni el Shard.
- **Puertos**: el servicio escucha en los puertos de la tele y abre cada conexión en Linux con
  `vm.connect()` (`service/forwards.mjs`). Se configuran en los ajustes de la app con el mando
  (atajos SSH 2500→22 y web 8080→80, u otro con los números). La primera vez se copian los del Shard.
  Si el Shard sigue encendido con el mismo puerto, el servicio lo verá ocupado: apágalo.
- **Disco**: un fichero disperso, `linux-disk.img`, en la carpeta de datos del paquete
  (`/opt/usr/home/owner/apps_rw/UnkernlTV1/data/unkernel/`), hecho con la plantilla del kernel la
  primera vez; solo ocupa lo escrito (la partición `/opt` de la tele tiene 1,4 GB libres). Linux
  vuelca su caché al fichero cada minuto y antes de reiniciar o apagar. El disco de IndexedDB de las
  versiones anteriores no se pasa: lo instalado hay que repetirlo una vez.
- **Ajustes** (`service/config.mjs`, `config.json` en la misma carpeta): memoria (128–384 MiB; 192
  por defecto, porque Linux ocupa siempre su memoria), JIT, internet, red de casa, disco y puertos.
  Los de red de casa y puertos se aplican al guardar; los demás reinician Linux. Letra y diagnóstico
  de teclado siguen en la app.
- **Ciclo de vida**: si Linux se apaga (`poweroff`) se queda apagado hasta pulsar OK; si se cae,
  vuelve a arrancar solo (5 s, 10 s… hasta 60 s). Si el hilo muere, `main.js` lo relanza. Logs en
  `service.log`, en la carpeta de datos (rota a 1 MB); la app manda los suyos ahí.
- **Arranque con la tele**: con certificado público, Tizen puede registrar el servicio sin «on-boot».
  La app lo lanza al abrirse si no responde (`tizen.application.launch`), y en Vetro se puede activar
  «Start at boot» para `UnkernlTV1.Service`.
- **SSH ya montado (desde 0.5.0)**: con «Servidor SSH en Linux» (encendido por defecto), cada vez
  que Linux arranca el servicio ejecuta como root, con el `exec` del SDK y sin tocar la consola, un
  guion (`SSH_SETUP` en `service/host.mjs`): la primera vez instala **dropbear** con `apk` (hace
  falta internet; queda en el disco), genera su clave de servidor ed25519 (o convierte la de un
  OpenSSH anterior, así los clientes ven el mismo servidor), añade las claves públicas permitidas a
  `/home/user/.ssh/authorized_keys` y arranca dropbear. Las claves van en el paquete
  (`node scripts/build-wgt.mjs --ssh-key=~/.ssh/mi_clave.pub`) o en `sshKeys` del `config.json`;
  sin clave, `passwd` en Linux. Las instalaciones nuevas traen la redirección 2500→22, así que
  basta con `ssh -p 2500 user@IP-de-la-tele`, con la app cerrada.
  **Por qué dropbear y no OpenSSH** (0.5.0 usaba OpenSSH): OpenSSH 10 arranca un programa nuevo
  por cada conexión (`sshd-session`) que carga antes su `libcrypto` de 4,5 MB; en la tele, con la
  CPU emulada, eso eran decenas de segundos de CPU por conexión antes del saludo (`ssh-keygen -l`
  tardaba 3,3 s y `sshd -t` entre 7,5 y 29 s). Dropbear no usa OpenSSL y atiende cada conexión con
  un `fork`. El guion para el sshd de OpenSSH si lo encuentra en marcha. (Con OpenSSH había además
  que quitar `PerSourcePenalties`: todo llega desde 127.0.0.1 por la redirección.)
- **Órdenes desde el PC (desde 0.5.0)**: `POST /exec` en el 8791 ejecuta un guion en Linux (root
  por defecto, `?user=user`, `?timeout=s`) y devuelve `{ exitCode, stdout, stderr }`. Solo desde
  la propia tele, con la cabecera `X-Unkernel: 1` y sin `Origin` (una página web no puede
  hacerlo). `node scripts/tv-exec.mjs -- "uname -a; df -h /"` lo usa por el SSH de Vetro (que no
  pasa stdin ni túneles: el guion viaja en base64). El terminal `/term` aún no mira el `Origin`:
  el servicio apunta en el log el de cada conexión para limitarlo al de la app.
- **Sin servicio**: si no responde, la pantalla de error ofrece arrancar Linux dentro de la app
  (Azul), como antes de 0.4.0, con la red por el Shard. `?local` en la URL hace lo mismo, y
  `node scripts/build-wgt.mjs --no-service` hace una `.wgt` sin servicio.

Pruebas: `npm run test:service` (el servicio de extremo a extremo en Node: arranque, comandos, irse y
volver con la pantalla intacta, redimensionar, una redirección, reinicio con el disco intacto,
apagar y arrancar con Enter), `npm run node18:service` (lo mismo con Node 18), `npm run
chrome:service` (la app de la `.wgt` en Chromium 94 conectada al servicio; la variable de entorno
`CHROME94` dice dónde está su `chrome.exe`) y `node test/attach-node.mjs` (conectarse a un servicio
que ya corre).

Lo que sigue describe el modo dentro de la app (sin servicio), con el Shard de Vetro.

### Red, disco y JIT

- **Red, en la propia tele**: el SDK manda el TCP/UDP del guest por un proxy Wisp, y el proxy es un
  Shard de Vetro, `vetro-shard/unkernel-net` (`npm run shard` → `build/unkernel-net-<versión>.vplugin`).
  Es un servidor Wisp v1 en ES5 con los módulos de Node (Vetro corre los Shards en el Node de la
  tele, 4.4 en las antiguas), solo en `127.0.0.1:8790`. Resuelve los nombres en la tele y rechaza
  siempre loopback, enlace local, multidifusión, reservadas y las IP de la propia tele (su puerto
  hace `exec` como root y su panel está en la IP local); la red de casa, salvo que se active en la
  página del Shard. La `.wgt` usa `ws://127.0.0.1:8790/` por defecto; si el Shard está apagado, la
  app arranca sin red y lo avisa.
- Para desarrollo hay otro proxy en el PC: `npm run wisp` (`scripts/wisp-server.mjs`, wisp-js, ruta
  con token) y `node scripts/build-wgt.mjs --wisp=pc`.
- **Redirección de puertos** (de la red de casa a Linux, Shard 0.2.0): en la página del Shard se
  añaden filas «puerto de la tele → puerto de Linux» (apagadas hasta que se encienden; 8790, 8098 y
  2222 están reservados). El Shard escucha en ese puerto de la tele y avisa a la app por un
  WebSocket de control en `127.0.0.1:8790/fwd` (`forward.js`); la app (`src/port-forward.mjs`) abre
  la conexión dentro de Linux con `vm.connect(puerto)` del SDK (vsock al 127.0.0.1 del guest, con
  semicierre) y mueve los bytes. Solo funciona con la app abierta.

### Teclado y logs

- **Teclado** (`tv/input.mjs`): en el motor web de la tele una tecla puede llegar como keydown,
  keypress y además como `input` del IME; xterm.js escucha los tres y salían dobles, y el espacio
  se perdía. La app intercepta todos esos eventos antes que xterm (fase de captura en `window`),
  traduce cada tecla a lo que manda un terminal (con el keyCode cuando la tecla llega como
  «Unidentified»), usa una sola fuente por pulsación y descarta el `input` que repite lo que ya
  mandó el keydown. xterm.js solo pinta y contesta las consultas del terminal (posición del cursor).
- **Logs**: Tizen no guarda la consola de las apps web (`dlog enable_apps` apagado). La app manda
  sus líneas al Shard por `ws://127.0.0.1:8790/log` y el Shard las escribe en `app.log` en su
  carpeta (`/opt/usr/home/owner/share/vetro-plugins/unkernel-net/app.log`, rota a los 512 KB) y
  enseña las últimas en su página. El ajuste «Diagnóstico de teclado» (apagado por defecto) añade
  una línea por evento de tecla, con lo que se teclea.
- **El loopback en Tizen**: la política de acceso de las apps web no deja que `<access origin="*">`
  llegue a `127.0.0.1`; hay que nombrar cada dirección (Vetro hace lo mismo con la suya). `config.xml`
  declara `ws://` y `http://127.0.0.1:8790`. Además la app prueba la IP de la tele en la red local
  (que sí cubre el comodín); el Shard escucha en todas las interfaces y corta toda conexión que no
  venga de la propia tele.
- **Vetro y las desinstalaciones**: «Keep removed apps removed» (Quick settings → General) quita cada
  10 minutos las apps que alguna vez se quitaron con Vetro, también si se reinstalan; parece que la
  app se cuelga y se desinstala. Hay que pulsar «Allow again» o apagar el interruptor.

### Ajustes

En la app, Amarillo → «Ajustes de Unkernel…» (también desde la pantalla de error, para bajar la
memoria si no arranca): memoria (128–512 MiB), JIT, red, tamaño de letra, tamaño del disco (4, 8 o
16 GiB; solo crece), borrar el disco (se hace al siguiente arranque, con el disco suelto) y la lista
de puertos redirigidos. Se guardan en el `localStorage` de la app por encima de los valores de
`settings.json` y se aplican al reiniciar Linux (`tv/settings.mjs`). La red de casa y los puertos
se configuran en la página del Shard en Vetro.
- **Disco**: `openDataDisk()` del SDK, en IndexedDB, nacido de la plantilla que trae el kernel; solo
  guarda los bloques escritos. Lo cambiado en `/` (paquetes, `/home`) sobrevive entre arranques.
- **Guarda de turnos** (`src/yield-guard.mjs`): con entrada pendiente en la consola, `poll_oneoff`
  del kernel vuelve al instante y las tareas se despiertan entre sí en microtareas; el bucle de
  eventos no llega nunca a la E/S del host y un disco asíncrono se queda esperando para siempre
  (también con JSPI nativo). La guarda devuelve esas respuestas tras una macrotarea si llevan más
  de 8 ms sin turno. La app además retiene las teclas hasta el «Welcome to Alpine».
- **JIT** (`src/jit-async.mjs`): Chrome no deja compilar de forma síncrona más de 4 KB en el hilo
  principal. A esas compilaciones se les da un stub que devuelve el control al intérprete
  (`jl << 8`: nada ejecutado; `jitcore.enter` fija el bloque antes de la llamada) y el módulo real
  se compila con `WebAssembly.compile`; al acabar sustituye al stub si ese mismo stub sigue en la
  ranura de la tabla.

Prueba en el PC: `node test/boot-chromium.mjs --chrome=... --file --path="build/wgt/index.html?autotest"`.

## Estado (2026-12-01, unkernel 0.3.0-261130-3ef745b)

| Prueba | Resultado |
| --- | --- |
| Tests del polyfill y de la transformación | 9 de 9 |
| Transformación del kernel | 12,1 → 15,5 MiB en unos 160 s; `memory.size` encontrado en `_start` |
| Alpine en Node 24 **sin JSPI**, con el polyfill | arranca, ejecuta comandos y se apaga: kernel apagado a 0,489 s (0,453 s con JSPI nativo); 733 suspensiones, 102 fibras, pila guardada máxima 2,6 KB; `MemTotal` 1 MiB menos (el hueco) |
| Sintaxis del SDK web | ES2022, la entiende Chromium 94 |
| Alpine en Chromium 94.0.4606.0 sin interfaz, sin `SharedArrayBuffer` | arranca, ejecuta comandos y se apaga: kernel apagado a 1,454 s, comandos hechos a 1,6 s de abrir la página |
| App de la tele en Chromium 94, por HTTP y desde `file://` | arranca en unos 0,6 s tras compilar, 256 MiB |
| Red por Wisp (Node y Chromium 94) | DHCP, DNS, `wget http://example.com`, `doas apk update` / `apk add htop` |
| Shard `unkernel-net` (ES5, validador de Vetro) | 6 tests: bloqueos (también `localhost` por nombre y la IP propia), eco TCP de 4 MiB con control de flujo, UDP, ciclo de vida; Alpine con red a través de él en Node y en Chromium 94 (la `.wgt` tal cual, `127.0.0.1:8790`) |
| Disco persistente en Chromium 94 | un fichero y `htop` siguen tras apagar y volver a arrancar |
| JIT en Node con el polyfill | `sha256sum` de 16 MiB: 1,98 → 0,28 s (JSPI nativo con JIT: 0,26 s) |
| JIT en Chromium 94 con `jit-async` | 2,69 → 0,49 s, ningún fallo de compilación (sin él, fallan todos los de más de 4 KB) |
| Redirección de puertos | de extremo a extremo en Node (`test/forward-node.mjs`: puerto de la tele → `nc` en Linux, datos en los dos sentidos) y la app en Chromium 94 conectada al control `/fwd` |
| Teclado propio en Chromium 94 | «echo hola mundo   con espacios» tecleado con eventos sintéticos llega una vez y con espacios |
| Tests unitarios | 36 (`npm test`) |
| Alpine en Node 18.18.2 (el motor de servicios de la tele) | arranca y ejecuta comandos en 1,1 s (con `crypto` de `node-compat.mjs`) |
| Servicio de extremo a extremo (Node 24 y Node 18.18.2) | `test/service-node.mjs`: todo lo de arriba; la `.wgt` tal cual (`service/main.js` con Linux en su hilo) arranca en 2,7 s y atiende la reconexión |
| SSH montado por el servicio (Node 24, con red) | `node test/service-node.mjs --net`: con OpenSSH en marcha como lo dejó 0.5.0, el guion instala dropbear (1,7 s), para sshd, conserva la clave de servidor ed25519 y el puerto redirigido contesta `SSH-2.0-dropbear_2026.91`; la clave en `authorized_keys`; apagar y encender el SSH en caliente; `POST /exec` como root y rechazado sin `X-Unkernel` |
| La app en Chromium 94 con el servicio | `npm run chrome:service`: se conecta, ejecuta la prueba y falla si queda más de una conexión (0.4.0 abría una segunda si el servicio tardaba más de 3 s y la salida salía doble; arreglado en 0.4.1, con `test/service-client.test.mjs`) |
| Alpine en la tele (Tizen 9, armv7) | 0.4.1 como servicio: Linux en su hilo del `wrt-service` (Node 18.18.2, arm), arranque en 2,4 s, disco creado en menos de 1 s, ajustes y la redirección 2500→22 aplicados; openssh instalado a mano y `ssh -p 2500 user@192.168.1.21` con clave entra. Tizen lo registra sin «on-boot» ni «auto-restart» (certificado público). 0.5.0 sin probar en la tele |

## Limitaciones actuales

- Una sola CPU: el parche SMP del paquete (`unkernel.kernel.smp.kwpatch`) se aplica sobre los bytes
  originales, así que se quita.
- El JIT es seguro con Asyncify porque el código compilado nunca está en la pila al suspender: los
  fallos de página vuelven al intérprete y las tareas solo se suspenden desde el planificador.
- La red necesita Vetro (con root) y el Shard `unkernel-net` encendido. Sin probar todavía en la
  tele: que una app web de Tizen pueda abrir un WebSocket a `127.0.0.1`.
- Sin snapshots probados.
- `checkSupport()` del SDK sigue diciendo que no hay JSPI, porque su módulo de prueba no está
  transformado. `createKernel()` solo mira que existan `Suspending` y `promising`.

## Licencias

El código de este repositorio es MIT. El kernel de unkernel es GPL-2.0 y su SDK MIT: si se reparte
el `.wasm` transformado, hay que ofrecer también su código fuente.
