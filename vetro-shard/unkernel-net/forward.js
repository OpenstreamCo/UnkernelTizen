'use strict';
// Port forwarding into the guest Linux: a TCP port of the TV (on the home network) leads to a
// port of the guest's 127.0.0.1. The Shard accepts the connection and hands it to the Unkernel
// app over a control WebSocket (ws://127.0.0.1:<port>/fwd, loopback only); the app opens it in the
// guest with the SDK's vm.connect() (vsock, no guest network needed). Plain ES5.
//
// Control messages, binary, [type u8][id u32 LE][payload]:
//   Shard -> app  OPEN    1  payload: guest port u16 LE
//   app -> Shard  ACCEPT  2  the guest connection is open
//   both ways     DATA    3  bytes
//   both ways     END     5  no more bytes this way (half-close)
//   both ways     CLOSE   4  gone (payload: optional reason text)
//   Shard -> app  INFO    6  id 0, payload: JSON { forwards: [...] }

var net = require('net');

var OPEN = 1, ACCEPT = 2, DATA = 3, CLOSE = 4, END = 5, INFO = 6;
var WS_HIGH_WATER = 4 << 20;
var MAX_CONNS = 64;
var ACCEPT_TIMEOUT_MS = 15000;

function alloc(n) {
    if (Buffer.alloc) return Buffer.alloc(n);
    var b = new Buffer(n);
    b.fill(0);
    return b;
}
function bytes(s, enc) {
    return Buffer.from && Buffer.from !== Uint8Array.from ? Buffer.from(s, enc) : new Buffer(s, enc);
}
function msg(type, id, payload) {
    var p = alloc(5 + (payload ? payload.length : 0));
    p[0] = type;
    p.writeUInt32LE(id, 1);
    if (payload) payload.copy(p, 5);
    return p;
}

/** A forward is { name, tvPort, guestPort, on }; valid() says why one is not usable, or null. */
var RESERVED = { 8790: true, 8098: true, 2222: true };
function valid(f) {
    if (!f || typeof f !== 'object') return 'not a forward';
    if (!(f.tvPort >= 1024 && f.tvPort <= 65535 && f.tvPort % 1 === 0)) return 'TV port must be 1024-65535';
    if (RESERVED[f.tvPort]) return 'TV port ' + f.tvPort + ' is taken by Vetro or this Shard';
    if (!(f.guestPort >= 1 && f.guestPort <= 65535 && f.guestPort % 1 === 0)) return 'Linux port must be 1-65535';
    return null;
}

/**
 * opts: log(line), bind (address the forward ports listen on, default 0.0.0.0).
 * Returns { attach(ws), configure(forwards), close(), state() }.
 */
function createHub(opts) {
    opts = opts || {};
    var log = opts.log || function () {};
    var bind = opts.bind || '0.0.0.0';
    var app = null; // the app's control WebSocket
    var listeners = {}; // tvPort -> { server, forward, error }
    var conns = {};
    var nextId = 1;
    var forwards = [];
    var stats = { accepted: 0, refused: 0, active: 0 };

    function send(p) {
        if (!app) return false;
        var ok = app.send(p);
        if (app.backlog() > WS_HIGH_WATER) pauseAll();
        return ok;
    }
    function pauseAll() {
        for (var id in conns) if (!conns[id].paused && conns[id].accepted) {
            conns[id].paused = true;
            conns[id].sock.pause();
        }
    }
    function resumeAll() {
        if (app && app.backlog() > WS_HIGH_WATER / 2) return;
        for (var id in conns) if (conns[id].paused) {
            conns[id].paused = false;
            conns[id].sock.resume();
        }
    }
    function drop(id, tellApp, why) {
        var c = conns[id];
        if (!c) return;
        delete conns[id];
        stats.active--;
        if (c.timer) clearTimeout(c.timer);
        try { c.sock.destroy(); } catch (e) {}
        if (tellApp) send(msg(CLOSE, id, why ? bytes(why) : null));
    }
    function info() {
        var list = [];
        for (var i = 0; i < forwards.length; i++) {
            var f = forwards[i], l = listeners[f.tvPort];
            list.push({ name: f.name || '', tvPort: f.tvPort, guestPort: f.guestPort, on: !!f.on, listening: !!(l && l.listening), error: l ? l.error || '' : '' });
        }
        return list;
    }
    function sendInfo() {
        send(msg(INFO, 0, bytes(JSON.stringify({ forwards: info() }))));
    }

    function onLanConnection(forward, sock) {
        if (!app) {
            stats.refused++;
            sock.destroy();
            return;
        }
        var n = 0;
        for (var k in conns) n++;
        if (n >= MAX_CONNS) {
            stats.refused++;
            sock.destroy();
            return;
        }
        var id = nextId++;
        if (nextId > 0xffffffff) nextId = 1;
        var c = { sock: sock, accepted: false, paused: false, timer: null };
        conns[id] = c;
        stats.active++;
        sock.setNoDelay(true);
        sock.pause();
        c.timer = setTimeout(function () { drop(id, true, 'timeout'); }, ACCEPT_TIMEOUT_MS);
        sock.on('data', function (d) {
            for (var o = 0; o < d.length; o += 65536) send(msg(DATA, id, d.slice(o, Math.min(d.length, o + 65536))));
        });
        sock.on('end', function () { if (conns[id] === c) send(msg(END, id)); });
        sock.on('close', function () { if (conns[id] === c) drop(id, true); });
        sock.on('error', function () { if (conns[id] === c) drop(id, true); });
        var port = alloc(2);
        port.writeUInt16LE(forward.guestPort, 0);
        send(msg(OPEN, id, port));
    }

    function onAppMessage(m) {
        if (m.length < 5) return;
        var type = m[0], id = m.readUInt32LE(1), c = conns[id];
        if (!c) return;
        if (type === ACCEPT) {
            if (c.timer) clearTimeout(c.timer);
            c.timer = null;
            c.accepted = true;
            stats.accepted++;
            c.sock.resume();
        } else if (type === DATA) {
            c.sock.write(bytes(m.slice(5)));
        } else if (type === END) {
            c.sock.end();
        } else if (type === CLOSE) {
            if (!c.accepted) stats.refused++;
            drop(id, false);
        }
    }

    function listen(f) {
        var l = { server: null, forward: f, listening: false, error: '' };
        listeners[f.tvPort] = l;
        var server = net.createServer({ allowHalfOpen: true }, function (sock) { onLanConnection(f, sock); });
        l.server = server;
        server.on('error', function (e) {
            l.error = e.code === 'EADDRINUSE' ? 'port in use' : e.message;
            l.listening = false;
            log('forward ' + f.tvPort + ': ' + l.error);
            sendInfo();
        });
        server.listen(f.tvPort, bind, function () {
            l.listening = true;
            log('forward TV:' + f.tvPort + ' -> Linux:' + f.guestPort + (f.name ? ' (' + f.name + ')' : ''));
            sendInfo();
        });
    }
    function unlisten(port) {
        var l = listeners[port];
        if (!l) return;
        delete listeners[port];
        try { l.server.close(); } catch (e) {}
    }

    return {
        attach: function (ws) {
            if (app) {
                try { app.socket.destroy(); } catch (e) {}
            }
            app = ws;
            ws.handlers.message = onAppMessage;
            ws.handlers.drain = resumeAll;
            ws.handlers.close = function () {
                if (app !== ws) return;
                app = null;
                for (var id in conns) drop(+id, false);
                log('app disconnected');
            };
            log('app connected');
            sendInfo();
        },
        configure: function (list) {
            var clean = [], seen = {};
            for (var i = 0; i < (list || []).length; i++) {
                var f = list[i];
                if (valid(f) || seen[f.tvPort]) continue;
                seen[f.tvPort] = true;
                clean.push({ name: String(f.name || '').slice(0, 32), tvPort: f.tvPort, guestPort: f.guestPort, on: !!f.on });
            }
            forwards = clean;
            var want = {};
            for (i = 0; i < clean.length; i++) if (clean[i].on) want[clean[i].tvPort] = clean[i];
            for (var port in listeners) {
                var w = want[port], l = listeners[port];
                if (!w || w.guestPort !== l.forward.guestPort) unlisten(port);
            }
            for (port in want) if (!listeners[port]) listen(want[port]);
            sendInfo();
        },
        close: function () {
            for (var port in listeners) unlisten(port);
            for (var id in conns) drop(+id, false);
            if (app) try { app.socket.destroy(); } catch (e) {}
            app = null;
        },
        state: function () {
            return { appConnected: !!app, forwards: info(), stats: stats };
        }
    };
}

module.exports = { createHub: createHub, valid: valid };
