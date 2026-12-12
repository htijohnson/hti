// hti/games/scoreboard.js
// Shared leaderboard UI for HTI Arcade games (classic script, load before leaderboard.js).
//
//   const SB = HTI_SCOREBOARD_UI.create({
//       gameId: 'whisker', boardName: 'Whisker Top', defaultName: 'MILLIE',
//       getScore: () => total(), onOpen: () => {}, onPosted: () => {}
//   });
//   SB.showVictory(score); SB.showDefeat(score); SB.resetRound();
//
// It uses these element ids when they exist on the page:
//   btn-leaderboard, btn-start-lb, overlay-leaderboard, modal-lb-list, btn-close-lb,
//   victory-name-input, victory-submit-btn, victory-lb-status,
//   defeat-submit-wrap, defeat-name-input, defeat-submit-btn, defeat-lb-status, defeat-lb-list
//
// Reads and writes go through window.HTI_LEADERBOARD (leaderboard.js). Signed-in
// arcade players (account.js) always post under their own username.
(function () {
    'use strict';

    const $ = (id) => document.getElementById(id);

    function esc(s) {
        return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    // leaderboard.js is a module, so it may not be ready when a game first asks.
    function waitForLeaderboard(ms = 6000) {
        if (window.HTI_LEADERBOARD) return Promise.resolve(window.HTI_LEADERBOARD);
        return new Promise((resolve) => {
            const t0 = Date.now();
            const tick = () => {
                if (window.HTI_LEADERBOARD) return resolve(window.HTI_LEADERBOARD);
                if (Date.now() - t0 > ms) return resolve(null);
                setTimeout(tick, 100);
            };
            tick();
        });
    }

    function create(cfg) {
        const gameId = cfg.gameId;
        const boardName = cfg.boardName || 'Top';
        const defaultName = (cfg.defaultName || 'PLAYER').toUpperCase();
        const nameKey = 'hti_callsign_' + gameId;
        let posted = false;
        let roundScore = 0;

        const getSaved = () => { try { return localStorage.getItem(nameKey) || ''; } catch (e) { return ''; } };
        const setSaved = (n) => { try { localStorage.setItem(nameKey, n); } catch (e) {} };

        function renderRows(el, scores) {
            if (!scores || !scores.length) {
                el.innerHTML = '<div class="lb-row"><span></span><span class="lb-name">No scores yet. Be the first!</span><span></span></div>';
                return;
            }
            el.innerHTML = scores.map((s, i) =>
                `<div class="lb-row${i === 0 ? ' top-1' : ''}"><span>#${i + 1}</span>` +
                `<span class="lb-name">${esc(s.playerName || 'PLAYER')}</span>` +
                `<span class="lb-score">${Number(s.score || 0).toLocaleString()}</span></div>`
            ).join('');
        }

        async function loadInto(el, count) {
            if (!el) return;
            el.innerHTML = '<div class="lb-row"><span></span><span class="lb-name">Loading…</span><span></span></div>';
            const lb = await waitForLeaderboard();
            if (!lb) { el.innerHTML = '<div class="lb-row"><span></span><span class="lb-name">Leaderboard offline.</span><span></span></div>'; return; }
            try {
                renderRows(el, await lb.getTopScores(gameId, count));
            } catch (e) {
                el.innerHTML = '<div class="lb-row"><span></span><span class="lb-name">Could not load scores. Check connection.</span><span></span></div>';
            }
        }

        function openModal() {
            if (cfg.onOpen) try { cfg.onOpen(); } catch (e) {}
            const ov = $('overlay-leaderboard');
            if (!ov) return;
            ov.classList.remove('hidden');
            loadInto($('modal-lb-list'), 10);
        }

        function closeModal() {
            const ov = $('overlay-leaderboard');
            if (ov) ov.classList.add('hidden');
        }

        function setButtons(text, disabled) {
            ['victory-submit-btn', 'defeat-submit-btn'].forEach((id) => {
                const b = $(id);
                if (b) { b.textContent = text; b.disabled = disabled; }
            });
        }

        async function submit(which) {
            const input = $(which + '-name-input');
            const btn = $(which + '-submit-btn');
            const status = $(which + '-lb-status');
            const score = Math.floor(Number(cfg.getScore ? cfg.getScore() : roundScore) || 0);
            if (posted || score <= 0 || !btn) return;

            btn.disabled = true;
            btn.textContent = 'SAVING...';
            if (status) status.textContent = '';

            const lb = await waitForLeaderboard();
            if (!lb) {
                btn.disabled = false;
                btn.textContent = 'RETRY';
                if (status) status.textContent = 'Leaderboard offline.';
                return;
            }

            const rawName = ((input && input.value) || '').trim().toUpperCase() || defaultName;
            try {
                const res = await lb.submitScore(gameId, rawName, score);
                const saved = (res && res.playerName) || rawName;
                if (input && !input.readOnly) { input.value = saved; setSaved(saved); }
                posted = true;
                setButtons('POSTED ✓', true);
                if (status) status.textContent = `Saved ${saved} (${score.toLocaleString()} pts) to ${boardName} 10!`;
                if (cfg.onPosted) try { cfg.onPosted(); } catch (e) {}
                if (which === 'defeat') loadInto($('defeat-lb-list'), 5);
            } catch (err) {
                btn.disabled = false;
                btn.textContent = 'RETRY';
                if (status) {
                    status.textContent = (err && err.code === 'hti/name-reserved')
                        ? 'That name belongs to a registered player. Sign in, or pick another name.'
                        : 'Failed to submit score. Try again.';
                }
                console.warn('[scoreboard] submit failed:', err);
            }
        }

        function prepare(which, score) {
            roundScore = score;
            const input = $(which + '-name-input');
            const btn = $(which + '-submit-btn');
            const status = $(which + '-lb-status');
            if (input && !input.readOnly) input.value = getSaved();
            if (status) status.textContent = posted ? '' : (score > 0 ? '' : 'Score 0, nothing to post this time.');
            if (btn) {
                btn.disabled = posted || score <= 0;
                btn.textContent = posted ? 'POSTED ✓' : (which === 'defeat' ? 'SAVE SCORE' : 'POST SCORE');
            }
        }

        // Wire up buttons
        ['btn-leaderboard', 'btn-start-lb'].forEach((id) => { const b = $(id); if (b) b.addEventListener('click', openModal); });
        const closeBtn = $('btn-close-lb');
        if (closeBtn) closeBtn.addEventListener('click', closeModal);
        const ov = $('overlay-leaderboard');
        if (ov) ov.addEventListener('click', (e) => { if (e.target === ov) closeModal(); });
        ['victory', 'defeat'].forEach((which) => {
            const b = $(which + '-submit-btn');
            if (b) b.addEventListener('click', () => submit(which));
            const inp = $(which + '-name-input');
            if (inp) inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(which); });
        });

        return {
            open: openModal,
            close: closeModal,
            showVictory(score) { prepare('victory', score); },
            showDefeat(score) { prepare('defeat', score); loadInto($('defeat-lb-list'), 5); },
            resetRound() { posted = false; roundScore = 0; setButtons('POST SCORE', false); }
        };
    }

    window.HTI_SCOREBOARD_UI = { create };
})();
