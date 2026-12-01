'use strict';
// A small Wisp v1 server (https://github.com/MercuryWorkshop/wisp-protocol) for the Unkernel TV
// app: the guest Linux's TCP and UDP leave the TV through here. WebSocket and Wisp are written
// out with Node's own modules, in plain ES5: Vetro runs Shards on the TV's Node (4.4 on old TVs).
//
// Destinations are resolved here (IPv4 only) and checked after resolving, so a name cannot point
// the guest at the TV itself: loopback, link-local, multicast and reserved addresses are always
// refused (the TV's 127.0.0.1 has Vetro's root /exec), private ones unless allowLan.

var http = require('http');
var net = require('net');
var dgram = require('dgram');
var dns = require('dns');
var crypto = require('crypto');
var os = require('os');

var GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
var BUFFER_PACKETS = 128; // credit given to the client per TCP stream
var MAX_MESSAGE = 1 << 20; // largest WebSocket message accepted
var MAX_STREAMS = 512; // per connection
var MAX_CONNECTIONS = 8;
var CONNECT_TIMEOUT_MS = 15000;
var UDP_IDLE_MS = 120000;
var WS_HIGH_WATER = 4 << 20; // pause TCP reads while this much waits for the client

var CONNECT = 1, DATA = 2, CONTINUE = 3, CLOSE = 4;
var TCP = 1, UDP = 2;
var R_VOLUNTARY = 2, R_NETWORK = 3, R_INVALID = 65, R_UNREACHABLE = 66, R_TIMEOUT = 67, R_REFUSED = 68, R_BLOCKED = 72;

function alloc(n) {
    if (Buffer.alloc) return Buffer.alloc(n);
    var b = new Buffer(n);
    b.fill(0);
    return b;
}
function bytes(s, enc) {
    return Buffer.from && Buffer.from !== Uint8Array.from ? Buffer.from(s, enc) : new Buffer(s, enc);
}

// ---- addresses ----------------------------------------------------------------------------

function ipv4(s) {
    var m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
    if (!m) return null;
    var n = 0;
    for (var i = 1; i <= 4; i++) {
        var p = +m[i];
        if (p > 255) return null;
        n = n * 256 + p;
    }
    return n;
}
function inRange(n, base, bits) {
    var size = Math.pow(2, 32 - bits);
    return n >= base && n < base + size;
}
var ALWAYS = [['0.0.0.0', 8], ['127.0.0.0', 8], ['169.254.0.0', 16], ['224.0.0.0', 4], ['240.0.0.0', 4]];
var PRIVATE = [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10]];
/** The TV's own IPv4 addresses (its LAN address reaches Vetro's dashboard as well). */
function ownAddresses() {
    var out = {}, ifs = os.networkInterfaces();
    for (var name in ifs) {
        var list = ifs[name] || [];
        for (var i = 0; i < list.length; i++) if (list[i].family === 'IPv4' || list[i].family === 4) out[list[i].address] = true;
    }
    return out;
}
/**
 * Whether a connection comes from the TV itself (loopback or one of its own addresses). The
 * Unkernel app may reach the Shard on the TV's LAN address (Tizen's access policy can refuse
 * 127.0.0.1 to a web app): anything else on the network is cut at once.
 */
function fromThisTv(remote, own) {
    var a = String(remote || '').replace(/^::ffff:/, '');
    return a === '127.0.0.1' || a === '::1' || !!(own && own[a]);
}
/** Why an IPv4 address may not be reached, or null. own: the TV's addresses, never reachable. */
function refused(ip, allowLan, own) {
    var n = ipv4(ip);
    if (n === null) return 'not IPv4';
    var i;
    for (i = 0; i < ALWAYS.length; i++) if (inRange(n, ipv4(ALWAYS[i][0]), ALWAYS[i][1])) return 'reserved';
    if (own && own[ip]) return 'this TV';
    if (!allowLan) for (i = 0; i < PRIVATE.length; i++) if (inRange(n, ipv4(PRIVATE[i][0]), PRIVATE[i][1])) return 'private';
    return null;
}
function resolve(host, cb) {
    if (ipv4(host) !== null) return setImmediate(function () { cb(null, host); });
    if (!/^[A-Za-z0-9.-]{1,253}$/.test(host)) return setImmediate(function () { cb(new Error('bad host name')); });
    dns.lookup(host, 4, function (err, address) { cb(err, address); });
}
function reasonOf(err) {
    var c = err && err.code;
    if (c === 'ECONNREFUSED') return R_REFUSED;
    if (c === 'ETIMEDOUT') return R_TIMEOUT;
    if (c === 'EHOSTUNREACH' || c === 'ENETUNREACH' || c === 'ENOTFOUND' || c === 'EAI_AGAIN') return R_UNREACHABLE;
    return R_NETWORK;
}

// ---- WebSocket (RFC 6455, server side, binary messages) -------------------------------------

function WebSocketConn(socket, head, handlers) {
    this.socket = socket;
    this.handlers = handlers;
    this.buf = head && head.length ? head : alloc(0);
    this.parts = [];
    this.partsLen = 0;
    this.closed = false;
    var self = this;
    socket.setNoDelay(true);
    socket.on('data', function (d) {
        self.buf = self.buf.length ? Buffer.concat([self.buf, d]) : d;
        self.parse();
    });
    socket.on('drain', function () { if (self.handlers.drain) self.handlers.drain(); });
    socket.on('close', function () { self.finish(); });
    socket.on('error', function () { self.finish(); });
    if (this.buf.length) setImmediate(function () { self.parse(); });
}
WebSocketConn.prototype.finish = function () {
    if (this.closed) return;
    this.closed = true;
    this.handlers.close();
};
WebSocketConn.prototype.parse = function () {
    while (!this.closed && this.buf.length >= 2) {
        var b0 = this.buf[0], b1 = this.buf[1];
        var fin = (b0 & 0x80) !== 0, op = b0 & 0x0f, masked = (b1 & 0x80) !== 0;
        var len = b1 & 0x7f, at = 2;
        if (len === 126) {
            if (this.buf.length < 4) return;
            len = this.buf.readUInt16BE(2);
            at = 4;
        } else if (len === 127) {
            if (this.buf.length < 10) return;
            if (this.buf.readUInt32BE(2) !== 0) return this.fail(1009);
            len = this.buf.readUInt32BE(6);
            at = 10;
        }
        if (!masked) return this.fail(1002);
        if (len > MAX_MESSAGE) return this.fail(1009);
        if (this.buf.length < at + 4 + len) return;
        var mask = this.buf.slice(at, at + 4);
        var data = this.buf.slice(at + 4, at + 4 + len);
        for (var i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
        this.buf = this.buf.slice(at + 4 + len);
        if (op === 0x8) {
            this.send(bytes([0x03, 0xe8]), 0x8);
            this.socket.end();
            return this.finish();
        }
        if (op === 0x9) {
            this.send(data, 0xa);
            continue;
        }
        if (op === 0xa) continue;
        if (op !== 0x0 && op !== 0x1 && op !== 0x2) return this.fail(1002);
        this.parts.push(data);
        this.partsLen += data.length;
        if (this.partsLen > MAX_MESSAGE) return this.fail(1009);
        if (!fin) continue;
        var msg = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts, this.partsLen);
        this.parts = [];
        this.partsLen = 0;
        this.handlers.message(msg);
    }
};
WebSocketConn.prototype.send = function (payload, op) {
    if (this.closed) return false;
    var n = payload.length, head;
    if (n < 126) {
        head = alloc(2);
        head[1] = n;
    } else if (n < 65536) {
        head = alloc(4);
        head[1] = 126;
        head.writeUInt16BE(n, 2);
    } else {
        head = alloc(10);
        head[1] = 127;
        head.writeUInt32BE(n, 6);
    }
    head[0] = 0x80 | (op || 0x2);
    this.socket.write(head);
    return this.socket.write(payload);
};
WebSocketConn.prototype.fail = function (code) {
    var b = alloc(2);
    b.writeUInt16BE(code, 0);
    this.send(b, 0x8);
    this.socket.end();
    this.finish();
};
WebSocketConn.prototype.backlog = function () {
    return this.socket.bufferSize || 0;
};

function acceptKey(key) {
    return crypto.createHash('sha1').update(key + GUID).digest('base64');
}

// ---- Wisp ---------------------------------------------------------------------------------

function packet(type, id, payload) {
    var p = alloc(5 + (payload ? payload.length : 0));
    p[0] = type;
    p.writeUInt32LE(id, 1);
    if (payload) payload.copy(p, 5);
    return p;
}
function continuePacket(id, credit) {
    var b = alloc(4);
    b.writeUInt32LE(credit, 0);
    return packet(CONTINUE, id, b);
}
function closePacket(id, reason) {
    return packet(CLOSE, id, bytes([reason]));
}

function Session(ws, server) {
    this.ws = ws;
    this.server = server;
    this.streams = {};
    this.count = 0;
}
Session.prototype.send = function (p) {
    var ok = this.ws.send(p);
    if (this.ws.backlog() > WS_HIGH_WATER) this.pauseAll();
    return ok;
};
Session.prototype.pauseAll = function () {
    for (var id in this.streams) {
        var st = this.streams[id];
        if (st.sock && st.type === TCP && !st.paused) {
            st.paused = true;
            st.sock.pause();
        }
    }
};
Session.prototype.resumeAll = function () {
    if (this.ws.backlog() > WS_HIGH_WATER / 2) return;
    for (var id in this.streams) {
        var st = this.streams[id];
        if (st.paused) {
            st.paused = false;
            st.sock.resume();
        }
    }
};
Session.prototype.end = function (id, reason, quiet) {
    var st = this.streams[id];
    if (!st) return;
    delete this.streams[id];
    this.count--;
    this.server.stats.open--;
    if (st.timer) clearTimeout(st.timer);
    if (st.sock) {
        try {
            if (st.type === TCP) st.sock.destroy();
            else st.sock.close();
        } catch (e) {}
    }
    if (!quiet) this.send(closePacket(id, reason));
};
Session.prototype.closeAll = function () {
    for (var id in this.streams) this.end(+id, R_VOLUNTARY, true);
};
Session.prototype.onMessage = function (m) {
    if (m.length < 5) return;
    var type = m[0], id = m.readUInt32LE(1), payload = m.slice(5);
    if (type === CONNECT) return this.connect(id, payload);
    var st = this.streams[id];
    if (!st) return;
    if (type === DATA) return this.data(id, st, payload);
    if (type === CLOSE) return this.end(id, R_VOLUNTARY, true);
};
Session.prototype.connect = function (id, p) {
    var self = this, server = this.server;
    if (this.streams[id] || p.length < 4) return this.send(closePacket(id, R_INVALID));
    if (this.count >= MAX_STREAMS) return this.send(closePacket(id, R_BLOCKED));
    var type = p[0], port = p.readUInt16LE(1), host = p.slice(3).toString('utf8');
    if ((type !== TCP && type !== UDP) || port === 0) return this.send(closePacket(id, R_INVALID));
    var st = { type: type, sock: null, queue: [], received: 0, waitDrain: false, paused: false, timer: null, peer: null };
    this.streams[id] = st;
    this.count++;
    server.stats.open++;
    server.stats.total++;
    resolve(host, function (err, ip) {
        if (self.streams[id] !== st) return;
        if (err) return self.end(id, reasonOf(err));
        var why = server.refuse(ip);
        if (why) {
            server.stats.blocked++;
            server.log('blocked ' + host + ':' + port + ' (' + ip + ', ' + why + ')');
            return self.end(id, R_BLOCKED);
        }
        if (type === TCP) self.openTcp(id, st, ip, port);
        else self.openUdp(id, st, ip, port);
    });
};
Session.prototype.openTcp = function (id, st, ip, port) {
    var self = this, server = this.server;
    var sock = net.connect({ host: ip, port: port });
    st.sock = sock;
    sock.setNoDelay(true);
    st.timer = setTimeout(function () { self.end(id, R_TIMEOUT); }, CONNECT_TIMEOUT_MS);
    sock.on('connect', function () {
        clearTimeout(st.timer);
        st.timer = null;
    });
    sock.on('data', function (d) {
        server.stats.bytesIn += d.length;
        for (var o = 0; o < d.length; o += 65536) self.send(packet(DATA, id, d.slice(o, Math.min(d.length, o + 65536))));
    });
    sock.on('drain', function () {
        if (st.waitDrain && self.streams[id] === st) {
            st.waitDrain = false;
            st.received = 0;
            self.send(continuePacket(id, BUFFER_PACKETS));
        }
    });
    sock.on('end', function () { if (self.streams[id] === st) self.end(id, R_VOLUNTARY); });
    sock.on('close', function () { if (self.streams[id] === st) self.end(id, R_VOLUNTARY); });
    sock.on('error', function (e) { if (self.streams[id] === st) self.end(id, reasonOf(e)); });
    var q = st.queue;
    st.queue = null;
    for (var i = 0; i < q.length; i++) this.data(id, st, q[i]);
};
Session.prototype.openUdp = function (id, st, ip, port) {
    var self = this, server = this.server;
    var sock = dgram.createSocket('udp4');
    st.sock = sock;
    st.peer = { ip: ip, port: port };
    var idle = function () {
        if (st.timer) clearTimeout(st.timer);
        st.timer = setTimeout(function () { self.end(id, R_VOLUNTARY); }, UDP_IDLE_MS);
    };
    idle();
    sock.on('message', function (msg, rinfo) {
        if (rinfo.address !== ip || rinfo.port !== port) return;
        server.stats.bytesIn += msg.length;
        idle();
        self.send(packet(DATA, id, msg));
    });
    sock.on('error', function (e) { if (self.streams[id] === st) self.end(id, reasonOf(e)); });
    st.idle = idle;
    var q = st.queue;
    st.queue = null;
    for (var i = 0; i < q.length; i++) this.data(id, st, q[i]);
};
Session.prototype.data = function (id, st, payload) {
    if (st.queue) {
        st.queue.push(bytes(payload));
        return;
    }
    this.server.stats.bytesOut += payload.length;
    if (st.type === UDP) {
        st.idle();
        st.sock.send(payload, 0, payload.length, st.peer.port, st.peer.ip);
        return;
    }
    var ok = st.sock.write(bytes(payload));
    st.received++;
    if (st.received >= BUFFER_PACKETS / 2) {
        if (ok) {
            st.received = 0;
            this.send(continuePacket(id, BUFFER_PACKETS));
        } else st.waitDrain = true;
    }
};

/**
 * opts: allowLan (reach private addresses), path (only upgrades whose URL starts with it,
 * default "/"), log(line), forward (a forward.js hub: upgrades on /fwd are the app's control
 * connection), appLog(line) (upgrades on /log carry the app's log lines), localOnly (accept
 * connections from the TV itself only, for a server listening on every interface), refuse(ip)
 * (tests only: replaces the address filter; the Shard never passes it).
 * Returns { listen(port, host, cb), close(cb), stats, allowLan }.
 */
function createServer(opts) {
    opts = opts || {};
    var sessions = [];
    var server = {
        allowLan: !!opts.allowLan,
        stats: { connections: 0, open: 0, total: 0, blocked: 0, bytesIn: 0, bytesOut: 0 },
        log: opts.log || function () {},
        http: null
    };
    // The TV's own addresses, read again every minute (DHCP may change them).
    var own = ownAddresses(), ownAt = Date.now();
    server.refuse = opts.refuse || function (ip) {
        if (Date.now() - ownAt > 60000) {
            own = ownAddresses();
            ownAt = Date.now();
        }
        return refused(ip, server.allowLan, own);
    };
    var path = opts.path || '/';
    var httpServer = http.createServer(function (req, res) {
        res.writeHead(426, { 'content-type': 'text/plain' });
        res.end('Unkernel network: a Wisp proxy for the Unkernel app; WebSocket only.\n');
    });
    if (opts.localOnly) {
        httpServer.on('connection', function (sock) {
            if (Date.now() - ownAt > 60000) {
                own = ownAddresses();
                ownAt = Date.now();
            }
            if (!fromThisTv(sock.remoteAddress, own)) {
                server.stats.foreign = (server.stats.foreign || 0) + 1;
                sock.destroy();
            }
        });
    }
    httpServer.on('upgrade', function (req, socket, head) {
        var key = req.headers['sec-websocket-key'];
        var isWs = !!key && String(req.headers.upgrade).toLowerCase() === 'websocket';
        var noop = function () {};
        if (isWs && opts.forward && req.url.indexOf('/fwd') === 0) {
            socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acceptKey(key) + '\r\n\r\n');
            opts.forward.attach(new WebSocketConn(socket, head, { message: noop, drain: noop, close: noop }));
            return;
        }
        // /log: the app's log lines (Tizen keeps no console of web apps), one per text message.
        if (isWs && opts.appLog && req.url.indexOf('/log') === 0) {
            socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acceptKey(key) + '\r\n\r\n');
            new WebSocketConn(socket, head, {
                message: function (m) { opts.appLog(m.toString('utf8').slice(0, 4096)); },
                drain: noop,
                close: noop
            });
            return;
        }
        if (!isWs || req.url.indexOf(path) !== 0 || sessions.length >= MAX_CONNECTIONS) {
            socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
            return;
        }
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acceptKey(key) + '\r\n\r\n');
        var session = null;
        var ws = new WebSocketConn(socket, head, {
            message: function (m) { session.onMessage(m); },
            drain: function () { session.resumeAll(); },
            close: function () {
                session.closeAll();
                var i = sessions.indexOf(session);
                if (i >= 0) sessions.splice(i, 1);
                server.stats.connections = sessions.length;
            }
        });
        session = new Session(ws, server);
        sessions.push(session);
        server.stats.connections = sessions.length;
        ws.send(continuePacket(0, BUFFER_PACKETS));
    });
    server.http = httpServer;
    server.listen = function (port, host, cb) {
        httpServer.once('error', function (e) { if (cb) cb(e); cb = null; });
        httpServer.listen(port, host, function () { if (cb) cb(null); cb = null; });
    };
    server.close = function (cb) {
        for (var i = sessions.length - 1; i >= 0; i--) {
            sessions[i].closeAll();
            try { sessions[i].ws.socket.destroy(); } catch (e) {}
        }
        sessions = [];
        server.stats.connections = 0;
        httpServer.close(function () { if (cb) cb(); });
    };
    return server;
}

module.exports = { createServer: createServer, refused: refused, ownAddresses: ownAddresses, fromThisTv: fromThisTv, WebSocketConn: WebSocketConn, acceptKey: acceptKey };
