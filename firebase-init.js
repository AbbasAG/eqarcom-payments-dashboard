// Firebase SDK imports (ES modules from CDN)
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.0/firebase-app.js';
import { getAuth, onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword, signOut, sendPasswordResetEmail, sendEmailVerification }
  from 'https://www.gstatic.com/firebasejs/10.14.0/firebase-auth.js';
import { getFirestore, doc, getDoc, setDoc, getDocs, collection, updateDoc, deleteDoc }
  from 'https://www.gstatic.com/firebasejs/10.14.0/firebase-firestore.js';
import { getStorage, ref as storageRef, getBlob, uploadBytes, getMetadata }
  from 'https://www.gstatic.com/firebasejs/10.14.0/firebase-storage.js';

// ── Firebase config ──
// Note: API keys for Firebase web apps are public by design. Access control
// is enforced by Firestore + Storage security rules and (recommended)
// API-key HTTP-referrer restrictions in Google Cloud Console.
const firebaseConfig = {
  apiKey: "AIzaSyBtjQE76mHJGVCIDqlkVuVXq_01ogM7lqw",
  authDomain: "eqarcom-dashboard.firebaseapp.com",
  projectId: "eqarcom-dashboard",
  storageBucket: "eqarcom-dashboard.firebasestorage.app",
  messagingSenderId: "859501858708",
  appId: "1:859501858708:web:ae32ef5ce5541cf0ab0981"
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const storage = getStorage(app);

const ADMIN_EMAIL = 'abbas.hayat@al-ghurair.com';

// ── Secure data fetch helpers ─────────────────────────────────
// All sensitive extracts live under /private/ in Cloud Storage.
// Reads require an authenticated user with the right permission flag
// (enforced in storage.rules). Returns { text, updated } where `updated`
// is a Date taken from the object's metadata.
// Downloaded with fetch() rather than getBlob(). getBlob() issues an XHR that
// fails on larger objects — data.json at 12.7 MB failed every attempt, retried
// for the SDK's full 2-minute budget and threw storage/retry-limit-exceeded,
// while a plain fetch() of the same object completes in ~3 s. tickets.json at
// 4.3 MB still worked, so the symptom only appears once an extract grows.
//
// This is NOT getDownloadURL(): that mints a token that bypasses storage.rules.
// Here the Firebase ID token is sent as the Authorization header, so the rules
// are still evaluated server-side exactly as they were for getBlob().
async function fetchPrivateText(path) {
  const r = storageRef(storage, path);
  const user = auth.currentUser;
  if (!user) {
    const err = new Error('Not signed in.');
    err.code = 'storage/unauthenticated';
    throw err;
  }
  const [token, meta] = await Promise.all([user.getIdToken(), getMetadata(r)]);
  const url = 'https://firebasestorage.googleapis.com/v0/b/'
            + firebaseConfig.storageBucket
            + '/o/' + encodeURIComponent(path) + '?alt=media';
  const resp = await fetch(url, { headers: { Authorization: 'Firebase ' + token } });
  if (!resp.ok) {
    const err = new Error('Storage download failed: HTTP ' + resp.status);
    err.code = 'storage/http-' + resp.status;
    throw err;
  }
  return {
    text: await resp.text(),
    updated: meta.updated ? new Date(meta.updated) : null
  };
}
async function fetchPrivateJson(path) {
  const { text, updated } = await fetchPrivateText(path);
  return { json: JSON.parse(text), updated };
}

export {
  auth, db, storage, ADMIN_EMAIL,
  onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword, signOut, sendPasswordResetEmail, sendEmailVerification,
  doc, getDoc, setDoc, getDocs, collection, updateDoc, deleteDoc,
  storageRef, getBlob, uploadBytes, getMetadata,
  fetchPrivateText, fetchPrivateJson
};
