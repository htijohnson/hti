// hti/games/coop.js
// Shared co-op rooms for the HTI Browser Arcade: 2–4 players, registered accounts only.
// Pass { max: 2 } to create() for a two-player game (default 4).
//
// How it works
//  • Firestore is only used to introduce players: the host creates rooms/{CODE},
//    each guest writes one "offer" to rooms/{CODE}/peers/{uid}, the host writes back
//    one "answer". That's ~2 writes per guest + 2 for the room.
//  • After that, phones talk directly over WebRTC data channels (host in the middle,
//    guests connect to the host). No game traffic ever touches Firestore.
//  • The host deletes the room as soon as the match starts (or when they leave).
//
// Usage (from any script, after this module loads):
//   const s = HTI_COOP.create({ game: 'grove', onEvent: (type, data) => { ... } });
//   await s.host();              // → s.code, e.g. "KAI42"
//   await s.join('KAI42');
//   s.setReady(true);  s.setSettings({ mode: 'daily' });  s.start({ seed: 123 });
//   s.broadcast({ t: 'hello' });  s.sendToHost({ t: 'place', ... });
//   s.leave();
//   s.sendState(obj);            // host → everyone; also kept as the hand-off backup
// Events: 'roster' (players[]), 'message' ({ from, msg }), 'start' (payload),
//         'state-update' (obj from sendState), 'host-left' (lobby only), 'kicked',
//         'state' (status string)
// Host hand-off (after the match has started): if the host drops, the next player
// in join order becomes host and everyone else reconnects to them automatically.
//         'migrating' ({ oldHost, newHost })   → pause / show "reconnecting…"
//         'became-host' ({ state, roster })     → you are host now; resume from state
//         'host-migrated' ({ host })           → reconnected to the new host
//         'migrate-failed'                     → couldn't reconnect; continue solo
//
// Test mode: add ?cooptest=1&name=ALICE to the page URL to use localStorage
// instead of Firestore (two tabs in one browser can then join each other).

// Firebase loads lazily, only when a real (non-test) room is used.
let FS = null;
async function fs() {
    if (!FS) {
        const [lb, m] = await Promise.all([
            import('./leaderboard.js'),
            import('https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js')
        ]);
        FS = { db: lb.db, ...m };
    }
    return FS;
}
async function retry(fn, tries = 4) {
    let last;
    for (let i = 0; i < tries; i++) {
        try { return await fn(); } catch (e) {
            last = e;
            const code = (e && (e.code || e.message)) || '';
            if (!/unavailable|offline|deadline|network|Failed to fetch|Importing a module/i.test(code)) throw e;
            if (i === 0) FS = null; // re-import Firebase if the first load failed
            await new Promise((r) => setTimeout(r, 1200 * (i + 1)));
        }
    }
    throw last;
}
function lazyWatch(start) {
    let un = null, dead = false;
    fs().then((F) => { if (!dead) un = start(F); }).catch((e) => console.warn('[HTI_COOP] firebase', e));
    return () => { dead = true; if (un) un(); };
}

const ICE_SERVERS = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const ROOM_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const JOIN_TIMEOUT_MS = 25000;
const MAX_PLAYERS = 4;

const params = new URLSearchParams(location.search);
const TEST_MODE = params.get('cooptest') === '1';

// ---------------------------------------------------------------------------
// Signaling backends
// ---------------------------------------------------------------------------
const firestoreSignal = {
    async getRoom(code) {
        const snap = await retry(async () => { const F = await fs(); return F.getDoc(F.doc(F.db, 'rooms', code)); });
        if (!snap.exists()) return null;
        const d = snap.data();
        return { ...d, createdAtMs: d.createdAt && d.createdAt.toMillis ? d.createdAt.toMillis() : Date.now() };
    },
    async createRoom(code, data) {
        await retry(async () => { const F = await fs(); return F.setDoc(F.doc(F.db, 'rooms', code), { ...data, createdAt: F.serverTimestamp() }); });
    },
    watchPeers(code, cb) {
        return lazyWatch((F) => F.onSnapshot(F.collection(F.db, 'rooms', code, 'peers'),
            (qs) => cb(qs.docs.map((d) => ({ uid: d.id, ...d.data() }))),
            (err) => console.warn('[HTI_COOP] peers watch', err)));
    },
    async writeOffer(code, uid, name, offer) {
        await retry(async () => { const F = await fs(); return F.setDoc(F.doc(F.db, 'rooms', code, 'peers', uid), { name, offer, createdAt: F.serverTimestamp() }); });
    },
    watchPeer(code, uid, cb) {
        return lazyWatch((F) => F.onSnapshot(F.doc(F.db, 'rooms', code, 'peers', uid),
            (snap) => cb(snap.exists() ? snap.data() : null),
            (err) => console.warn('[HTI_COOP] peer watch', err)));
    },
    async writeAnswer(code, uid, answer) {
        await retry(async () => { const F = await fs(); return F.updateDoc(F.doc(F.db, 'rooms', code, 'peers', uid), { answer }); });
    },
    async deletePeer(code, uid) {
        try { const F = await fs(); await F.deleteDoc(F.doc(F.db, 'rooms', code, 'peers', uid)); } catch (e) {}
    },
    async deleteRoom(code) {
        try {
            const F = await fs();
            const qs = await F.getDocs(F.collection(F.db, 'rooms', code, 'peers'));
            await Promise.all(qs.docs.map((d) => F.deleteDoc(d.ref).catch(() => {})));
            await F.deleteDoc(F.doc(F.db, 'rooms', code));
        } catch (e) {}
    }
};

// localStorage stand-in for testing two tabs on one machine
const localSignal = (() => {
    const K = (s) => `hti_cooptest:${s}`;
    const read = (k) => { try { return JSON.parse(localStorage.getItem(K(k))); } catch (e) { return null; } };
    const write = (k, v) => localStorage.setItem(K(k), JSON.stringify(v));
    const poll = (fn) => { const id = setInterval(fn, 150); fn(); return () => clearInterval(id); };
    return {
        async getRoom(code) { const r = read(`room:${code}`); return r ? { ...r, createdAtMs: r.createdAt } : null; },
        async createRoom(code, data) { if (read(`room:${code}`)) throw new Error('exists'); write(`room:${code}`, { ...data, createdAt: Date.now() }); },
        watchPeers(code, cb) {
            let last = '';
            return poll(() => {
                const list = [];
                for (let i = 0; i < localStorage.length; i++) {
                    const k = localStorage.key(i);
                    if (k && k.startsWith(K(`peer:${code}:`))) list.push({ uid: k.split(':').pop(), ...JSON.parse(localStorage.getItem(k)) });
                }
                const sig = JSON.stringify(list);
                if (sig !== last) { last = sig; cb(list); }
            });
        },
        async writeOffer(code, uid, name, offer) { write(`peer:${code}:${uid}`, { name, offer, createdAt: Date.now() }); },
        watchPeer(code, uid, cb) {
            let last = '';
            return poll(() => {
                const v = localStorage.getItem(K(`peer:${code}:${uid}`)) || 'null';
                if (v !== last) { last = v; cb(JSON.parse(v)); }
            });
        },
        async writeAnswer(code, uid, answer) { const p = read(`peer:${code}:${uid}`); if (p) write(`peer:${code}:${uid}`, { ...p, answer }); },
        async deletePeer(code, uid) { localStorage.removeItem(K(`peer:${code}:${uid}`)); },
        async deleteRoom(code) {
            const keys = [];
            for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.startsWith(K(`peer:${code}:`))) keys.push(k); }
            keys.forEach((k) => localStorage.removeItem(k));
            localStorage.removeItem(K(`room:${code}`));
        }
    };
})();

const signal = TEST_MODE ? localSignal : firestoreSignal;

// ---------------------------------------------------------------------------
// Account helpers
// ---------------------------------------------------------------------------
function me() {
    if (TEST_MODE) {
        const name = (params.get('name') || 'TESTER').toUpperCase().slice(0, 12);
        return { ok: true, uid: `test-${name}`, name };
    }
    const a = window.HTI_ACCOUNT && window.HTI_ACCOUNT.state;
    const ok = !!(a && a.status === 'registered' && a.uid && a.username && !a.needsUsername);
    return { ok, uid: ok ? a.uid : null, name: ok ? a.username : null, status: a ? a.status : 'loading' };
}

function newCode() {
    let s = '';
    const buf = new Uint32Array(5);
    crypto.getRandomValues(buf);
    for (const n of buf) s += CODE_CHARS[n % CODE_CHARS.length];
    return s;
}

function backupCode(code, epoch) {
    let h = 2166136261;
    for (const ch of `${code}:${epoch}`) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
    let s = '';
    for (let i = 0; i < 5; i++) { s += CODE_CHARS[(h >>> 0) % CODE_CHARS.length]; h = Math.imul(h ^ (h >>> 13), 0x5bd1e995); }
    return s;
}

function waitIce(pc, ms = 2500) {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
        const done = () => { pc.removeEventListener('icegatheringstatechange', check); resolve(); };
        const check = () => { if (pc.iceGatheringState === 'complete') done(); };
        pc.addEventListener('icegatheringstatechange', check);
        setTimeout(done, ms);
    });
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------
function create({ game, onEvent, max }) {
    const ROOM_MAX = Math.max(2, Math.min(MAX_PLAYERS, (max | 0) || MAX_PLAYERS));
    const emit = (type, data) => { try { onEvent && onEvent(type, data); } catch (e) { console.warn('[HTI_COOP] handler', e); } };
    const S = {
        role: null, code: null, status: 'idle', me: me(),
        peers: new Map(),           // host: uid → { pc, dc, name, ready, ping }
        hostLink: null,             // guest: { pc, dc }
        roster: [], settings: {}, started: false, unsubs: [], pingTimer: null, handled: new Set(),
        epoch: 0, baseCode: null, lastState: null, expected: null, migrating: false, discTimer: null
    };
    const setStatus = (s) => { S.status = s; emit('state', s); };

    function rosterNow() {
        const list = [{ uid: S.me.uid, name: S.me.name, host: true, ready: true, ping: 0 }];
        for (const [uid, p] of S.peers) if (p.open) list.push({ uid, name: p.name, host: false, ready: !!p.ready, ping: p.ping || 0 });
        return list;
    }
    function pushRoster() {
        S.roster = rosterNow();
        const msg = { t: '_roster', players: S.roster, settings: S.settings };
        for (const p of S.peers.values()) if (p.open) safeSend(p.dc, msg);
        emit('roster', S.roster);
    }
    function safeSend(dc, msg) { try { if (dc && dc.readyState === 'open') dc.send(JSON.stringify(msg)); } catch (e) {} }

    // ---------------- host ----------------
    async function host() {
        S.me = me();
        if (!S.me.ok) throw new Error('Sign in with a registered account to play co-op.');
        S.role = 'host'; setStatus('creating');
        let code = null;
        for (let i = 0; i < 6 && !code; i++) {
            const c = newCode();
            if (await signal.getRoom(c).catch(() => null)) continue;
            await signal.createRoom(c, { hostUid: S.me.uid, hostName: S.me.name, game, max: ROOM_MAX });
            code = c;
        }
        if (!code) throw new Error('Could not create a room. Try again.');
        S.code = code; S.baseCode = code;
        openRoomWatch(code);
        setStatus('lobby');
        pushRoster();
        return code;
    }

    function openRoomWatch(code) {
        S.unsubs.push(signal.watchPeers(code, (list) => list.forEach(handleOffer)));
        clearInterval(S.pingTimer);
        S.pingTimer = setInterval(() => {
            for (const p of S.peers.values()) safeSend(p.dc, { t: '_ping', ts: performance.now() });
        }, 2000);
    }

    async function handleOffer(entry) {
        if (!entry.offer || entry.answer) return;
        // once a match is running, only players from that match may (re)connect
        if (S.started && !(S.expected && S.expected.has(entry.uid))) return;
        const key = entry.uid + ':' + entry.offer.length + ':' + entry.offer.slice(-24);
        if (S.handled.has(key)) return;
        S.handled.add(key);
        const openCount = [...S.peers.values()].filter((p) => p.open).length;
        if (openCount >= ROOM_MAX - 1 && !S.peers.has(entry.uid)) {
            await signal.writeAnswer(S.code, entry.uid, 'FULL').catch(() => {});
            return;
        }
        const old = S.peers.get(entry.uid);
        if (old) { try { old.pc.close(); } catch (e) {} }
        const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
        const peer = { pc, dc: null, name: String(entry.name || 'PLAYER').slice(0, 16), ready: false, ping: 0, open: false };
        S.peers.set(entry.uid, peer);
        pc.ondatachannel = (ev) => {
            peer.dc = ev.channel;
            peer.dc.onopen = () => {
                peer.open = true;
                signal.deletePeer(S.code, entry.uid);
                if (S.expected) {
                    S.expected.delete(entry.uid);
                    if (S.expected.size === 0) { closeBackupRoom(); }
                    safeSend(peer.dc, { t: '_start', payload: S.settings.startPayload || null, resume: true });
                }
                pushRoster();
            };
            peer.dc.onmessage = (m) => onHostMessage(entry.uid, m.data);
            peer.dc.onclose = () => dropPeer(entry.uid);
        };
        pc.onconnectionstatechange = () => {
            if (pc.connectionState === 'failed' || pc.connectionState === 'closed') dropPeer(entry.uid);
        };
        try {
            await pc.setRemoteDescription(JSON.parse(entry.offer));
            await pc.setLocalDescription(await pc.createAnswer());
            await waitIce(pc);
            await signal.writeAnswer(S.code, entry.uid, JSON.stringify(pc.localDescription));
        } catch (e) {
            console.warn('[HTI_COOP] answer failed', e);
            dropPeer(entry.uid);
        }
    }

    function dropPeer(uid) {
        const p = S.peers.get(uid);
        if (!p) return;
        S.peers.delete(uid);
        try { p.pc.close(); } catch (e) {}
        if (p.open) emit('message', { from: uid, msg: { t: '_left', name: p.name } });
        pushRoster();
    }

    function onHostMessage(uid, raw) {
        let msg; try { msg = JSON.parse(raw); } catch (e) { return; }
        const p = S.peers.get(uid);
        if (!p) return;
        if (msg.t === '_ready') { p.ready = !!msg.v; pushRoster(); return; }
        if (msg.t === '_pong') { p.ping = Math.round(performance.now() - msg.ts); pushRoster(); return; }
        if (msg.t && msg.t[0] === '_') return;
        emit('message', { from: uid, msg });
    }

    // ---------------- guest ----------------
    async function join(rawCode) {
        S.me = me();
        if (!S.me.ok) throw new Error('Sign in with a registered account to play co-op.');
        const code = String(rawCode || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (code.length !== 5) throw new Error('Room codes are 5 letters/numbers.');
        S.role = 'guest'; S.code = code; S.baseCode = code; setStatus('joining');
        await connectTo(code);
        setStatus('lobby');
        return code;
    }

    async function connectTo(code) {
        const room = await signal.getRoom(code).catch((e) => { e.step = 'looking up the room'; throw e; });
        if (!room) { const e = new Error('No room with that code. Check it and try again.'); e.noRoom = true; throw e; }
        if (room.game !== game) throw new Error('That room is for a different game.');
        if (Date.now() - room.createdAtMs > ROOM_MAX_AGE_MS) throw new Error('That room has expired.');
        if (room.hostUid === S.me.uid) throw new Error("That's your own room.");

        const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
        const dc = pc.createDataChannel('game', { ordered: true });
        S.hostLink = { pc, dc, hostUid: room.hostUid };
        await pc.setLocalDescription(await pc.createOffer());
        await waitIce(pc);
        await signal.deletePeer(code, S.me.uid); // clear any earlier attempt so this is a fresh create
        await signal.writeOffer(code, S.me.uid, S.me.name, JSON.stringify(pc.localDescription)).catch((e) => { e.step = 'sending your join request'; throw e; });

        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => { cleanup(); reject(new Error("Couldn't reach the host. Their network may block direct connections.")); }, JOIN_TIMEOUT_MS);
            let unsub = null;
            const cleanup = () => { clearTimeout(timer); if (unsub) unsub(); };
            unsub = signal.watchPeer(code, S.me.uid, async (d) => {
                if (!d || !d.answer || pc.remoteDescription) return;
                if (d.answer === 'FULL') { cleanup(); reject(new Error(`That room is full (${room.max || MAX_PLAYERS} players).`)); return; }
                try { await pc.setRemoteDescription(JSON.parse(d.answer)); } catch (e) { cleanup(); reject(e); }
            });
            dc.onopen = () => { cleanup(); resolve(); };
        });

        const link = S.hostLink;
        dc.onmessage = (m) => onGuestMessage(m.data);
        dc.onclose = () => hostLost(link);
        pc.onconnectionstatechange = () => {
            const st = pc.connectionState;
            if (st === 'failed' || st === 'closed') hostLost(link);
            else if (st === 'disconnected') { clearTimeout(S.discTimer); S.discTimer = setTimeout(() => { if (pc.connectionState !== 'connected') hostLost(link); }, 4000); }
            else if (st === 'connected') clearTimeout(S.discTimer);
        };
        safeSend(dc, { t: '_hello', name: S.me.name });
        return room;
    }

    // ---------------- host hand-off ----------------
    function hostLost(link) {
        if (S.status === 'left' || S.migrating || link !== S.hostLink) return;
        clearTimeout(S.discTimer);
        try { link.pc.close(); } catch (e) {}
        if (!S.started) { setStatus('left'); emit('host-left'); return; }
        migrate(link.hostUid);
    }

    async function migrate(oldHost) {
        S.migrating = true;
        S.epoch += 1;
        const order = S.roster.map((p) => p.uid).filter((uid) => uid !== oldHost);
        const newHost = order[0];
        const code = backupCode(S.baseCode, S.epoch);
        emit('migrating', { oldHost, newHost });
        if (newHost === S.me.uid) {
            try {
                await becomeHost(code, order.slice(1));
                S.migrating = false;
                emit('became-host', { state: S.lastState, roster: S.roster });
            } catch (e) {
                console.warn('[HTI_COOP] could not take over as host', e);
                S.migrating = false; setStatus('left'); emit('migrate-failed');
            }
            return;
        }
        // everyone else waits for the new host's backup room, then reconnects
        const deadline = Date.now() + 30000;
        await new Promise((r) => setTimeout(r, 1500));
        while (Date.now() < deadline && S.status !== 'left') {
            try {
                const room = await connectTo(code);
                S.code = code;
                S.migrating = false;
                emit('host-migrated', { host: room.hostUid });
                return;
            } catch (e) {
                if (!e.noRoom && !/reach the host/.test(e.message || '')) console.warn('[HTI_COOP] rejoin', e);
                await new Promise((r) => setTimeout(r, 1500));
            }
        }
        S.migrating = false;
        if (S.status !== 'left') { setStatus('left'); emit('migrate-failed'); }
    }

    async function becomeHost(code, expect) {
        S.role = 'host';
        S.hostLink = null;
        S.peers.clear();
        S.handled = new Set();
        S.expected = new Set(expect);
        S.code = code;
        await signal.createRoom(code, { hostUid: S.me.uid, hostName: S.me.name, game, max: ROOM_MAX });
        openRoomWatch(code);
        setStatus('playing');
        pushRoster();
        if (S.expected.size === 0) closeBackupRoom();
        // stop waiting for players who never come back
        setTimeout(() => { if (S.expected && S.expected.size) { S.expected.clear(); closeBackupRoom(); } }, 35000);
    }

    function closeBackupRoom() {
        S.unsubs.forEach((u) => { try { u(); } catch (e) {} }); S.unsubs = [];
        signal.deleteRoom(S.code);
    }

    function onGuestMessage(raw) {
        let msg; try { msg = JSON.parse(raw); } catch (e) { return; }
        if (msg.t === '_ping') { safeSend(S.hostLink.dc, { t: '_pong', ts: msg.ts }); return; }
        if (msg.t === '_roster') { S.roster = msg.players || []; S.settings = msg.settings || {}; emit('roster', S.roster); return; }
        if (msg.t === '_start') { if (msg.resume) return; S.started = true; setStatus('playing'); emit('start', msg.payload); return; }
        if (msg.t === '_state') { S.lastState = msg.s; emit('state-update', msg.s); return; }
        if (msg.t === '_kick') { leave(); emit('kicked'); return; }
        if (msg.t && msg.t[0] === '_') return;
        emit('message', { from: 'host', msg });
    }

    // ---------------- shared ----------------
    function setReady(v) { if (S.role === 'guest' && S.hostLink) safeSend(S.hostLink.dc, { t: '_ready', v: !!v }); }
    function setSettings(obj) { if (S.role !== 'host') return; S.settings = { ...S.settings, ...obj }; pushRoster(); }
    function kick(uid) { const p = S.peers.get(uid); if (p) { safeSend(p.dc, { t: '_kick' }); setTimeout(() => dropPeer(uid), 200); } }
    function canStart() {
        const r = rosterNow();
        return S.role === 'host' && r.length >= 2 && r.every((p) => p.ready);
    }
    async function start(payload) {
        if (S.role !== 'host') return;
        S.started = true;
        S.settings.startPayload = payload;
        for (const p of S.peers.values()) safeSend(p.dc, { t: '_start', payload });
        setStatus('playing');
        S.unsubs.forEach((u) => u()); S.unsubs = [];
        signal.deleteRoom(S.code); // nobody new can join once the match starts
        emit('start', payload);
    }
    function sendState(obj) {
        if (S.role !== 'host') return;
        S.lastState = obj;
        const msg = { t: '_state', s: obj };
        for (const p of S.peers.values()) safeSend(p.dc, msg);
    }
    function broadcast(msg) { for (const p of S.peers.values()) safeSend(p.dc, msg); }
    function sendTo(uid, msg) { const p = S.peers.get(uid); if (p) safeSend(p.dc, msg); }
    function sendToHost(msg) { if (S.hostLink) safeSend(S.hostLink.dc, msg); }

    function leave() {
        if (S.status === 'left') return;
        S.migrating = false;
        clearTimeout(S.discTimer);
        const wasHost = S.role === 'host';
        setStatus('left');
        S.unsubs.forEach((u) => { try { u(); } catch (e) {} }); S.unsubs = [];
        clearInterval(S.pingTimer);
        if (wasHost) {
            for (const p of S.peers.values()) { try { p.dc && p.dc.close(); p.pc.close(); } catch (e) {} }
            S.peers.clear();
            if (S.code && (!S.started || S.expected)) signal.deleteRoom(S.code);
        } else if (S.hostLink) {
            try { S.hostLink.dc.close(); S.hostLink.pc.close(); } catch (e) {}
            if (S.code) signal.deletePeer(S.code, S.me.uid);
        }
    }

    const api = {
        get code() { return S.code; }, get role() { return S.role; }, get status() { return S.status; },
        get roster() { return S.roster; }, get settings() { return S.settings; }, get me() { return S.me; },
        get migrating() { return S.migrating; }, get lastState() { return S.lastState; }, get max() { return ROOM_MAX; },
        host, join, setReady, setSettings, kick, canStart, start, sendState, broadcast, sendTo, sendToHost, leave
    };
    window.addEventListener('pagehide', leave);
    return api;
}

window.HTI_COOP = { create, me, testMode: TEST_MODE, maxPlayers: MAX_PLAYERS };
window.dispatchEvent(new CustomEvent('hti:coop-ready'));
