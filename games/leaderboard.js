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

// Initialize Analytics only if supported/unblocked by the browser
isSupported().then((supported) => {
    if (supported) getAnalytics(app);
}).catch(() => {});

window.HTI_LEADERBOARD = {
    // Fetch Top N scores for a game (e.g., 'peakshred', 'paper', 'fire')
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

    // Submit a new score
    async submitScore(gameId, playerName, score) {
        const cleanName = (playerName || 'AAA').trim().toUpperCase().slice(0, 12);
        const cleanScore = Math.floor(Number(score) || 0);
        if (cleanScore <= 0) return null;

        return await addDoc(scoresCol, {
            gameId,
            playerName: cleanName,
            score: cleanScore,
            createdAt: serverTimestamp()
        });
    }
};