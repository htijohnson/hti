// hti/games/leaderboard.js
import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js';
import { getAnalytics, isSupported } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-analytics.js';
import {
    getFirestore,
    collection,
    addDoc,
    query,
    where,
    orderBy,
    limit,
    getDocs,
    serverTimestamp
} from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js';

const firebaseConfig = {
    apiKey: "AIzaSyA_E4vgsT8IAPkhc5r546z4VkYfLsbWYeU",
    authDomain: "hti-arcade.firebaseapp.com",
    projectId: "hti-arcade",
    storageBucket: "hti-arcade.firebasestorage.app",
    messagingSenderId: "81010822646",
    appId: "1:81010822646:web:f3a6d453492dc7066d4bd7",
    measurementId: "G-8XJTQNQQ0Z"
};

const app = initializeApp(firebaseConfig);
const db = getFirestore(app);
const scoresCol = collection(db, 'high_scores');

isSupported().then((supported) => {
    if (supported) getAnalytics(app);
}).catch(() => {});

// Blocked words & staff-impersonation terms (checked against leetspeak-normalized text)
const BLOCKED_TERMS = [
    'FUCK', 'SHIT', 'BITCH', 'CUNT', 'DICK', 'COCK', 'PUSSY', 'WHORE', 'SLUT',
    'NIGGA', 'NIGGER', 'FAG', 'FAGGOT', 'RETARD', 'SPIC', 'CHINK', 'KIKE', 'NAZI',
    'HITLER', 'RAPE', 'PORN', 'PENIS', 'VAGINA', 'CUM', 'JIZZ', 'TITS', 'BOOBS',
    'ASSHOLE', 'BASTARD', 'DAMN', 'PISS', 'WANKER', 'TWAT', 'ADMIN', 'MODERATOR', 'STAFF'
];

function normalizeForFilter(str) {
    return str
        .replace(/0/g, 'O')
        .replace(/[1!|]/g, 'I')
        .replace(/3/g, 'E')
        .replace(/[4@]/g, 'A')
        .replace(/[5$]/g, 'S')
        .replace(/7/g, 'T')
        .replace(/8/g, 'B')
        .replace(/[^A-Z]/g, '');
}

function sanitizeName(rawName) {
    // 1. Uppercase and keep only A-Z, 0-9, spaces, underscores, and hyphens
    let cleaned = String(rawName || '')
        .toUpperCase()
        .replace(/[^A-Z0-9 _-]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 12);

    if (!cleaned) {
        return 'PLAYER';
    }

    // 2. Check normalized letters against blocked terms
    const collapsed = normalizeForFilter(cleaned);
    const hasBlockedTerm = BLOCKED_TERMS.some((term) => collapsed.includes(term));

    if (hasBlockedTerm) {
        return 'PLAYER';
    }

    return cleaned;
}

window.HTI_LEADERBOARD = {
    sanitizeName,

    // Fetch Top N scores for a game (e.g., 'fire', 'cops', 'peakshred', 'paper')
    async getTopScores(gameId, maxResults = 10) {
        const q = query(
            scoresCol,
            where('gameId', '==', gameId),
            orderBy('score', 'desc'),
            limit(maxResults)
        );
        const snapshot = await getDocs(q);
        return snapshot.docs.map(doc => doc.data());
    },

    // Submit a new score with sanitized username
    async submitScore(gameId, playerName, score) {
        const cleanName = sanitizeName(playerName);
        const cleanScore = Math.floor(Number(score) || 0);
        if (cleanScore <= 0) return null;

        await addDoc(scoresCol, {
            gameId,
            playerName: cleanName,
            score: cleanScore,
            createdAt: serverTimestamp()
        });

        return { playerName: cleanName, score: cleanScore };
    }
};