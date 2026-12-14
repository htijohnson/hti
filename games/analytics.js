// hti/games/analytics.js
// The admin-only Analytics tab on games.html. The page shows the tab only to
// the htijohnson account, and Firestore rules refuse the numbers to anyone else.
//
//   HTI_ANALYTICS.render(containerEl, GAMES)

import { db } from './leaderboard.js';
import {
    collection,
    getDocs,
    query,
    where,
    documentId
} from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js';

const DAYS = 30;
const ARCADE_ID = 'arcade';

function esc(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function pacificDay(date) {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(date);
}

// The last DAYS Pacific-time dates, oldest first.
function lastDays() {
    const out = [];
    const now = Date.now();
    for (let i = DAYS - 1; i >= 0; i--) out.push(pacificDay(new Date(now - i * 86400000)));
    return [...new Set(out)];
}

function ago(ts) {
    if (!ts || !ts.toDate) return '—';
    const s = (Date.now() - ts.toDate().getTime()) / 1000;
    if (s < 90) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' hr ago';
    if (s < 86400 * 45) return Math.round(s / 86400) + ' days ago';
    return ts.toDate().toLocaleDateString();
}

const fmt = n => Number(n || 0).toLocaleString();

function sparkline(values, color) {
    const max = Math.max(1, ...values);
    const w = 120, h = 28;
    const pts = values.map((v, i) => `${(i / (values.length - 1)) * w},${h - 2 - (v / max) * (h - 4)}`).join(' ');
    return `<svg class="an-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">
        <polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg>`;
}

function barChart(days, totals) {
    const max = Math.max(1, ...totals);
    const bars = totals.map((v, i) => {
        const d = days[i];
        const label = new Date(d + 'T12:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
        return `<div class="an-bar" title="${label}: ${fmt(v)} plays">
            <span style="height:${Math.max(v ? 3 : 0, (v / max) * 100)}%"></span></div>`;
    }).join('');
    const first = new Date(days[0] + 'T12:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    return `<div class="an-chart" role="img" aria-label="Plays per day for the last ${DAYS} days">${bars}</div>
        <div class="an-axis"><span>${first}</span><span>max ${fmt(max)}/day</span><span>Today</span></div>`;
}

async function load() {
    const totalsSnap = await getDocs(collection(db, 'plays'));
    const days = lastDays();
    const stats = {};
    totalsSnap.forEach(d => {
        stats[d.id] = { id: d.id, total: d.data().total || 0, devices: d.data().devices || 0, last: d.data().last, daily: {} };
    });
    await Promise.all(Object.keys(stats).map(async id => {
        const q = query(collection(db, 'plays', id, 'days'), where(documentId(), '>=', days[0]));
        const snap = await getDocs(q);
        snap.forEach(d => { stats[id].daily[d.id] = d.data().total || 0; });
    }));
    return { stats, days };
}

async function render(el, games) {
    // Opening this tab marks the browser as the admin's, so your own plays aren't counted.
    try { localStorage.setItem('hti.noTrack', '1'); } catch (_) {}

    el.innerHTML = '<p class="an-note">Loading play counts…</p>';
    let data;
    try {
        data = await load();
    } catch (e) {
        el.innerHTML = `<p class="an-note err">Couldn't read the play counts (${esc(e.code || e.message || e)}).
            If it says permission-denied, make sure the new Firestore rules are published and you're signed in as htijohnson.</p>`;
        return;
    }

    const { stats, days } = data;
    const meta = Object.fromEntries(games.map(g => [g.id, g]));
    const today = days[days.length - 1];
    const week = days.slice(-7);

    const rows = Object.values(stats).filter(s => s.id !== ARCADE_ID).map(s => {
        const series = days.map(d => s.daily[d] || 0);
        return {
            ...s, series,
            today: s.daily[today] || 0,
            d7: week.reduce((n, d) => n + (s.daily[d] || 0), 0),
            d30: series.reduce((a, b) => a + b, 0)
        };
    });
    // Games with no plays yet still get a row.
    games.forEach(g => {
        if (!stats[g.id]) rows.push({ id: g.id, total: 0, devices: 0, last: null, series: days.map(() => 0), today: 0, d7: 0, d30: 0 });
    });
    rows.sort((a, b) => b.d30 - a.d30 || b.total - a.total);

    const sum = k => rows.reduce((n, r) => n + r[k], 0);
    const dailyTotals = days.map((_, i) => rows.reduce((n, r) => n + r.series[i], 0));
    const arcade = stats[ARCADE_ID];
    const arcade7 = arcade ? week.reduce((n, d) => n + (arcade.daily[d] || 0), 0) : 0;

    const tile = (label, value, sub) => `<div class="an-tile"><span class="an-tile-v">${value}</span>
        <span class="an-tile-l">${label}</span>${sub ? `<span class="an-tile-s">${sub}</span>` : ''}</div>`;

    el.innerHTML = `
        <div class="an-head">
            <p class="an-note">Plays count each time a game is opened in a new tab. Players count different devices. Days are Pacific time.</p>
            <button type="button" class="an-refresh" id="an-refresh">↻ Refresh</button>
        </div>
        <div class="an-tiles">
            ${tile('Plays today', fmt(sum('today')))}
            ${tile('Last 7 days', fmt(sum('d7')))}
            ${tile('Last 30 days', fmt(sum('d30')))}
            ${tile('All-time plays', fmt(sum('total')), fmt(sum('devices')) + ' players')}
            ${tile('Arcade visits, 7 days', fmt(arcade7), arcade ? fmt(arcade.total) + ' all-time' : '')}
        </div>
        <h3 class="an-sub">Plays per day, all games</h3>
        ${barChart(days, dailyTotals)}
        <h3 class="an-sub">By game</h3>
        <div class="an-table-wrap"><table class="an-table">
            <thead><tr><th>Game</th><th class="an-today">Today</th><th>7 days</th><th>30 days</th><th class="an-trend">Last 30 days</th><th>All-time</th><th>Players</th><th class="an-last">Last played</th></tr></thead>
            <tbody>${rows.map(r => {
                const g = meta[r.id];
                const name = g ? `${g.icon} ${esc(g.title)}` : `<span class="an-muted">${esc(r.id)} (not on the games list)</span>`;
                return `<tr${r.total ? '' : ' class="an-zero"'}>
                    <td class="an-game">${name}</td>
                    <td class="an-today">${fmt(r.today)}</td><td>${fmt(r.d7)}</td><td><b>${fmt(r.d30)}</b></td>
                    <td class="an-trend">${sparkline(r.series, g ? g.color : '#94a3b8')}</td>
                    <td>${fmt(r.total)}</td><td>${fmt(r.devices)}</td><td class="an-muted an-last">${ago(r.last)}</td></tr>`;
            }).join('')}</tbody>
        </table></div>`;

    el.querySelector('#an-refresh').addEventListener('click', () => render(el, games));
}

window.HTI_ANALYTICS = { render };
window.dispatchEvent(new Event('hti:analytics-ready'));
