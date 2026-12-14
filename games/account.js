// hti/games/account.js
// Shared player accounts & cloud saves for the HTI Browser Arcade.
//
//  • Guests play right away. Behind the scenes they get an anonymous Firebase
//    account; their progress stays on the device.
//  • Registered players (username + email + password) get cloud saves that
//    follow them to any device and across every game that supports them.
//  • A guest who registers keeps everything: the anonymous account is upgraded
//    in place (same uid), so nothing is lost.
//
// Usage in a game page (next to leaderboard.js):
//   <script type="module" src="./account.js"></script>
// Then, from any script:
//   window.addEventListener('hti:account', e => console.log(e.detail));
//   HTI_ACCOUNT.openPanel();
//   await HTI_ACCOUNT.saveGame('mygame', JSON.stringify(data), { level: 3 });
//   const save = await HTI_ACCOUNT.loadSave('mygame');   // { data, clientTime, meta } | null
//
// Passwords are handled entirely by Firebase Authentication. They never touch
// Firestore or this site.

import { app, db, sanitizeName } from './leaderboard.js';
import {
    getAuth,
    onAuthStateChanged,
    signInAnonymously,
    signInWithEmailAndPassword,
    createUserWithEmailAndPassword,
    EmailAuthProvider,
    linkWithCredential,
    sendPasswordResetEmail,
    sendEmailVerification,
    updateProfile,
    signOut as fbSignOut
} from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js';
import {
    doc,
    getDoc,
    setDoc,
    runTransaction,
    serverTimestamp
} from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js';

const auth = getAuth(app);
const MAX_SAVE_CHARS = 900000; // Firestore documents top out at 1 MiB

// ---------------------------------------------------------------------------
// Account state
// ---------------------------------------------------------------------------
// status: 'loading' | 'guest' | 'registered'
let account = {
    status: 'loading',
    uid: null,
    username: null,
    email: null,
    emailVerified: false,
    needsUsername: false, // registered, but the username step didn't finish
    offline: false        // anonymous sign-in unavailable: guest without a uid
};

const listeners = new Set();
const beforeSignOutHooks = new Set();
let resolveReady;
const ready = new Promise((r) => { resolveReady = r; });

function snapshot() {
    return { ...account };
}

function emit() {
    const snap = snapshot();
    api.state = snap;
    listeners.forEach((fn) => {
        try { fn(snap); } catch (e) { console.warn('[HTI_ACCOUNT] listener error', e); }
    });
    window.dispatchEvent(new CustomEvent('hti:account', { detail: snap }));
    if (snap.status !== 'loading') resolveReady(snap);
    renderBars();
    if (panelOpen) renderPanel();
}

async function refreshFromUser(user) {
    if (!user) {
        account = { ...account, status: 'loading', uid: null, username: null, email: null, emailVerified: false, needsUsername: false };
        return;
    }
    if (user.isAnonymous) {
        account = { status: 'guest', uid: user.uid, username: null, email: null, emailVerified: false, needsUsername: false, offline: false };
        return;
    }
    let username = user.displayName || null;
    let needsUsername = false;
    try {
        const prof = await getDoc(doc(db, 'users', user.uid));
        if (prof.exists() && prof.data().username) {
            username = prof.data().username;
        } else {
            needsUsername = true;
        }
    } catch (e) {
        // Offline or rules not deployed yet: fall back to the profile name
        needsUsername = !username;
    }
    account = {
        status: 'registered',
        uid: user.uid,
        username,
        email: user.email,
        emailVerified: !!user.emailVerified,
        needsUsername,
        offline: false
    };
    if (!needsUsername) syncLoginName(user, username);
}

onAuthStateChanged(auth, async (user) => {
    if (!user) {
        // Everyone gets at least a guest (anonymous) identity
        try {
            await signInAnonymously(auth);
            return; // the listener fires again with the anonymous user
        } catch (e) {
            console.warn('[HTI_ACCOUNT] Anonymous sign-in unavailable:', e && e.code);
            account = { status: 'guest', uid: null, username: null, email: null, emailVerified: false, needsUsername: false, offline: true };
            emit();
            return;
        }
    }
    await refreshFromUser(user);
    emit();
});

// ---------------------------------------------------------------------------
// Usernames
// ---------------------------------------------------------------------------
function validateUsername(name) {
    const n = String(name || '').trim();
    if (!/^[A-Za-z0-9_-]{3,12}$/.test(n)) return 'Usernames are 3–12 letters, numbers, _ or -.';
    if (sanitizeName(n) !== n.toUpperCase()) return 'Please pick a different username.';
    if (n.toUpperCase() === 'PLAYER' || n.toUpperCase() === 'GUEST') return 'Please pick a different username.';
    return null;
}

async function isUsernameTaken(name) {
    const snap = await getDoc(doc(db, 'usernames', name.toLowerCase()));
    return snap.exists();
}

async function reserveUsername(user, name) {
    const key = name.toLowerCase();
    await runTransaction(db, async (tx) => {
        const nameRef = doc(db, 'usernames', key);
        const userRef = doc(db, 'users', user.uid);
        const taken = await tx.get(nameRef);
        if (taken.exists() && taken.data().uid !== user.uid) {
            const err = new Error('That username is taken.');
            err.code = 'hti/username-taken';
            throw err;
        }
        tx.set(nameRef, { uid: user.uid, username: name, createdAt: serverTimestamp() });
        tx.set(userRef, { username: name, createdAt: serverTimestamp() });
    });
    try { await updateProfile(user, { displayName: name }); } catch (e) { /* cosmetic */ }
}

// loginNames/{lowercaseName} → { uid, email } lets players sign in with their
// username. Accounts made before this existed get their entry the next time
// they sign in (with their email), and it follows email changes.
// Kept separate from the sign-up transaction so a problem here can never
// block account creation. Failures are shown in the account panel.
let loginSyncError = null;

async function syncLoginName(user, username) {
    if (!user || user.isAnonymous || !username) return false;
    try {
        // Use the email exactly as the security rules see it (from the ID token)
        const token = await user.getIdTokenResult();
        const email = token.claims.email || user.email;
        if (!email) return false;
        const ref = doc(db, 'loginNames', username.toLowerCase());
        const snap = await getDoc(ref);
        if (!(snap.exists() && snap.data().email === email && snap.data().uid === user.uid)) {
            await setDoc(ref, { uid: user.uid, email });
        }
        loginSyncError = null;
        return true;
    } catch (e) {
        loginSyncError = (e && e.code) || (e && e.message) || 'unknown';
        console.warn('[HTI_ACCOUNT] Could not save username sign-in:', loginSyncError);
        return false;
    } finally {
        if (panelOpen) renderPanel();
    }
}

async function emailForLogin(id) {
    const s = String(id || '').trim();
    if (s.includes('@')) return s;
    if (!/^[A-Za-z0-9_-]{3,12}$/.test(s)) {
        throw Object.assign(new Error('Enter your username or email.'), { code: 'hti/bad-login' });
    }
    let snap;
    try {
        snap = await getDoc(doc(db, 'loginNames', s.toLowerCase()));
    } catch (e) {
        if (e && e.code === 'permission-denied') {
            throw Object.assign(new Error('Username sign-in isn\'t available right now. Please use your email.'), { code: 'hti/no-username-login' });
        }
        throw e;
    }
    if (!snap.exists() || !snap.data().email) {
        throw Object.assign(new Error(
            'No account found for that username. If you made your account a while ago, sign in once with your email and your username will work after that.'
        ), { code: 'hti/unknown-username' });
    }
    return snap.data().email;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------
function friendlyError(e) {
    const code = (e && e.code) || '';
    const map = {
        'auth/email-already-in-use': 'An account already uses that email. Try signing in instead.',
        'auth/credential-already-in-use': 'An account already uses that email. Try signing in instead.',
        'auth/invalid-email': 'That email address doesn\'t look right.',
        'auth/missing-email': 'Enter your email address.',
        'auth/weak-password': 'Passwords need at least 6 characters.',
        'auth/missing-password': 'Enter your password.',
        'auth/invalid-credential': 'Username/email or password is incorrect.',
        'auth/invalid-login-credentials': 'Username/email or password is incorrect.',
        'auth/wrong-password': 'Username/email or password is incorrect.',
        'auth/user-not-found': 'Username/email or password is incorrect.',
        'auth/too-many-requests': 'Too many tries. Please wait a few minutes and try again.',
        'auth/network-request-failed': 'Can\'t reach the server. Check your connection.',
        'auth/operation-not-allowed': 'Accounts aren\'t switched on yet for this arcade.',
        'auth/requires-recent-login': 'Please sign in again and retry.',
        'hti/username-taken': 'That username is taken.',
        'permission-denied': 'The server refused that request. (Are the Firestore rules published?)'
    };
    return map[code] || (e && e.message) || 'Something went wrong. Please try again.';
}

async function register(username, email, password) {
    const name = String(username || '').trim();
    const problem = validateUsername(name);
    if (problem) throw Object.assign(new Error(problem), { code: 'hti/bad-username' });
    if (await isUsernameTaken(name)) throw Object.assign(new Error('That username is taken.'), { code: 'hti/username-taken' });

    const cred = EmailAuthProvider.credential(String(email).trim(), password);
    let user;
    if (auth.currentUser && auth.currentUser.isAnonymous) {
        // Upgrade the guest in place: same uid, so guest progress carries over
        user = (await linkWithCredential(auth.currentUser, cred)).user;
    } else {
        user = (await createUserWithEmailAndPassword(auth, String(email).trim(), password)).user;
    }
    await user.getIdToken(true); // refresh so the server sees the new sign-in method

    try {
        await reserveUsername(user, name);
    } catch (e) {
        // Account exists; the username step can be finished from the panel
        await refreshFromUser(user);
        emit();
        throw e;
    }
    await syncLoginName(user, name);
    sendEmailVerification(user).catch(() => {});
    await refreshFromUser(user);
    emit();
    return snapshot();
}

async function chooseUsername(username) {
    const user = auth.currentUser;
    if (!user || user.isAnonymous) throw new Error('Sign in first.');
    const name = String(username || '').trim();
    const problem = validateUsername(name);
    if (problem) throw Object.assign(new Error(problem), { code: 'hti/bad-username' });
    await reserveUsername(user, name);
    await syncLoginName(user, name);
    await refreshFromUser(user);
    emit();
    return snapshot();
}

// login: a username or an email address
async function signIn(login, password) {
    const email = await emailForLogin(login);
    await signInWithEmailAndPassword(auth, email, password);
    return ready;
}

async function signOut() {
    // Give games a moment to upload their latest progress first
    const hooks = Array.from(beforeSignOutHooks).map((fn) => {
        try { return Promise.resolve(fn(snapshot())); } catch (e) { return Promise.resolve(); }
    });
    await Promise.race([
        Promise.allSettled(hooks),
        new Promise((r) => setTimeout(r, 4000))
    ]);
    await fbSignOut(auth);
}

// login: a username or an email address
async function resetPassword(login) {
    await sendPasswordResetEmail(auth, await emailForLogin(login));
}

async function resendVerification() {
    if (auth.currentUser && !auth.currentUser.isAnonymous) await sendEmailVerification(auth.currentUser);
}

// ---------------------------------------------------------------------------
// Cloud saves: users/{uid}/saves/{gameId}
// ---------------------------------------------------------------------------
function isRegistered() {
    return account.status === 'registered' && !!account.uid && !account.needsUsername;
}

async function loadSave(gameId) {
    if (!isRegistered()) return null;
    const snap = await getDoc(doc(db, 'users', account.uid, 'saves', String(gameId)));
    if (!snap.exists()) return null;
    const d = snap.data();
    return {
        data: d.data,
        clientTime: d.clientTime || 0,
        updatedAt: d.updatedAt && d.updatedAt.toMillis ? d.updatedAt.toMillis() : 0,
        meta: d.meta || {}
    };
}

async function saveGame(gameId, data, meta = {}) {
    if (!isRegistered()) return false;
    const str = typeof data === 'string' ? data : JSON.stringify(data);
    if (str.length > MAX_SAVE_CHARS) throw new Error('Save is too large for cloud storage.');
    await setDoc(doc(db, 'users', account.uid, 'saves', String(gameId)), {
        data: str,
        clientTime: Date.now(),
        updatedAt: serverTimestamp(),
        meta
    });
    return true;
}

// ---------------------------------------------------------------------------
// UI: account panel (modal) + optional status bars
// ---------------------------------------------------------------------------
const CSS = `
.hti-acct-overlay{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(9,13,22,.72);backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);font-family:'Fredoka','Inter',system-ui,sans-serif}
.hti-acct-card{width:100%;max-width:380px;max-height:92vh;overflow:auto;background:#fffaf0;color:#3d2514;border:4px solid #3d2514;border-radius:18px;box-shadow:0 8px 0 #3d2514,0 20px 40px rgba(0,0,0,.35);animation:htiAcctPop .2s cubic-bezier(.34,1.56,.64,1)}
@keyframes htiAcctPop{from{transform:scale(.9);opacity:0}to{transform:scale(1);opacity:1}}
.hti-acct-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:12px 14px;background:linear-gradient(180deg,#c88a4b,#8b5a2b);color:#fff;border-bottom:3px solid #3d2514;text-shadow:1px 1px 0 #3d2514;font-weight:700;font-size:16px}
.hti-acct-x{background:#ef4444;color:#fff;border:3px solid #3d2514;border-radius:10px;width:34px;height:34px;font-weight:800;cursor:pointer;box-shadow:0 3px 0 #3d2514}
.hti-acct-body{padding:14px;display:flex;flex-direction:column;gap:10px;font-size:14px}
.hti-acct-tabs{display:flex;gap:6px}
.hti-acct-tab{flex:1;padding:8px;border:3px solid #3d2514;border-radius:10px;background:#fdf6e3;font-weight:700;cursor:pointer;color:#3d2514;font-family:inherit;font-size:14px}
.hti-acct-tab.on{background:#facc15}
.hti-acct-body label{display:flex;flex-direction:column;gap:4px;font-weight:700;font-size:13px}
.hti-acct-body input{font:inherit;font-weight:600;padding:9px 11px;border:3px solid #3d2514;border-radius:10px;background:#fff;color:#3d2514;outline:none;user-select:text;-webkit-user-select:text}
.hti-acct-body input:focus{border-color:#059669}
.hti-acct-btn{padding:10px 12px;border:3px solid #3d2514;border-radius:12px;font:inherit;font-weight:800;cursor:pointer;box-shadow:0 4px 0 #3d2514;background:#10b981;color:#fff;font-size:15px}
.hti-acct-btn:active{transform:translateY(3px);box-shadow:0 1px 0 #3d2514}
.hti-acct-btn:disabled{opacity:.55;cursor:not-allowed}
.hti-acct-btn.alt{background:#fdf6e3;color:#3d2514}
.hti-acct-btn.warn{background:#f43f5e}
.hti-acct-link{background:none;border:none;color:#2563eb;text-decoration:underline;cursor:pointer;font:inherit;font-size:13px;padding:0;align-self:flex-start}
.hti-acct-note{font-size:12.5px;color:#6b4423;line-height:1.4}
.hti-acct-msg{font-size:13px;font-weight:700;border-radius:10px;padding:8px 10px}
.hti-acct-msg.err{background:#ffe4e6;color:#9f1239;border:2px solid #9f1239}
.hti-acct-msg.ok{background:#dcfce7;color:#166534;border:2px solid #166534}
.hti-acct-who{background:#fef3c7;border:3px solid #3d2514;border-radius:12px;padding:10px;text-align:center}
.hti-acct-who b{font-size:18px;display:block}
.hti-acct-bar{display:inline-flex;align-items:center;gap:8px;padding:6px 8px 6px 12px;border-radius:999px;background:rgba(17,24,39,.85);border:1px solid rgba(148,163,184,.35);color:#f8fafc;font:600 14px 'Inter',system-ui,sans-serif}
.hti-acct-bar button{font:inherit;font-weight:800;border:none;border-radius:999px;padding:6px 12px;cursor:pointer;background:#facc15;color:#111827}
`;

function injectCss() {
    if (document.getElementById('hti-acct-css')) return;
    const st = document.createElement('style');
    st.id = 'hti-acct-css';
    st.textContent = CSS;
    document.head.appendChild(st);
}

function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

let panelOpen = false;
let panelView = 'register'; // register | signin | reset | account | username
let panelMsg = null;        // { kind: 'err'|'ok', text }
let panelBusy = false;
let overlayEl = null;

function defaultView() {
    if (account.status === 'registered') return account.needsUsername ? 'username' : 'account';
    return 'register';
}

function openPanel(view) {
    injectCss();
    panelView = view || defaultView();
    if (account.status === 'registered' && (panelView === 'register' || panelView === 'signin')) panelView = defaultView();
    panelMsg = null;
    panelOpen = true;
    if (!overlayEl) {
        overlayEl = document.createElement('div');
        overlayEl.className = 'hti-acct-overlay';
        overlayEl.addEventListener('pointerdown', (e) => { if (e.target === overlayEl) closePanel(); });
        document.body.appendChild(overlayEl);
    }
    overlayEl.style.display = 'flex';
    renderPanel();
}

function closePanel() {
    panelOpen = false;
    if (overlayEl) overlayEl.style.display = 'none';
}

function field(id, label, type, extra = '') {
    return `<label>${label}<input id="${id}" type="${type}" ${extra}></label>`;
}

function renderPanel() {
    if (!overlayEl) return;
    if (account.status === 'registered' && (panelView === 'register' || panelView === 'signin' || panelView === 'reset')) {
        panelView = defaultView();
    }
    const msg = panelMsg ? `<div class="hti-acct-msg ${panelMsg.kind}">${esc(panelMsg.text)}</div>` : '';
    let body = '';
    const offlineNote = account.offline
        ? '<div class="hti-acct-msg err">Accounts are offline right now. You can keep playing as a guest.</div>'
        : '';

    if (panelView === 'register' || panelView === 'signin') {
        body = `
            <div class="hti-acct-tabs">
                <button type="button" class="hti-acct-tab ${panelView === 'register' ? 'on' : ''}" data-view="register">Create Account</button>
                <button type="button" class="hti-acct-tab ${panelView === 'signin' ? 'on' : ''}" data-view="signin">Sign In</button>
            </div>
            ${offlineNote}
            <div class="hti-acct-note">You're playing as a <b>Guest</b>. Progress stays on this device. ${panelView === 'register'
                ? 'Create a free account to save your progress in the cloud and play on any device. <b>Your guest progress comes with you.</b>'
                : 'Sign in to load your cloud saves.'}</div>
            ${panelView === 'register'
                ? field('hti-u', 'Username', 'text', 'maxlength="12" autocomplete="username" placeholder="3–12 letters or numbers"') +
                  field('hti-e', 'Email', 'email', 'autocomplete="email" placeholder="for password resets"') +
                  field('hti-p', 'Password', 'password', 'autocomplete="new-password" placeholder="at least 6 characters"')
                : field('hti-e', 'Username or Email', 'text', 'autocomplete="username" autocapitalize="off" autocorrect="off" spellcheck="false"') +
                  field('hti-p', 'Password', 'password', 'autocomplete="current-password"')}
            ${msg}
            <button type="button" class="hti-acct-btn" id="hti-go" ${panelBusy || account.offline ? 'disabled' : ''}>${panelBusy ? 'Please wait…' : panelView === 'register' ? 'Create Account' : 'Sign In'}</button>
            ${panelView === 'signin' ? '<button type="button" class="hti-acct-link" data-view="reset">Forgot password?</button>' : ''}
            <div class="hti-acct-note">Passwords are handled securely by Google Firebase and are never stored by the arcade.</div>
        `;
    } else if (panelView === 'reset') {
        body = `
            <div class="hti-acct-note">Enter your username or account email and we'll email you a link to set a new password.</div>
            ${field('hti-e', 'Username or Email', 'text', 'autocomplete="username" autocapitalize="off" autocorrect="off" spellcheck="false"')}
            ${msg}
            <button type="button" class="hti-acct-btn" id="hti-go" ${panelBusy ? 'disabled' : ''}>${panelBusy ? 'Sending…' : 'Send Reset Link'}</button>
            <button type="button" class="hti-acct-link" data-view="signin">← Back to sign in</button>
        `;
    } else if (panelView === 'username') {
        body = `
            <div class="hti-acct-note">One more step: pick the username other players will see on the leaderboards.</div>
            ${field('hti-u', 'Username', 'text', 'maxlength="12" autocomplete="username"')}
            ${msg}
            <button type="button" class="hti-acct-btn" id="hti-go" ${panelBusy ? 'disabled' : ''}>${panelBusy ? 'Saving…' : 'Save Username'}</button>
            <button type="button" class="hti-acct-btn warn" id="hti-out">Sign Out</button>
        `;
    } else {
        body = `
            <div class="hti-acct-who">Signed in as<b>${esc(account.username || 'Player')}</b><span class="hti-acct-note">${esc(account.email || '')}</span></div>
            <div class="hti-acct-note">☁️ Your progress in supported games saves to the cloud and follows you to any device. Your name is reserved on every leaderboard.</div>
            ${account.emailVerified ? '' : '<div class="hti-acct-note">📧 We sent a confirmation email. <button type="button" class="hti-acct-link" id="hti-verify">Resend it</button></div>'}
            ${loginSyncError ? `<div class="hti-acct-msg err">Signing in with your username isn't set up yet, so use your email for now. (Error: ${esc(loginSyncError)}) <button type="button" class="hti-acct-link" id="hti-loginfix">Try again</button></div>` : ''}
            ${msg}
            <button type="button" class="hti-acct-btn warn" id="hti-out" ${panelBusy ? 'disabled' : ''}>${panelBusy ? 'Saving & signing out…' : 'Sign Out'}</button>
        `;
    }

    const title = panelView === 'account' ? '👤 Your Account'
        : panelView === 'reset' ? '🔑 Reset Password'
        : panelView === 'username' ? '👤 Choose a Username'
        : '👤 HTI Arcade Account';

    // Keep typed values when re-rendering
    const keep = {};
    ['hti-u', 'hti-e', 'hti-p'].forEach((id) => {
        const el = overlayEl.querySelector('#' + id);
        if (el) keep[id] = el.value;
    });

    overlayEl.innerHTML = `
        <div class="hti-acct-card" role="dialog" aria-modal="true" aria-label="${esc(title)}">
            <div class="hti-acct-head"><span>${title}</span><button type="button" class="hti-acct-x" aria-label="Close">X</button></div>
            <div class="hti-acct-body">${body}</div>
        </div>`;

    Object.entries(keep).forEach(([id, v]) => {
        const el = overlayEl.querySelector('#' + id);
        if (el) el.value = v;
    });

    overlayEl.querySelector('.hti-acct-x').addEventListener('click', closePanel);
    overlayEl.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => {
        panelView = b.dataset.view;
        panelMsg = null;
        renderPanel();
    }));
    overlayEl.querySelectorAll('input').forEach((inp) => inp.addEventListener('keydown', (e) => {
        e.stopPropagation(); // don't let game hotkeys react to typing
        if (e.key === 'Enter') { const go = overlayEl.querySelector('#hti-go'); if (go) go.click(); }
    }));

    const val = (id) => { const el = overlayEl.querySelector('#' + id); return el ? el.value : ''; };
    const run = async (fn, okText) => {
        panelBusy = true;
        panelMsg = null;
        renderPanel();
        try {
            await fn();
            panelMsg = okText ? { kind: 'ok', text: okText } : null;
        } catch (e) {
            panelMsg = { kind: 'err', text: friendlyError(e) };
            if (e && e.code === 'hti/username-taken' && account.status === 'registered') panelView = 'username';
        }
        panelBusy = false;
        renderPanel();
    };

    const go = overlayEl.querySelector('#hti-go');
    if (go) go.addEventListener('click', () => {
        if (panelView === 'register') run(() => register(val('hti-u'), val('hti-e'), val('hti-p')), 'Account created! Your progress now saves to the cloud.');
        else if (panelView === 'signin') run(() => signIn(val('hti-e'), val('hti-p')), 'Welcome back!');
        else if (panelView === 'reset') run(() => resetPassword(val('hti-e')), 'Check your inbox for the reset link.');
        else if (panelView === 'username') run(() => chooseUsername(val('hti-u')), 'Username saved!');
    });
    const out = overlayEl.querySelector('#hti-out');
    if (out) out.addEventListener('click', () => run(() => signOut(), 'Signed out. You\'re playing as a guest.'));
    const fix = overlayEl.querySelector('#hti-loginfix');
    if (fix) fix.addEventListener('click', () => run(async () => {
        if (!(await syncLoginName(auth.currentUser, account.username))) throw new Error('Still couldn\'t set it up (' + loginSyncError + ').');
    }, 'Done! You can now sign in with your username.'));
    const ver = overlayEl.querySelector('#hti-verify');
    if (ver) ver.addEventListener('click', () => run(() => resendVerification(), 'Confirmation email sent.'));
}

// Small status pill for pages like games.html: HTI_ACCOUNT.mountBar(element)
const bars = new Set();

function renderBars() {
    bars.forEach((el) => {
        if (!el.isConnected) { bars.delete(el); return; }
        let html;
        if (account.status === 'loading') {
            html = '<span>👤 Loading…</span>';
        } else if (account.status === 'registered') {
            html = `<span>☁️ ${esc(account.username || 'Player')}</span><button type="button">Account</button>`;
        } else {
            html = '<span>👤 Playing as Guest</span><button type="button">Sign in / Join</button>';
        }
        el.className = 'hti-acct-bar';
        el.innerHTML = html;
        const b = el.querySelector('button');
        if (b) b.addEventListener('click', () => openPanel());
    });
}

function mountBar(el) {
    if (!el) return;
    injectCss();
    bars.add(el);
    renderBars();
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
const api = {
    state: snapshot(),
    ready,
    isRegistered,
    onChange(fn) {
        listeners.add(fn);
        fn(snapshot());
        return () => listeners.delete(fn);
    },
    onBeforeSignOut(fn) {
        beforeSignOutHooks.add(fn);
        return () => beforeSignOutHooks.delete(fn);
    },
    openPanel,
    closePanel,
    mountBar,
    register,
    chooseUsername,
    signIn,
    signOut,
    resetPassword,
    loadSave,
    saveGame,
    validateUsername
};

// ---------------------------------------------------------------------------
// Leaderboard name boxes: any <input data-hti-name-input> shows the signed-in
// player's username (locked), and gets a sign-in pill under its row so guests
// can sign in before posting.
// ---------------------------------------------------------------------------
function syncNameInputs() {
    const reg = isRegistered() && !!account.username;
    document.querySelectorAll('input[data-hti-name-input]').forEach((inp) => {
        if (reg) {
            const name = account.username.toUpperCase();
            if (inp.value !== name) inp.value = name;
            inp.readOnly = true;
            inp.dataset.htiLocked = '1';
            inp.title = 'Signed in: scores post under your arcade username';
        } else if (inp.dataset.htiLocked) {
            delete inp.dataset.htiLocked;
            inp.readOnly = false;
            inp.value = '';
            inp.title = '';
        }
        const row = inp.parentElement;
        if (row && !inp.dataset.htiBar) {
            inp.dataset.htiBar = '1';
            const bar = document.createElement('div');
            bar.setAttribute('data-hti-account-bar', '');
            bar.style.cssText = 'margin:6px 0;transform:scale(.85);transform-origin:left center;';
            row.insertAdjacentElement('afterend', bar);
            mountBar(bar);
        }
    });
}

let nameSyncQueued = false;
function queueNameSync() {
    if (nameSyncQueued) return;
    nameSyncQueued = true;
    requestAnimationFrame(() => { nameSyncQueued = false; syncNameInputs(); });
}

if (document.querySelector('input[data-hti-name-input]')) {
    listeners.add(queueNameSync);
    // Games refill the name box when a results screen opens; re-apply after that.
    new MutationObserver(queueNameSync).observe(document.body, {
        attributes: true, attributeFilter: ['class', 'style', 'hidden'], subtree: true
    });
    queueNameSync();
}

window.HTI_ACCOUNT = api;
// Any element with data-hti-account-bar becomes a sign-in/status pill
document.querySelectorAll('[data-hti-account-bar]').forEach(mountBar);
window.dispatchEvent(new CustomEvent('hti:account', { detail: snapshot() }));
