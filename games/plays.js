// hti/games/plays.js
// Counts plays for the admin Analytics tab on games.html.
//
// Usage in a game page (anywhere, once):
//   <script type="module" src="./plays.js"></script>
// The game id is the page's file name (fire.html → "fire"). To use another id:
//   <script type="module" src="./plays.js?game=myid"></script>
//
// Each time a game is opened in a new tab it adds one play to
//   plays/{game}                 { total, devices, last }
//   plays/{game}/days/{date}     same, per Pacific-time day
// "devices" goes up the first time this browser opens that game, so it's a
// rough count of different players. Reloading the same tab doesn't count again.
// Browsers where the admin has opened the Analytics tab aren't counted.
// Only the htijohnson account can read the numbers (see firestore.rules).

import { db } from './leaderboard.js';
import {
    doc,
    setDoc,
    increment,
    serverTimestamp
} from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js';

function gameId() {
    const fromUrl = new URL(import.meta.url).searchParams.get('game');
    const parts = location.pathname.split('/').filter(Boolean);
    let name = fromUrl || (parts.pop() || '').replace(/\.html?$/i, '');
    if (!fromUrl && (!name || name === 'index')) name = parts.pop() || 'home';
    return name.toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24);
}

function get(store, key) {
    try { return window[store].getItem(key); } catch (_) { return null; }
}

function set(store, key, value) {
    try { window[store].setItem(key, value); } catch (_) { /* storage blocked */ }
}

function pacificDay() {
    // en-CA formats as YYYY-MM-DD
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date());
}

const GAME = gameId();

if (GAME.length >= 2 && get('localStorage', 'hti.noTrack') !== '1' && !get('sessionStorage', 'hti.played.' + GAME)) {
    set('sessionStorage', 'hti.played.' + GAME, '1');
    const newDevice = !get('localStorage', 'hti.seen.' + GAME);
    set('localStorage', 'hti.seen.' + GAME, '1');

    const data = () => ({ total: increment(1), devices: increment(newDevice ? 1 : 0), last: serverTimestamp() });
    setDoc(doc(db, 'plays', GAME), data(), { merge: true })
        .catch(e => console.warn('[HTI_PLAYS] total not saved:', e.code || e));
    setDoc(doc(db, 'plays', GAME, 'days', pacificDay()), data(), { merge: true })
        .catch(e => console.warn('[HTI_PLAYS] day not saved:', e.code || e));
}
