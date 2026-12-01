'use strict';
// Unkernel network: the network of the Unkernel TV app (Linux on WebAssembly), on the TV itself.
// - A Wisp proxy on 127.0.0.1 that carries the guest's TCP and UDP (wisp.js).
// - Port forwarding from the home network into the guest (forward.js), off until a port is added.
// Settings live in the Shard's config.json and are edited on its page. Plain ES5 (Shards API 1).

var fs = require('fs');
var path = require('path');
var wisp = require('./wisp.js');
var forward = require('./forward.js');

var DEFAULT_PORT = 8790;
var APP_LOG_MAX = 512 * 1024;

module.exports = function (ctx) {
    var server = null;
    var hub = null;
    var state = 'stopped';
    var lastError = '';
    var logLines = [];

    function log(m) {
        logLines.push(new Date().toISOString().slice(11, 19) + ' ' + m);
        if (logLines.length > 100) logLines.shift();
    }

    // The Unkernel app's own log (it arrives on /log): app.log in this Shard's folder, rotated to
    // app.log.1 past 512 KB, and the last lines in memory for the page.
    var appLines = [];
    var appLogFile = path.join(ctx.dir || '.', 'app.log');
    function appLog(line) {
        var l = new Date().toISOString().slice(0, 19).replace('T', ' ') + ' ' + String(line).replace(/[\r\n]+/g, ' ');
        appLines.push(l);
        if (appLines.length > 200) appLines.shift();
        try {
            var st = null;
            try { st = fs.statSync(appLogFile); } catch (e) {}
            if (st && st.size > APP_LOG_MAX) fs.renameSync(appLogFile, appLogFile + '.1');
            fs.appendFileSync(appLogFile, l + '\n');
        } catch (e) {}
    }
    function cfg() {
        var c = ctx.config.get() || {};
        var port = +c.port;
        return {
            port: port > 1023 && port < 65536 ? port : DEFAULT_PORT,
            allowLan: !!c.allowLan,
            forwards: Array.isArray(c.forwards) ? c.forwards : []
        };
    }
    function json(res, code, body) {
        res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
    }
    function snapshot() {
        var c = cfg();
        var h = hub ? hub.state() : { appConnected: false, forwards: [], stats: null };
        return {
            state: state,
            error: lastError,
            url: 'ws://127.0.0.1:' + c.port + '/',
            allowLan: c.allowLan,
            stats: server ? server.stats : null,
            appConnected: h.appConnected,
            forwards: hub ? h.forwards : c.forwards,
            forwardStats: h.stats,
            log: logLines.slice(-30),
            appLog: appLines.slice(-40)
        };
    }

    function startServer() {
        var c = cfg();
        hub = forward.createHub({ log: log });
        // Every interface, but only connections from the TV itself are kept (localOnly): Tizen's
        // access policy may refuse 127.0.0.1 to the Unkernel app, which then uses the TV's LAN address.
        server = wisp.createServer({ allowLan: c.allowLan, log: log, forward: hub, appLog: appLog, localOnly: true });
        state = 'starting';
        server.listen(c.port, '0.0.0.0', function (e) {
            if (e) {
                state = 'error';
                lastError = e.message;
                log('listen: ' + e.message);
                hub.close();
                hub = null;
                server = null;
                return;
            }
            state = 'running';
            lastError = '';
            log('listening on port ' + c.port + ' for this TV only' + (c.allowLan ? ' (home network allowed)' : ''));
            hub.configure(c.forwards);
        });
    }
    function stopServer() {
        if (hub) hub.close();
        hub = null;
        if (!server) return;
        var s = server;
        server = null;
        state = 'stopped';
        s.close();
    }

    var PAGE = '<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark">' +
        '<style>body{font:15px system-ui;margin:20px;max-width:760px}table{border-collapse:collapse;width:100%}' +
        'td,th{padding:6px 8px;border-bottom:1px solid #8884;text-align:left}input[type=number]{width:90px}' +
        'input[type=text]{width:140px}.dim{opacity:.7}.bad{color:#d33}button{padding:4px 10px}</style>' +
        '<h2 style="margin:0 0 4px">Unkernel network</h2>' +
        '<p class="dim" style="margin:0 0 16px">Network for the Unkernel app (Linux on WebAssembly), on the TV. Only the TV itself can use the proxy: connections from other devices are cut.</p>' +
        '<p>Proxy: <b id="state">…</b> · <code id="url"></code> · app: <b id="app">…</b></p>' +
        '<h3>Linux to the network</h3>' +
        '<p><label><input type="checkbox" id="lan"> Let Linux reach devices on the home network</label><br>' +
        '<small class="dim">Off: internet only. The TV itself is never reachable from Linux.</small></p>' +
        '<h3>Home network to Linux (port forwarding)</h3>' +
        '<p class="dim">A port of the TV leads to a port of Linux (its 127.0.0.1). Anyone on the home network can then reach that service: turn on only what you need. Works while the Unkernel app is open.</p>' +
        '<table><thead><tr><th>Name</th><th>TV port</th><th>Linux port</th><th>On</th><th>State</th><th></th></tr></thead><tbody id="fw"></tbody>' +
        '<tfoot><tr><td><input type="text" id="nName" placeholder="ssh"></td><td><input type="number" id="nTv" placeholder="2223" min="1024" max="65535"></td>' +
        '<td><input type="number" id="nGuest" placeholder="22" min="1" max="65535"></td><td></td><td></td><td><button id="add">Add</button></td></tr></tfoot></table>' +
        '<p id="err" class="bad"></p>' +
        '<p id="stats" class="dim" style="font-variant-numeric:tabular-nums"></p>' +
        '<h3>Log</h3><pre id="log" class="dim" style="font-size:12px;white-space:pre-wrap"></pre>' +
        '<h3>Unkernel app log</h3><pre id="applog" class="dim" style="font-size:12px;white-space:pre-wrap"></pre><script>' +
        'var cur=[];function $(i){return document.getElementById(i)}' +
        'function fmt(n){return n>1048576?(n/1048576).toFixed(1)+" MiB":n>1024?(n/1024).toFixed(0)+" KiB":n+" B"}' +
        'function esc(s){return String(s).replace(/[&<>"]/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;"}[c]})}' +
        'function show(d){$("state").textContent=d.state+(d.error?" ("+d.error+")":"");$("url").textContent=d.url;' +
        '$("app").textContent=d.appConnected?"connected":"not open";$("lan").checked=d.allowLan;cur=d.forwards||[];' +
        'var h="";cur.forEach(function(f,i){h+="<tr><td>"+esc(f.name||"")+"</td><td>"+f.tvPort+"</td><td>"+f.guestPort+"</td>"+' +
        '"<td><input type=checkbox data-i="+i+" class=on"+(f.on?" checked":"")+"></td><td>"+(f.on?(f.listening?"listening":esc(f.error||"…")):"off")+"</td>"+' +
        '"<td><button data-i="+i+" class=del>Remove</button></td></tr>"});$("fw").innerHTML=h||"<tr><td colspan=6 class=dim>No ports forwarded.</td></tr>";' +
        'Array.prototype.forEach.call(document.querySelectorAll(".on"),function(b){b.onchange=function(){var l=cur.slice();l[+b.dataset.i]=Object.assign({},l[+b.dataset.i],{on:b.checked});save({forwards:l})}});' +
        'Array.prototype.forEach.call(document.querySelectorAll(".del"),function(b){b.onclick=function(){var l=cur.slice();l.splice(+b.dataset.i,1);save({forwards:l})}});' +
        'var s=d.stats,f=d.forwardStats;$("stats").textContent=(s?("Proxy: connections "+s.connections+" · open streams "+s.open+" · blocked "+s.blocked+" · refused devices "+(s.foreign||0)+" · in "+fmt(s.bytesIn)+" · out "+fmt(s.bytesOut)):"")+(f?(" · forwarded: active "+f.active+", accepted "+f.accepted+", refused "+f.refused):"");' +
        '$("log").textContent=(d.log||[]).join("\\n");$("applog").textContent=(d.appLog||[]).join("\\n")}' +
        'function get(){fetch("state").then(function(r){return r.json()}).then(show)}' +
        'function save(o){$("err").textContent="";fetch("config",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(o)}).then(function(r){return r.json()}).then(function(d){if(d.error)$("err").textContent=d.error;else show(d)})}' +
        '$("lan").onchange=function(e){save({allowLan:e.target.checked})};' +
        '$("add").onclick=function(){var f={name:$("nName").value.trim(),tvPort:+$("nTv").value,guestPort:+$("nGuest").value,on:true};save({forwards:cur.concat([f])});$("nName").value="";$("nTv").value="";$("nGuest").value=""};' +
        'get();setInterval(get,3000);</script>';

    return {
        start: function () { startServer(); },
        stop: function () { stopServer(); },
        status: function () {
            var s = server && server.stats, h = hub && hub.state();
            var on = 0;
            if (h) for (var i = 0; i < h.forwards.length; i++) if (h.forwards[i].listening) on++;
            return { state: state, error: lastError || undefined, open: s ? s.open : 0, blocked: s ? s.blocked : 0, forwards: on, app: h ? h.appConnected : false };
        },
        route: function (req, res, sub) {
            if (sub === 'ui' && req.method === 'GET') {
                res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
                res.end(PAGE);
                return true;
            }
            if (sub === 'state' && req.method === 'GET') {
                json(res, 200, snapshot());
                return true;
            }
            if (sub === 'config' && req.method === 'POST') {
                var body = '';
                req.on('data', function (d) { body += d; if (body.length > 16384) req.destroy(); });
                req.on('end', function () {
                    var c = ctx.config.get() || {};
                    var v;
                    try {
                        v = JSON.parse(body || '{}');
                    } catch (e) {
                        return json(res, 400, { error: 'bad JSON' });
                    }
                    if (typeof v.allowLan === 'boolean') c.allowLan = v.allowLan;
                    if (Array.isArray(v.forwards)) {
                        var seen = {};
                        for (var i = 0; i < v.forwards.length; i++) {
                            var f = v.forwards[i];
                            var why = forward.valid(f);
                            if (!why && seen[f.tvPort]) why = 'TV port ' + f.tvPort + ' is used twice';
                            if (why) return json(res, 400, { error: why });
                            seen[f.tvPort] = true;
                        }
                        c.forwards = v.forwards.map(function (f) {
                            return { name: String(f.name || '').slice(0, 32), tvPort: f.tvPort, guestPort: f.guestPort, on: !!f.on };
                        });
                    }
                    try {
                        ctx.config.set(c);
                    } catch (e) {
                        return json(res, 500, { error: 'not saved: ' + e.message });
                    }
                    if (server) server.allowLan = !!c.allowLan;
                    if (hub) hub.configure(c.forwards || []);
                    log('settings saved');
                    json(res, 200, snapshot());
                });
                return true;
            }
            return false;
        }
    };
};
