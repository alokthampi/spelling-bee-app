let words = [];
let filteredWords = [];
let currentIndex = -1;
let currentItem = null;               // canonical selected word

const USER_ID = "nikku";
const SESSIONS_KEY = "_practiceSessions"; // practice test summaries, same doc
const MAX_MISSPELLINGS = 3;

/* ---------------------------
   Line icons: the <symbol id="i-…"> set at the top of index.html's <body>.
   iconSvg() is for HTML strings; iconEl() / setIconText() for elements whose
   text is set by script (the label goes in as plain text, never as HTML).
--------------------------- */
function iconSvg(name) {
  return `<svg class="ic" aria-hidden="true"><use href="#i-${name}"/></svg>`;
}

function iconEl(name) {
  const template = document.createElement("template");
  template.innerHTML = iconSvg(name);
  return template.content.firstChild;
}

// e.g. setIconText(button, "repeat", "Practice 3 missed words")
function setIconText(el, name, text) {
  el.replaceChildren(iconEl(name), document.createTextNode(text));
}

/* ---------------------------
   Speech setup (FORCE AMERICAN)
--------------------------- */
let americanVoice = null;
// Not every browser exposes speech synthesis (some in-app/mobile webviews don't)
const synth = window.speechSynthesis || null;

function loadAmericanVoice() {
  if (!synth) return;
  const voices = synth.getVoices();
  if (!voices.length) return;

  americanVoice =
    voices.find(v => v.lang === "en-US" && v.name.includes("Samantha")) ||
    voices.find(v => v.lang === "en-US" && v.name.includes("Alex")) ||
    voices.find(v => v.lang === "en-US") ||
    null;
}

if (synth) synth.onvoiceschanged = loadAmericanVoice;

// iPad/iPhone Safari blocks the device voice after a page load until something
// is spoken directly from a tap. After a word's recording it isn't (the tap is
// over by then), so the first tap anywhere says a silent nothing to unblock it.
function unlockDeviceVoice(event) {
  if (!event.isTrusted) return; // a click made by script doesn't count as a tap
  document.removeEventListener("click", unlockDeviceVoice, true);
  const silent = new SpeechSynthesisUtterance(" ");
  silent.volume = 0;
  synth.speak(silent);
}
if (synth) document.addEventListener("click", unlockDeviceVoice, true);

/* ---------------------------
   Firestore helpers
--------------------------- */
const FIRESTORE_URL = "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";

// Never let a slow or failing Firestore connection block the word list
function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms))
  ]);
}

/* Where progress is stored. A Firestore document can't grow past 1 MB, so
   progress is spread over many small documents in the "progress" collection.
   Each holds one slice, under the same field names the app uses in memory:
     nikku__regional_a        { regional: { word: progress } }  one per scope + first letter
     nikku__sessions_2026-11  { _practiceSessions: [ … ] }     one per month (test end)
     nikku__timelog_2026-11   { _timeLog: { id: sitting } }     one per month (sitting start)
     nikku__savedtests        { _savedPracticeTests: { id: test } }
     nikku__settings          { _settings: { … } }
   Loading reads them all with one query and merges them into `progressData`,
   which keeps the shape the single document used to have.
   The original single document ("nikku") is still read underneath, so
   progress saved there (before the split, or by an old copy of the app still
   open somewhere) keeps showing until migrate_progress_split.py folds it in.
   migrate_progress_split.py and GitBackup.py must split the same way. */
const PART_PREFIX = `${USER_ID}__`;

// "regional_a"; words that don't start with a-z (after dropping accents) go in "_other"
function letterPart(scope, word) {
  const first = String(word).normalize("NFD").charAt(0).toLowerCase();
  return `${scope}_${/[a-z]/.test(first) ? first : "other"}`;
}

// "2026-11" from an ISO date
function monthOf(iso) {
  const match = /^\d{4}-\d{2}/.exec(iso || "");
  return match ? match[0] : "undated";
}

function isPlainMap(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Merges like Firestore's own merge: maps field by field, anything else replaced
function mergeInto(target, source) {
  Object.entries(source || {}).forEach(([key, value]) => {
    if (isPlainMap(value)) mergeInto(isPlainMap(target[key]) ? target[key] : (target[key] = {}), value);
    else target[key] = value;
  });
  return target;
}

// The original document first, then the slices (which are newer) over it.
// Practice sessions are the one list split across documents: joined, oldest first.
function assembleProgress(legacyData, parts) {
  const data = {};
  const sessions = [];
  const add = source => {
    const { [SESSIONS_KEY]: list, ...rest } = source || {};
    if (Array.isArray(list)) sessions.push(...list);
    mergeInto(data, rest);
  };
  add(legacyData);
  parts.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).forEach(([, part]) => add(part));
  data[SESSIONS_KEY] = sessions.sort((a, b) =>
    String(a.at || a.startedAt || "").localeCompare(String(b.at || b.startedAt || "")));
  return data;
}

// All progress, fetched once and kept in sync by saves, so switching scope
// doesn't go back to Firestore (which can be slow on mobile Safari)
let progressData = null;
// true while progressData is this device's offline copy, not the server's
let progressFromCache = false;
// Saved tests still in the original document: discarding one must remove it there too
let legacySavedTestIds = new Set();
// Which document holds each practice session, { part: [sessions] } (null = the
// original document), so Start over can rewrite just the lists it changes
let sessionDocs = new Map();

async function progressRefs() {
  const fs = await import(FIRESTORE_URL);
  return {
    fs,
    legacy: fs.doc(window.db, "progress", USER_ID),
    parts: fs.query(
      fs.collection(window.db, "progress"),
      fs.where(fs.documentId(), ">=", PART_PREFIX),
      fs.where(fs.documentId(), "<", PART_PREFIX + String.fromCharCode(0xf8ff) /* highest character: every id starting with the prefix */)
    )
  };
}

// Resolves to all saved progress, or null if it couldn't be loaded at all.
// `fromServer` skips the copy already in memory (used when retrying).
async function fetchProgressDoc(fromServer = false) {
  if (progressData && !fromServer) return progressData;
  if (!window.db) return null;
  const { fs, legacy, parts } = await progressRefs();
  let legacySnap, partsSnap;
  try {
    // Includes this device's saves Firestore hasn't confirmed yet
    [legacySnap, partsSnap] = await withTimeout(Promise.all([fs.getDoc(legacy), fs.getDocs(parts)]), 15000);
    progressFromCache = false;
  } catch (err) {
    console.warn("Could not load saved progress:", err);
    if (progressData) return progressData; // a retry failed: keep what's shown
    // Offline: what this device last had, plus its unsent saves
    try {
      [legacySnap, partsSnap] = await Promise.all([fs.getDocFromCache(legacy), fs.getDocsFromCache(parts)]);
      progressFromCache = true;
    } catch {
      return null;
    }
  }
  const legacyData = legacySnap.exists() ? legacySnap.data() : null;
  legacySavedTestIds = new Set(Object.keys(legacyData?.[SAVED_TESTS_KEY] || {}));
  sessionDocs = new Map();
  if (Array.isArray(legacyData?.[SESSIONS_KEY])) sessionDocs.set(null, legacyData[SESSIONS_KEY].slice());
  partsSnap.docs.forEach(snap => {
    const list = snap.data()[SESSIONS_KEY];
    if (Array.isArray(list)) sessionDocs.set(snap.id.slice(PART_PREFIX.length), list.slice());
  });
  progressData = assembleProgress(legacyData, partsSnap.docs.map(snap => [snap.id, snap.data()]));
  if (!progressFromCache) recoverLocalOnlySavedTests(progressData);
  applyUnsentSavedTests(progressData);
  applyUnsentAttempts(progressData);
  return progressData;
}

// One-time: before unsent saved tests were tracked, a test saved while offline
// stayed only in this browser's copy and was hidden by the server's list after
// a refresh. Treat any such test as unsent so it comes back and is uploaded.
const SAVED_TESTS_RECOVERED = "spellingBeeSavedTestsRecovered";

function recoverLocalOnlySavedTests(data) {
  try {
    if (localStorage.getItem(SAVED_TESTS_RECOVERED)) return;
    const local = JSON.parse(localStorage.getItem(SAVED_TESTS_LOCAL)) || {};
    const server = data[SAVED_TESTS_KEY] || {};
    Object.entries(local).forEach(([id, test]) => {
      if (test && !(id in server)) setUnsentSavedTest(id, test);
    });
    localStorage.setItem(SAVED_TESTS_RECOVERED, "1");
  } catch {
    // storage unavailable: nothing to recover
  }
}

/* Every progress write goes through here, merged into one slice ("regional_a",
   "settings", …; null = the original document). Firestore only resolves a
   write once the server has it, so `unconfirmedWrites` counts saves still
   waiting on the network; after a few seconds a banner says so. */
let unconfirmedWrites = 0;
let unsavedBannerTimer = null;
const UNSAVED_BANNER_DELAY_MS = 4000;

async function writeProgressPart(part, data) {
  return writeProgressDoc(part ? PART_PREFIX + part : USER_ID, data);
}

// Any document in "progress" by its full id (saved results use their own ids)
async function writeProgressDoc(docId, data) {
  const { doc, setDoc } = await import(FIRESTORE_URL);
  unconfirmedWrites++;
  updateUnsavedBanner();
  try {
    await setDoc(doc(window.db, "progress", docId), data, { merge: true });
  } catch (err) {
    // Rejected by the server (not a network drop, which just waits): this save
    // is gone for good, so say so instead of failing silently
    showSaveFailed(err);
    throw err;
  } finally {
    unconfirmedWrites--;
    updateUnsavedBanner();
  }
}

function updateUnsavedBanner() {
  const banner = document.getElementById("unsavedBanner");
  if (!banner) return;
  if (!unconfirmedWrites && !unsentAttempts().length) {
    clearTimeout(unsavedBannerTimer);
    unsavedBannerTimer = null;
    banner.hidden = true;
    return;
  }
  if (!banner.hidden || unsavedBannerTimer) return;
  unsavedBannerTimer = setTimeout(() => {
    unsavedBannerTimer = null;
    if (!unconfirmedWrites && !unsentAttempts().length) return;
    document.getElementById("unsavedBannerText").textContent = window.dbPersistent
      ? "No connection — your progress is kept on this device and will upload when you're back online."
      : "No connection — your latest progress isn't saved yet. Don't refresh or close the app until this message goes away.";
    banner.hidden = false;
  }, UNSAVED_BANNER_DELAY_MS);
}

function showSaveFailed(err) {
  const banner = document.getElementById("saveFailedBanner");
  if (!banner) return;
  document.getElementById("saveFailedBannerText").textContent =
    `Progress could not be saved (${err?.code || err?.message || "unknown error"}). ` +
    "Words learned or practiced now won't be kept — tell a grown-up.";
  banner.hidden = false;
}

// Without offline storage, leaving now would lose the unsent saves
window.addEventListener("beforeunload", event => {
  if ((unconfirmedWrites && !window.dbPersistent) || attemptsInMemory?.length) {
    event.preventDefault();  // asks "Leave site?" in current browsers
    event.returnValue = "";  // the same for older ones (e.g. older Safari); deprecated but harmless
  }
});

/* Merge `fields` into one word's saved progress (other fields are kept) */
async function saveProgress(scope, word, fields) {
  if (progressData) {
    const scoped = progressData[scope] || (progressData[scope] = {});
    const old = isPlainMap(scoped[word]) ? scoped[word] : {};
    scoped[word] = { ...old, ...fields };
  }
  if (!window.db) return;
  try {
    await writeProgressPart(letterPart(scope, word), { [scope]: { [word]: fields } });
  } catch (err) {
    console.warn("Could not save progress:", err);
  }
}

function saveWord(item, fields) {
  item._touched = true; // changed this session: late-arriving saved data must not overwrite it
  return saveProgress(item._scope, item.word, fields);
}

/* Practice answers. Each one is added to the word's record on the server, read
   in the same transaction, so a device that hasn't loaded the latest progress
   (offline, or open since before another device practiced) can't replace newer
   results with its own totals. Transactions need a connection, so answers wait
   in this browser until the server has them, and are laid over the progress
   doc when it loads.
   attempt = { scope, word, set, status, typed, timedOut, at } */
const UNSENT_ATTEMPTS = "spellingBeeUnsentAttempts";
const ATTEMPT_TIMEOUT_MS = 20000;
const ATTEMPT_RETRY_MS = 30000;
const RECENT_ATTEMPTS = 20;  // answer times kept per word, so one sent twice counts once
let attemptsInMemory = null; // the waiting answers, only when browser storage is unavailable
let sendingAttempts = false;
let attemptRetryTimer = null;

function unsentAttempts() {
  if (attemptsInMemory) return attemptsInMemory;
  try {
    return JSON.parse(localStorage.getItem(UNSENT_ATTEMPTS)) || [];
  } catch {
    return [];
  }
}

function setUnsentAttempts(list) {
  try {
    localStorage.setItem(UNSENT_ATTEMPTS, JSON.stringify(list));
    attemptsInMemory = null;
  } catch {
    attemptsInMemory = list; // private browsing / storage full
  }
  updateUnsavedBanner();
}

// A word's saved practice fields with one more answer, or null if it's already in them
function withAttempt(saved, attempt) {
  const practiceActivity = { ...emptyPractice(), ...saved?.practiceActivity };
  const recentAt = practiceActivity.recentAt || [];
  if (recentAt.includes(attempt.at)) return null;
  const record = { ...emptyPractice(), ...saved?.practiceSets?.[attempt.set] };
  addAttempt(practiceActivity, attempt, attempt.at);
  addAttempt(record, attempt, attempt.at);
  practiceActivity.recentAt = [...recentAt, attempt.at].slice(-RECENT_ATTEMPTS);
  return { practiceActivity, practiceSets: { [attempt.set]: record } };
}

function mergeAttempt(saved, attempt) {
  const next = withAttempt(saved, attempt);
  return next ? { ...saved, ...next, practiceSets: { ...saved?.practiceSets, ...next.practiceSets } } : saved;
}

function applyUnsentAttempts(data) {
  const unsent = unsentAttempts();
  if (!unsent.length) return;
  unsent.forEach(a => {
    const scoped = data[a.scope] || (data[a.scope] = {});
    scoped[a.word] = mergeAttempt(isPlainMap(scoped[a.word]) ? scoped[a.word] : {}, a);
  });
  sendUnsentAttempts();
}

// Puts a word's practice fields on the in-memory word and progress
function setWordPractice(item, { practiceActivity, practiceSets }) {
  item.practiceActivity = practiceActivity;
  item.practiceSets = { ...item.practiceSets, ...practiceSets };
  item.practice = combinedPractice(item.legacyPractice, practiceActivity);
  if (progressData) {
    const scoped = progressData[item._scope] || (progressData[item._scope] = {});
    const old = isPlainMap(scoped[item.word]) ? scoped[item.word] : {};
    scoped[item.word] = { ...old, practiceActivity, practiceSets: { ...old.practiceSets, ...practiceSets } };
  }
}

function saveAttempt(item, attempt) {
  item._touched = true;
  setWordPractice(item, mergeAttempt({ practiceActivity: item.practiceActivity, practiceSets: item.practiceSets }, attempt));
  setUnsentAttempts([...unsentAttempts(), attempt]);
  sendUnsentAttempts();
}

// Sends the waiting answers one at a time, oldest first
async function sendUnsentAttempts() {
  if (sendingAttempts || !window.db || !unsentAttempts().length) return;
  sendingAttempts = true;
  clearTimeout(attemptRetryTimer);
  try {
    const { doc, runTransaction } = await import(FIRESTORE_URL);
    for (let attempt; (attempt = unsentAttempts()[0]);) {
      const { scope, word, at } = attempt;
      const ref = doc(window.db, "progress", PART_PREFIX + letterPart(scope, word));
      const saved = await withTimeout(runTransaction(window.db, async transaction => {
        const server = (await transaction.get(ref)).data()?.[scope]?.[word];
        const next = withAttempt(server, attempt);
        if (next) transaction.set(ref, { [scope]: { [word]: next } }, { merge: true });
        return mergeAttempt(server, attempt);
      }), ATTEMPT_TIMEOUT_MS);
      setUnsentAttempts(unsentAttempts().filter(a => !(a.at === at && a.word === word && a.scope === scope)));
      showServerPractice(scope, word, saved);
    }
  } catch (err) {
    console.warn("Could not save practice answers yet:", err);
    if (err?.code === "permission-denied") showSaveFailed(err);
    attemptRetryTimer = setTimeout(sendUnsentAttempts, ATTEMPT_RETRY_MS);
  } finally {
    sendingAttempts = false;
  }
}

// The server's record may include answers from another device: show those too
function showServerPractice(scope, word, saved) {
  const item = words.find(w => w._scope === scope && w.word === word);
  if (!item) return;
  const before = item.practice.attempts;
  setWordPractice(item, unsentAttempts().filter(a => a.scope === scope && a.word === word).reduce(mergeAttempt, saved));
  if (item.practice.attempts === before) return;
  if (activeTab !== "practice") { // redrawing would stall her typing; Learning redraws when opened
    renderWordList();
    updateProgress();
  }
  if (currentItem === item) renderWordCardStatus();
}

window.addEventListener("online", sendUnsentAttempts);

async function savePracticeSession(session) {
  return addPracticeSessions([session]);
}

// Several sessions at once (restoring saved results), one write per month
async function addPracticeSessions(sessions) {
  if (!sessions.length) return;
  if (progressData) {
    progressData[SESSIONS_KEY] = [...(progressData[SESSIONS_KEY] || []), ...sessions]
      .sort((a, b) => String(a.at || a.startedAt || "").localeCompare(String(b.at || b.startedAt || "")));
  }
  const byPart = new Map();
  sessions.forEach(s => {
    const part = `sessions_${monthOf(s.at || s.startedAt)}`;
    byPart.set(part, [...(byPart.get(part) || []), s]);
  });
  byPart.forEach((list, part) => sessionDocs.set(part, [...(sessionDocs.get(part) || []), ...list]));
  if (!window.db) return;
  try {
    const { arrayUnion } = await import(FIRESTORE_URL);
    await Promise.all([...byPart].map(([part, list]) =>
      writeProgressPart(part, { [SESSIONS_KEY]: arrayUnion(...list) })));
  } catch (err) {
    console.warn("Could not save practice session:", err);
  }
}

// Removes every session `drop` picks, rewriting only the lists that change
async function removePracticeSessions(drop) {
  if (progressData) progressData[SESSIONS_KEY] = practiceSessions().filter(s => !drop(s));
  const writes = [];
  sessionDocs.forEach((list, part) => {
    const kept = list.filter(s => !drop(s));
    if (kept.length === list.length) return;
    sessionDocs.set(part, kept);
    if (window.db) writes.push(writeProgressPart(part, { [SESSIONS_KEY]: kept }));
  });
  try {
    await Promise.all(writes);
  } catch (err) {
    console.warn("Could not remove practice sessions:", err);
  }
}

function practiceSessions() {
  return (progressData && progressData[SESSIONS_KEY]) || [];
}

/* Practice tests saved part-way through ("Save for later"), so they can be
   resumed on any device. Stored as { id: test } so each one is saved or
   removed on its own; ending or finishing a test removes it. Also kept in
   this browser in case the progress doc can't be reached. */
const SAVED_TESTS_KEY = "_savedPracticeTests";
const SAVED_TESTS_LOCAL = "spellingBeeSavedPracticeTests";
const MAX_SAVED_TESTS = 10; // they share one document, which has to stay under Firestore's 1 MB

function savedTestsMap() {
  if (progressData) return progressData[SAVED_TESTS_KEY] || {};
  try {
    return JSON.parse(localStorage.getItem(SAVED_TESTS_LOCAL)) || {};
  } catch {
    return {};
  }
}

// Newest first
function savedPracticeTests() {
  return Object.entries(savedTestsMap())
    // The recovered School Two Bee test belonged to Class practice.
    .filter(([id, test]) => test && id !== "recovered_school_two_20261130" && savedPracticeSet(test))
    .map(([id, test]) => ({ ...test, id }))
    .sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)));
}

/* Saves and discards the server hasn't confirmed yet, { id: test | null }.
   Kept in this browser until confirmed, and laid over the progress doc when
   it loads, so a "Save for later" made while the connection was down isn't
   replaced by the server's older copy after a refresh. */
const SAVED_TESTS_UNSENT = "spellingBeeUnsentPracticeTests";

function unsentSavedTests() {
  try {
    return JSON.parse(localStorage.getItem(SAVED_TESTS_UNSENT)) || {};
  } catch {
    return {};
  }
}

function setUnsentSavedTest(id, test, confirmed = false) {
  try {
    const unsent = unsentSavedTests();
    if (!confirmed) unsent[id] = test;
    // Confirmed: forget it, unless a newer change to the same test is still waiting
    else if (id in unsent && JSON.stringify(unsent[id]) === JSON.stringify(test)) delete unsent[id];
    else return;
    localStorage.setItem(SAVED_TESTS_UNSENT, JSON.stringify(unsent));
  } catch {
    // private browsing / storage full
  }
}

function applyUnsentSavedTests(data) {
  const unsent = Object.entries(unsentSavedTests());
  if (!unsent.length) return;
  const map = { ...(data[SAVED_TESTS_KEY] || {}) };
  unsent.forEach(([id, test]) => {
    if (test) map[id] = test;
    else delete map[id];
  });
  data[SAVED_TESTS_KEY] = map;
  // Send them again (harmless if they did arrive)
  unsent.forEach(([id, test]) => sendSavedPracticeTest(id, test));
}

async function sendSavedPracticeTest(id, test) {
  if (!window.db) return;
  try {
    const { deleteField } = await import(FIRESTORE_URL);
    await writeProgressPart("savedtests", { [SAVED_TESTS_KEY]: { [id]: test || deleteField() } });
    // Saved before the split: it's also in the original document
    if (!test && legacySavedTestIds.has(id)) {
      await writeProgressPart(null, { [SAVED_TESTS_KEY]: { [id]: deleteField() } });
      legacySavedTestIds.delete(id);
    }
    setUnsentSavedTest(id, test, true);
  } catch (err) {
    console.warn("Could not save the practice test:", err);
  }
}

// `test` = null removes that saved test
async function storeSavedPracticeTest(id, test) {
  const map = { ...savedTestsMap() };
  if (test) map[id] = test;
  else delete map[id];
  if (progressData) progressData[SAVED_TESTS_KEY] = map;
  try {
    localStorage.setItem(SAVED_TESTS_LOCAL, JSON.stringify(map));
  } catch {
    // private browsing / storage full: the progress doc still has them
  }
  setUnsentSavedTest(id, test);
  await sendSavedPracticeTest(id, test);
}

/* Time log: one entry per sitting, so several in a day stay separate. Stored as
   { id: sitting } so a running sitting can be updated as it goes, and closing
   the app loses at most the word on screen.
   sitting = { kind: "learning" | "practice", startedAt, endedAt, ms, words } */
const TIME_LOG_KEY = "_timeLog";

function timeLog() {
  return (progressData && progressData[TIME_LOG_KEY]) || {};
}

async function saveSitting(id, sitting) {
  if (progressData) {
    progressData[TIME_LOG_KEY] = { ...timeLog(), [id]: sitting };
  }
  if (!window.db) return;
  try {
    await writeProgressPart(`timelog_${monthOf(sitting.startedAt)}`, { [TIME_LOG_KEY]: { [id]: sitting } });
  } catch (err) {
    console.warn("Could not save the time log:", err);
  }
}

/* ---------------------------
   Load words
--------------------------- */
// Every scope is loaded once up front; the Learning and Practice tabs each
// filter by scope in memory, and share the same word objects.
// Bump ?v= whenever a word file changes so phones don't keep a cached copy
const SCOPE_FILES = {
  school: "word_list_school.json?v=2026111002",
  regional: "word_list_regional.json?v=2026122901"
};

// School words the class is studying, shown as the "Class" scope.
// They stay school words (progress is saved under "school"); this only tags them.
const CLASS_WORDS_FILE = "2027_class_words.json?v=2026110301";
const PRONUNCIATION_FALLBACK_FILE = "pronunciation_audio/manifest.json?v=2026121301";
let pronunciationFallbacks = new Map();

function limitSyntheticPronunciations(variants) {
  if (variants.length <= 2) return variants;

  const recordings = variants.filter(variant => !variant.ipa);
  if (recordings.length >= 2) return recordings;
  if (recordings.length === 1) {
    const firstSynthetic = variants.find(variant => variant.ipa);
    return variants.filter(variant => !variant.ipa || variant === firstSynthetic);
  }

  // Prefer a change in sounds (for example, an optional r) to stress alone.
  const [first, second] = variants;
  const sounds = ipa => ipa.replace(/[ˈˌ.]/g, "");
  const different = variants.find(variant => sounds(variant.ipa) !== sounds(first.ipa));
  return [first, different ?? second];
}

async function fetchPronunciationFallbacks() {
  try {
    const response = await fetch(PRONUNCIATION_FALLBACK_FILE);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    return new Map(Object.entries(data).map(([word, entry]) => [
      word, limitSyntheticPronunciations(entry.variants),
    ]));
  } catch (err) {
    console.warn("Could not load pronunciation fallbacks:", err);
    return new Map();
  }
}

async function fetchClassWords() {
  try {
    const r = await fetch(CLASS_WORDS_FILE);
    if (!r.ok) throw new Error(`${CLASS_WORDS_FILE}: HTTP ${r.status}`);
    const data = await r.json();
    return new Set((data.words || []).map(w => w.toLowerCase()));
  } catch (err) {
    console.error("Could not load class words:", err);
    return new Set();
  }
}

// Is the word in any of the picked scopes? "class" (Class) picks the tagged school words.
function inScopes(item, scopes) {
  return scopes.includes(item._scope) || (item.classWord && scopes.includes("class"));
}

// Picked scopes by name: "School + Class"
function scopeNames(id) {
  return Array.from(document.querySelectorAll(`#${id} input[type="checkbox"]:checked`))
    .map(optionText).join(" + ");
}

function emptyPractice() {
  // history: every attempt oldest first, "c" = correct, "w" = wrong
  return { attempts: 0, correct: 0, wrong: 0, last: null, lastAt: null, history: "" };
}

// Stats and Learning combine the original history and activity recorded since
// the sets separated. Start over and Restore only change a set's own record.
function combinedPractice(legacy, activity) {
  if (!activity.attempts) return { ...legacy };
  return {
    ...activity,
    attempts: legacy.attempts + activity.attempts,
    correct: legacy.correct + activity.correct,
    wrong: legacy.wrong + activity.wrong,
    history: (legacy.history || "") + (activity.history || ""),
    days: [...(legacy.days || []), ...(activity.days || [])],
    misspellings: [...(legacy.misspellings || []), ...(activity.misspellings || [])].slice(-MAX_MISSPELLINGS)
  };
}

// Copy one word's saved Firestore progress onto the in-memory word
function applySavedProgress(item, saved) {
  const obj = typeof saved === "object" && saved ? saved : {};
  // Older saves only had result "correct"/"wrong" from the Learning tab;
  // any result there just means the word was covered.
  item.covered = typeof obj.covered === "boolean"
    ? obj.covered
    : Boolean(typeof saved === "string" ? saved : obj.result);
  item.coveredAt = item.covered ? obj.coveredAt || null : null;
  item.markedForCorrection = obj.markedForCorrection === true;
  item.correctionNote = obj.correctionNote || "";
  item.imageHidden = obj.imageHidden === true;
  applySavedPractice(item, obj);
}

function applySavedPractice(item, obj) {
  item.legacyPractice = { ...emptyPractice(), ...obj.practice };
  item.practiceActivity = { ...emptyPractice(), ...obj.practiceActivity };
  item.practice = combinedPractice(item.legacyPractice, item.practiceActivity);
  item.practiceSets = {};
  Object.keys(PRACTICE_SETS).forEach(set => {
    const record = obj.practiceSets?.[set];
    if (isPlainMap(record)) item.practiceSets[set] = { ...emptyPractice(), ...record };
  });
}

const INITIAL_PRACTICE_SET = "initial";
const PRACTICE_SETS = { initial: "Foundations", school: "School", district: "District", regional: "Regional", national: "National" };

function practiceSetOf(value) {
  return Object.prototype.hasOwnProperty.call(PRACTICE_SETS, value) ? value : null;
}

// Records without a practiceSet predate the separation and belong to Foundations.
function savedPracticeSet(record, legacySet = record.bee) {
  if (record.practiceSet != null) return practiceSetOf(record.practiceSet);
  return !legacySet || legacySet === "main" || practiceSetOf(legacySet) ? INITIAL_PRACTICE_SET : null;
}

function practiceSetName(set) {
  return PRACTICE_SETS[set];
}

function practiceSetTitle(set) {
  return set === INITIAL_PRACTICE_SET ? practiceSetName(set) : `${practiceSetName(set)} practice`;
}

// The word's results for one practice set
function practiceRecord(w, set) {
  set = practiceSetOf(set);
  const record = w.practiceSets?.[set];
  if (set !== INITIAL_PRACTICE_SET || record?.replacesLegacy) return record || emptyPractice();
  return record ? combinedPractice(w.legacyPractice, record) : w.legacyPractice;
}

// Practice sets before this one: School -> Foundations; District -> Foundations, School
function earlierSets(set) {
  const order = Object.keys(PRACTICE_SETS);
  return order.slice(0, order.indexOf(set));
}

// Spelled right at least once without "Not sure"
function spelledSurely(p) {
  return p.correct > (p.unsureCorrect || 0);
}

// Spelled wrong in any test of the set, whatever happened since. Start over
// clears the counts but keeps `everWrong`.
function everWrong(p) {
  return p.wrong > 0 || p.everWrong === true;
}

// Spelled wrong in any earlier set, whatever happened since
function wrongInEarlierSets(w, set) {
  return earlierSets(set).some(s => everWrong(practiceRecord(w, s)));
}

// Marked "Not sure" and not spelled surely since: in this set, or carried over
// from the latest earlier set that settles it
function isUnsure(w, set) {
  for (const s of [...earlierSets(set), set].reverse()) {
    const p = practiceRecord(w, s);
    if (p.unsure) return true;
    if (spelledSurely(p)) return false;
  }
  return false;
}

/* Replaces one practice set's record on many words (Start over, restoring saved
   results). `recordFor(word)` gives the new record, or null to clear it.
   One write per progress slice. Firestore merges maps key by key, so keys the
   old record had and the new one hasn't are deleted explicitly. Starting over
   or restoring Foundations replaces its original history in that set.
   Ever spelled wrong and Not sure cover every test, so they're carried over. */
async function replacePracticeRecords(set, items, recordFor) {
  set = practiceSetOf(set);
  if (!set) return;
  const { deleteField } = window.db ? await import(FIRESTORE_URL) : { deleteField: () => null };
  const withDeletes = (next, old) => {
    const out = { ...next };
    Object.keys(old || {}).forEach(key => { if (!(key in next)) out[key] = deleteField(); });
    return out;
  };
  const payloads = new Map();
  items.forEach(item => {
    const old = item.practiceSets[set];
    const next = { ...emptyPractice(), ...recordFor(item) };
    const before = practiceRecord(item, set);
    if (everWrong(before)) next.everWrong = true;
    if (before.unsure) next.unsure = true;
    if (set === INITIAL_PRACTICE_SET) next.replacesLegacy = true;
    item.practiceSets[set] = next;
    item._touched = true;
    if (progressData) {
      const scoped = progressData[item._scope] || (progressData[item._scope] = {});
      const saved = isPlainMap(scoped[item.word]) ? scoped[item.word] : {};
      scoped[item.word] = { ...saved, practiceSets: { ...saved.practiceSets, [set]: next } };
    }
    const part = letterPart(item._scope, item.word);
    const payload = payloads.get(part) || {};
    (payload[item._scope] || (payload[item._scope] = {}))[item.word] = { practiceSets: { [set]: withDeletes(next, old) } };
    payloads.set(part, payload);
  });
  if (!window.db) return;
  try {
    await Promise.all([...payloads].map(([part, payload]) => writeProgressPart(part, payload)));
  } catch (err) {
    console.warn("Could not save practice results:", err);
  }
}

function setPracticeSetDropdown(id, set) {
  const container = document.getElementById(id);
  container.querySelectorAll('input[type="radio"]').forEach(input => (input.checked = input.value === set));
  container.querySelector("summary").textContent = practiceSetName(set);
  updateDefaultButtons();
}

function pickedPracticeSet(id) {
  return document.querySelector(`#${id} input[type="radio"]:checked`)?.value;
}

function statsPracticeSet() {
  return practiceSetOf(pickedPracticeSet("statsSetFilter")) ?? INITIAL_PRACTICE_SET;
}

// Single choice, so the dropdown closes once one is picked
function wirePracticeSetDropdown(id, onChange) {
  const container = document.getElementById(id);
  container.querySelectorAll('input[type="radio"]').forEach(input => {
    input.addEventListener("change", () => {
      setPracticeSetDropdown(id, input.value);
      container.open = false;
      onChange(input.value);
    });
  });
}

function applyProgressToWords(data) {
  words.forEach(item => {
    const saved = data[item._scope]?.[item.word];
    if (!item._touched) applySavedProgress(item, saved);
    // Answers given before syncing are already in `saved` (applyUnsentAttempts)
    else if (isPlainMap(saved)) applySavedPractice(item, saved);
  });
}

async function loadWords() {
  const [progress, classWords, fallbacks, ...datasets] = await Promise.all([
    fetchProgressDoc(),
    fetchClassWords(),
    fetchPronunciationFallbacks(),
    ...Object.keys(SCOPE_FILES).map(async scope => {
      const file = SCOPE_FILES[scope];
      const data = !file ? [] : await fetch(file).then(r => {
        if (!r.ok) throw new Error(`${file}: HTTP ${r.status}`);
        return r.json();
      }).catch(err => {
        console.error("Could not load words:", err);
        return [];
      });
      return data.map((w, i) => ({
        ...w,
        _scope: scope,
        _originalIndex: i,
        covered: false,
        coveredAt: null,
        markedForCorrection: false,
        correctionNote: "",
        imageHidden: false,
        practice: emptyPractice(),
        legacyPractice: emptyPractice(),
        practiceActivity: emptyPractice(),
        practiceSets: {}
      }));
    })
  ]);

  pronunciationFallbacks = fallbacks;
  words = datasets.flat();
  // Tagged only now: classWords isn't available inside the Promise.all above
  words.forEach(w => (w.classWord = w._scope === "school" && classWords.has(w.word.toLowerCase())));
  // Default Scope / Difficulty / Results saved with the progress (from another device)
  applySavedDefaults();
  if (progress) applyProgressToWords(progress);
  // Nothing loaded, or only this device's offline copy: keep trying the server
  if (!progress || progressFromCache) retryProgressLoad();

  // Shuffle starts on (the button's aria-pressed in index.html)
  if (!shuffleRanks && document.getElementById("shuffleWordsBtn").getAttribute("aria-pressed") === "true") {
    shuffleRanks = newShuffleRanks();
  }
  applyFilter();
  if (typeof onWordsLoaded === "function") onWordsLoaded();
  // A refresh on Stats opened it before the words arrived: draw it with them now
  if (activeTab === "stats") renderStats();
  // Same for the Roots tab (its Patterns page needs the words)
  if (activeTab === "roots" && typeof renderRootsTab === "function") renderRootsTab();
}

/* ---------------------------
   Saved progress couldn't be loaded: say so, and keep retrying
--------------------------- */
let progressRetryTimer = null;
let progressRetryDelay = 3000;

function showSyncBanner(state) {
  const banner = document.getElementById("syncBanner");
  if (!banner) return;
  banner.hidden = state === "ok";
  banner.classList.toggle("loading", state === "loading");
  document.getElementById("syncBannerText").textContent = state === "loading"
    ? "Loading your saved progress…"
    : "Couldn't load your saved progress — retrying. Your words still work, and new progress is saved.";
}

function retryProgressLoad() {
  if (!window.db) return; // Firebase itself didn't load; nothing to retry
  showSyncBanner("failed");
  clearTimeout(progressRetryTimer);
  progressRetryTimer = setTimeout(retryProgressNow, progressRetryDelay);
  progressRetryDelay = Math.min(progressRetryDelay * 2, 30000);
}

async function retryProgressNow() {
  clearTimeout(progressRetryTimer);
  showSyncBanner("loading");
  const progress = await fetchProgressDoc(true);
  if (!progress || progressFromCache) {
    retryProgressLoad();
    return;
  }
  showSyncBanner("ok");
  const defaultSet = savedDefault("practiceSet");
  if (defaultSet && !practice && !sameValues(defaultSet, dropdownDefault("practiceSetFilter"))) {
    applyDefault("practiceSet", defaultSet, true);
    try { localStorage.setItem(FILTER_DEFAULTS.practiceSet.local, JSON.stringify(defaultSet)); } catch {}
  }
  applyProgressToWords(progress);
  applyFilter();
  if (currentItem) renderWordCardStatus();
  if (typeof onWordsLoaded === "function") onWordsLoaded();
  if (activeTab === "stats") renderStats();
}

/* ---------------------------
   Word status helpers (shared with practice.js)
--------------------------- */
// "correct" / "wrong" = result of the latest practice attempt; "pending" = never practiced
function practiceStatus(item) {
  return item.practice.last || "pending";
}

// Every word is in exactly one of these: "everWrong" = wrong in any attempt,
// even if right since or started over; "alwaysRight" = practiced and never
// wrong; "pending" = never practiced
function practiceGroup(item, p = item.practice) {
  if (everWrong(p)) return "everWrong";
  return p.attempts > 0 ? "alwaysRight" : "pending";
}

/* ---------------------------
   Init
--------------------------- */
document.addEventListener("DOMContentLoaded", () => {
  loadAmericanVoice();

  // Scope and Difficulty (Results and Origin are wired by wireFilterSelect)
  document.querySelectorAll(".multi-select:not(.filter-select) input[type=checkbox]").forEach(input => {
    input.addEventListener("change", event => {
      updateMultiSelectSummary(event.target.closest(".multi-select"));
      if (event.target.closest("#learningTab")) applyFilter();
      else if (event.target.closest("#statsTab")) renderStats();
    });
  });

  wireFilterSelect("resultFilter", () => {
    showAllPracticeSets();
    applyFilter();
  });
  wireFilterSelect("originFilter", applyFilter);
  wirePracticeSetDropdown("statsSetFilter", renderStats);

  // Default filters: this browser's copy now; the saved ones once progress loads.
  // The buttons' labels follow every change (updateMultiSelectSummary /
  // updateFilterSelectSummary call updateDefaultButtons).
  applySavedDefaults();
  Object.entries(FILTER_DEFAULTS).forEach(([group, { dropdowns }]) => {
    dropdowns.forEach(id => {
      document.querySelector(`#${id} .filter-default-btn`).addEventListener("click", () => makeDefault(group, id));
    });
  });
  document.getElementById("prevWordBtn").addEventListener("click", () => stepWord(-1));
  document.getElementById("nextWordBtn").addEventListener("click", () => stepWord(1));
  document.querySelectorAll(".collapse-toggle").forEach(toggle => {
    toggle.addEventListener("click", () => {
      const section = toggle.closest(".collapsible");
      const collapsed = section.classList.toggle("collapsed");
      toggle.setAttribute("aria-expanded", String(!collapsed));
    });
  });
  document.getElementById("correctionCheckbox").addEventListener("change", toggleCorrection);
  document.getElementById("correctionNote").addEventListener("change", saveCorrectionNote);
  document.getElementById("clearCoveredBtn").addEventListener("click", clearCovered);
  document.getElementById("syncRetryBtn").addEventListener("click", retryProgressNow);

  document.getElementById("searchInput").addEventListener("input", applyFilter);
  document.getElementById("clearLearningFilters").addEventListener("click", clearLearningFilters);
  document.getElementById("shuffleWordsBtn").addEventListener("click", toggleShuffle);

  document.querySelectorAll(".tab-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      if (btn.dataset.tab === "learning") showAllPracticeSets();
      switchTab(btn.dataset.tab);
    });
  });

  // Close open dropdowns when tapping anywhere outside them. pointerdown
  // (not click) because iOS Safari doesn't send clicks from plain elements.
  document.addEventListener("pointerdown", event => {
    document.querySelectorAll(".multi-select[open]").forEach(menu => {
      if (!menu.contains(event.target)) menu.open = false;
    });
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      document.querySelectorAll(".multi-select[open]").forEach(menu => (menu.open = false));
    }
  });
  // Only one dropdown open at a time
  document.querySelectorAll(".multi-select").forEach(menu => {
    menu.addEventListener("toggle", () => {
      if (!menu.open) return;
      document.querySelectorAll(".multi-select[open]").forEach(other => {
        if (other !== menu) other.open = false;
      });
    });
  });

  loadWords();
  // After practice.js has wired itself up too (its DOMContentLoaded runs after this one)
  setTimeout(restoreTab, 0);
  watchForNewVersion();
  renderLearningLetters(); // plain letters until the words load
});

/* ---------------------------
   Auto-refresh when a new version is deployed
   Nothing is checked on a timer. After GitHub Pages deploys main, the
   "Announce new version" workflow writes the deployed script versions (the
   ?v= on each script tag) to Firestore meta/version, and this page listens to
   that doc live. If they differ from the versions running here, there's new
   code. The page reloads only when nobody is mid-way through something: never
   while a test or its results are open, and only while the app is in the
   background, just reopened, or untouched for a minute (or since it loaded).
--------------------------- */
const UPDATE_IDLE_MS = 60 * 1000;
const RELOADED_FOR_KEY = "spellingBeeReloadedFor";
let updateWaiting = null;   // the newer versions, once announced
let updateRetry = null;
let lastInteraction = 0;    // 0 = not touched since the page loaded

function scriptVersions() {
  return [...document.querySelectorAll('script[src*="?v="]')].map(s => s.getAttribute("src")).join(" ");
}

function safeToReload(returning) {
  const testOpen = typeof practice !== "undefined" && practice && activeTab === "practice";
  const idle = Date.now() - lastInteraction >= UPDATE_IDLE_MS;
  return !testOpen && (document.hidden || returning || idle);
}

function reloadIfSafe(returning = false) {
  if (!updateWaiting || !safeToReload(returning)) return;
  // A reload that still brings back the old copy (cached for a few minutes)
  // must not reload again and again: one try per announced version
  try { sessionStorage.setItem(RELOADED_FOR_KEY, updateWaiting); } catch {}
  location.reload();
}

async function watchForNewVersion() {
  if (!window.db) return;
  try {
    const { doc, onSnapshot } = await import(FIRESTORE_URL);
    onSnapshot(doc(window.db, "meta", "version"), snap => {
      const live = snap.data()?.scripts;
      let triedAlready = false;
      try { triedAlready = sessionStorage.getItem(RELOADED_FOR_KEY) === live; } catch {}
      if (!live || live === scriptVersions() || triedAlready) return;
      updateWaiting = live;
      reloadIfSafe();
      // Not a good moment: look again now and then (no network, just this page's state)
      if (!updateRetry) updateRetry = setInterval(reloadIfSafe, 15 * 1000);
    }, err => console.warn("Can't watch for new versions:", err));
  } catch (err) {
    console.warn("Can't watch for new versions:", err);
  }
}

document.addEventListener("visibilitychange", () => reloadIfSafe(!document.hidden));
["pointerdown", "keydown"].forEach(type =>
  document.addEventListener(type, () => { lastInteraction = Date.now(); }, { passive: true })
);

/* ---------------------------
   Learning time: how long words stay on the card. The clock only runs on the
   Learning tab with the app on screen. A sitting ends when a test starts or
   after a long gap, and carries on through a short break.
--------------------------- */
const LEARN_IDLE_CAP_MS = 2 * 60 * 1000;     // most that counts between two taps, for a word left open
const LEARN_SITTING_GAP_MS = 10 * 60 * 1000; // back within this long = same sitting

let learnClock = null;   // word on the card: { item, since, ms }
let learnSitting = null; // { id, startedAt, lastAt, ms, words: Set }

function startLearnClock() {
  if (learnClock || activeTab !== "learning" || !currentItem || document.hidden) return;
  if (learnSitting && Date.now() - learnSitting.lastAt > LEARN_SITTING_GAP_MS) learnSitting = null;
  learnClock = { item: currentItem, since: Date.now(), ms: 0 };
}

function tickLearnClock() {
  if (!learnClock) return;
  const now = Date.now();
  learnClock.ms += Math.min(now - learnClock.since, LEARN_IDLE_CAP_MS);
  learnClock.since = now;
}

function stopLearnClock() {
  if (!learnClock) return;
  tickLearnClock();
  const { item, ms } = learnClock;
  learnClock = null;
  if (ms < 500) return; // flicking past a word

  const now = Date.now();
  if (!learnSitting) {
    learnSitting = { id: `l${now.toString(36)}`, startedAt: new Date(now - ms).toISOString(), ms: 0, words: new Set() };
  }
  learnSitting.lastAt = now;
  learnSitting.ms += ms;
  learnSitting.words.add(item);
  saveSitting(learnSitting.id, {
    kind: "learning",
    startedAt: learnSitting.startedAt,
    endedAt: new Date(now).toISOString(),
    ms: learnSitting.ms,
    words: learnSitting.words.size
  });
}

// A test between two stretches of learning makes them separate sittings
function endLearnSitting() {
  learnSitting = null;
}

["pointerdown", "keydown"].forEach(type =>
  document.addEventListener(type, tickLearnClock, { passive: true })
);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopLearnClock();
  else startLearnClock();
});

/* ---------------------------
   Tabs
--------------------------- */
let activeTab = "learning";
// The open tab is remembered for this browser tab, so a refresh comes back to it
const TAB_KEY = "spellingBeeActiveTab";

function restoreTab() {
  let tab = null;
  try { tab = sessionStorage.getItem(TAB_KEY); } catch {}
  if (tab && tab !== activeTab && document.getElementById(`${tab}Tab`)) switchTab(tab);
}

function switchTab(tab) {
  document.querySelectorAll(".tab-btn").forEach(btn =>
    btn.classList.toggle("active", btn.dataset.tab === tab)
  );
  document.querySelectorAll(".tab-panel").forEach(panel =>
    panel.classList.toggle("active", panel.id === `${tab}Tab`)
  );

  const leaving = activeTab;
  if (leaving === "learning" && tab !== "learning") stopLearnClock();
  activeTab = tab;
  try { sessionStorage.setItem(TAB_KEY, tab); } catch {}
  stopAllAudio();
  if (leaving === "practice" && tab !== "practice" && typeof leavePractice === "function") leavePractice();
  if (tab === "learning") {
    if (leaving !== "learning") applyFilter(); // words practiced meanwhile may match the filters now
    startLearnClock();
  }
  if (tab === "stats") renderStats();
  if (tab === "roots" && typeof renderRootsTab === "function") renderRootsTab();
  if (tab === "practice" && typeof openPractice === "function") openPractice();
}

// Opening Learning from a Stats tile or word shows exactly those words:
// any Origin pick there would hide some of them
let learningPracticeSet = null;

function learningPractice(word) {
  return learningPracticeSet ? practiceRecord(word, learningPracticeSet) : word.practice;
}

// Learning's results come from every practice set, except in the list a Stats
// tile opens: picking a result or tapping the Learning tab goes back to all sets
function showAllPracticeSets() {
  if (learningPracticeSet === null) return;
  learningPracticeSet = null;
  updateFilterSelectSummary("resultFilter");
  applyFilter();
  if (currentItem) renderWordCardStatus();
}

function showFilteredResults(filter, set = null) {
  learningPracticeSet = set;
  setFilterSelect("resultFilter", [filter]);
  setFilterSelect("originFilter", []);
  switchTab("learning");
  applyFilter();
  if (currentItem) renderWordCardStatus();
  const panel = openLearningWordList();
  if (panel) panel.scrollTop = 0;
}

function showWordInLearning(word, set = null) {
  learningPracticeSet = set;
  setFilterSelect("resultFilter", []);
  setFilterSelect("originFilter", []);
  document.getElementById("searchInput").value = word;
  switchTab("learning");
  applyFilter();
  const index = filteredWords.findIndex(w => w.word === word);
  if (index >= 0) selectWord(index);
}

/* ---------------------------
   Difficulty labels
--------------------------- */
function difficultyLabel(level) {
  if (level === "one") return "One Bee ⬢";
  if (level === "two") return "Two Bee ⬢⬢";
  if (level === "three") return "Three Bee ⬢⬢⬢";
  return "All Bees";
}

function selectedValues(id) {
  return Array.from(document.querySelectorAll(`#${id} input[type="checkbox"]:checked`))
    .map(input => input.value);
}

function difficultySummary(id = "difficultyFilter") {
  const levels = selectedValues(id);
  if (levels.length === 3) return "All Bees";
  return levels.map(difficultyLabel).join(", ") || "No difficulty";
}

// An option's name without its count badge: "School", not "School450"
function optionText(input) {
  return input.dataset.label || Array.from(input.parentElement.childNodes)
    .filter(node => node.nodeType === Node.TEXT_NODE)
    .map(node => node.textContent).join("").trim();
}

// Shows how many words an option would match (right-aligned, like Origin's)
function setOptionCount(input, count) {
  let badge = input.parentElement.querySelector(".option-count");
  if (!badge) {
    badge = document.createElement("span");
    badge.className = "option-count";
    input.parentElement.append(badge);
  }
  badge.textContent = count;
}

// Learning dropdown counts, each counted within the filters before it:
// Scope from every word, Difficulty within the picked scopes, Results within
// Scope + Difficulty, Origin within Scope + Difficulty + Results
function renderLearningCounts() {
  const scopes = selectedValues("scopeFilter");
  const levels = selectedValues("difficultyFilter");
  document.querySelectorAll('#scopeFilter input[type="checkbox"]').forEach(input =>
    setOptionCount(input, words.filter(w => inScopes(w, [input.value])).length));
  const inScope = words.filter(w => inScopes(w, scopes));
  document.querySelectorAll('#difficultyFilter input[type="checkbox"]').forEach(input =>
    setOptionCount(input, inScope.filter(w => w.difficulty === input.value).length));
  const base = inScope.filter(w => levels.includes(w.difficulty));
  document.querySelectorAll('#resultFilter input[type="checkbox"]').forEach(input =>
    setOptionCount(input, input.value === "all"
      ? base.length
      : base.filter(w => matchesResultFilter(w, input.value)).length));
  renderOriginOptions(LEARNING_FILTERS.origin, wordsBeforeOrigin(LEARNING_FILTERS));
}

function updateMultiSelectSummary(container) {
  const selected = Array.from(container.querySelectorAll("input:checked"));
  const summary = container.querySelector("summary");
  const kind = container.dataset.kind; // "scope" or "difficulty"
  updateDefaultButtons();
  if (!selected.length) {
    summary.textContent = kind === "scope" ? "Select scope" : "No difficulty";
    return;
  }
  if (kind === "difficulty" && selected.length === 3) {
    summary.textContent = "All Bees";
    return;
  }
  summary.textContent = selected.map(optionText).join(", ");
}

/* ---------------------------
   Results and Origin dropdowns (Learning and Practice)
   Multi-select checkboxes with an "All" option: ticking "All" clears the
   others, ticking anything else clears "All", and clearing everything goes
   back to "All".
--------------------------- */
function filterSelectValues(id) {
  return selectedValues(id).filter(value => value !== "all");
}

function updateFilterSelectSummary(id) {
  const container = document.getElementById(id);
  const selected = Array.from(container.querySelectorAll('input[type="checkbox"]:checked'))
    .filter(input => input.value !== "all");
  const names = selected.map(optionText);
  const summary = !names.length
    ? container.dataset.allText
    : names.length <= 2 ? names.join(", ") : `${names.slice(0, 2).join(", ")} +${names.length - 2}`;
  const set = id === "resultFilter" && selected.some(input =>
    input.value.startsWith("practice-") || input.value === "completed" || input.value === "not-started")
    ? learningPracticeSet : null;
  container.querySelector(".summary-text").textContent = set ? `${summary} · ${practiceSetName(set)}` : summary;
  updateDefaultButtons();
}

function setFilterSelect(id, values) {
  const container = document.getElementById(id);
  container.querySelectorAll('input[type="checkbox"]').forEach(input => {
    input.checked = values.length ? values.includes(input.value) : input.value === "all";
  });
  updateFilterSelectSummary(id);
}

/* ---------------------------
   Clear filters (Learning and Practice): back to how the page opens.
   Every dropdown goes back to its default (see "Default filters"):
   Origin, and Results unless a default was picked, go back to "All".
--------------------------- */
function resetFilterDropdowns(ids) {
  ids.forEach(id => {
    const container = document.getElementById(id);
    if (container.classList.contains("filter-select")) {
      setFilterSelect(id, dropdownDefault(id));
    } else {
      container.querySelectorAll('input[type="checkbox"]').forEach(input => (input.checked = input.defaultChecked));
      updateMultiSelectSummary(container);
    }
  });
}

function filterDropdownsAtDefault(ids) {
  return ids.every(id => {
    const container = document.getElementById(id);
    return container.classList.contains("filter-select")
      ? sameValues(filterSelectValues(id), dropdownDefault(id))
      : Array.from(container.querySelectorAll('input[type="checkbox"]')).every(input => input.checked === input.defaultChecked);
  });
}

const LEARNING_DROPDOWNS = ["scopeFilter", "difficultyFilter", "resultFilter", "originFilter"];

/* ---------------------------
   Default filters: what Learning and Practice open with, and what Clear
   filters goes back to. Scope and Difficulty defaults are shared by both
   tabs; Results is only in Learning. Saved in the settings document so they
   follow to other devices, and in this browser so the page opens with them
   before progress loads.
   Scope and Difficulty keep their default in the checkboxes' defaultChecked;
   Results keeps it on the dropdown (data-default, [] = "All words") because
   its "All" option works differently.
--------------------------- */
const SETTINGS_KEY = "_settings";
const FILTER_DEFAULTS = {
  practiceSet: {
    dropdowns: ["practiceSetFilter", "statsSetFilter"],
    setting: "defaultPracticeSet", local: "spellingBeeDefaultPracticeSet", tabs: "Practice & Stats"
  },
  scope: {
    dropdowns: ["scopeFilter", "practiceScopeFilter"],
    setting: "defaultScopes", local: "spellingBeeDefaultScopes", tabs: "Learning & Practice"
  },
  difficulty: {
    dropdowns: ["difficultyFilter", "practiceDifficultyFilter"],
    setting: "defaultDifficulty", local: "spellingBeeDefaultDifficulty", tabs: "Learning & Practice"
  },
  results: {
    dropdowns: ["resultFilter"],
    setting: "defaultResults", local: "spellingBeeDefaultResults", tabs: "Learning"
  }
};

// Scope and Difficulty need at least one ticked; Results can default to "All words" ([])
function validDefault(group, values) {
  if (group === "practiceSet") return Array.isArray(values) && values.length === 1 && Boolean(practiceSetOf(values[0]));
  return Array.isArray(values) && (values.length > 0 || group === "results");
}

function sameValues(a, b) {
  return a.length === b.length && [...a].sort().join("|") === [...b].sort().join("|");
}

function savedDefault(group) {
  const { setting, local } = FILTER_DEFAULTS[group];
  const fromDoc = progressData?.[SETTINGS_KEY]?.[setting];
  if (validDefault(group, fromDoc)) return fromDoc;
  try {
    const fromBrowser = JSON.parse(localStorage.getItem(local));
    if (validDefault(group, fromBrowser)) return fromBrowser;
  } catch {}
  return null;
}

function isFilterSelect(id) {
  return document.getElementById(id).classList.contains("filter-select");
}

// What's picked now ([] = "All" in Results and Origin)
function currentValues(id) {
  if (document.getElementById(id).classList.contains("set-select")) {
    const set = pickedPracticeSet(id);
    return set ? [set] : [];
  }
  return isFilterSelect(id) ? filterSelectValues(id) : selectedValues(id);
}

// The dropdown's default, in the same form
function dropdownDefault(id) {
  const container = document.getElementById(id);
  if (isFilterSelect(id)) {
    try {
      return JSON.parse(container.dataset.default || "[]");
    } catch {
      return [];
    }
  }
  return Array.from(container.querySelectorAll('input[type="checkbox"], input[type="radio"]'))
    .filter(input => input.defaultChecked).map(input => input.value);
}

// Makes `values` the default in every tab; `select` also picks them now
function applyDefault(group, values, select) {
  FILTER_DEFAULTS[group].dropdowns.forEach(id => {
    const container = document.getElementById(id);
    if (group === "practiceSet") {
      container.querySelectorAll('input[type="radio"]').forEach(input => { input.defaultChecked = input.value === values[0]; });
      if (select) setPracticeSetDropdown(id, values[0]);
    } else if (isFilterSelect(id)) {
      container.dataset.default = JSON.stringify(values);
      if (select) setFilterSelect(id, values);
    } else {
      container.querySelectorAll('input[type="checkbox"]').forEach(input => {
        input.defaultChecked = values.includes(input.value);
        if (select) input.checked = input.defaultChecked;
      });
      updateMultiSelectSummary(container);
    }
  });
  updateDefaultButtons();
}

// The saved defaults (progress doc, else this browser), picked now
function applySavedDefaults() {
  Object.keys(FILTER_DEFAULTS).forEach(group => {
    const values = savedDefault(group);
    if (!values) return;
    applyDefault(group, values, true);
    try { localStorage.setItem(FILTER_DEFAULTS[group].local, JSON.stringify(values)); } catch {}
  });
  updateDefaultButtons();
}

// The "Make this the default" line at the bottom of each of these dropdowns
function updateDefaultButtons() {
  Object.entries(FILTER_DEFAULTS).forEach(([group, { dropdowns, tabs }]) => {
    dropdowns.forEach(id => {
      const btn = document.querySelector(`#${id} .filter-default-btn`);
      if (!btn) return;
      const values = currentValues(id);
      const isDefault = sameValues(values, dropdownDefault(id));
      const canSave = validDefault(group, values);
      btn.disabled = isDefault || !canSave;
      const label = isDefault ? `Default for ${tabs}` : `Make this the default for ${tabs}`;
      setIconText(btn, isDefault ? "star" : "star-outline", label);
    });
  });
}

async function saveDefault(group, values) {
  const { setting, local } = FILTER_DEFAULTS[group];
  try { localStorage.setItem(local, JSON.stringify(values)); } catch {}
  if (progressData) progressData[SETTINGS_KEY] = { ...(progressData[SETTINGS_KEY] || {}), [setting]: values };
  if (!window.db) return;
  try {
    await writeProgressPart("settings", { [SETTINGS_KEY]: { [setting]: values } });
  } catch (err) {
    console.warn(`Could not save the default ${group}:`, err);
  }
}

// What's picked in this dropdown becomes the default, and every tab switches to it
function makeDefault(group, id) {
  const values = currentValues(id);
  if (!validDefault(group, values)) return;
  saveDefault(group, values);
  applyDefault(group, values, true);
  document.getElementById(id).open = false;
  if (group === "practiceSet") {
    setPracticeBee(values[0]);
    practiceFiltersChanged();
    renderStats();
    return;
  }
  applyFilter();
  if (typeof practiceFiltersChanged === "function" && !(practice && practice.index >= 0)) practiceFiltersChanged();
  else if (typeof updateClearPracticeButton === "function") updateClearPracticeButton();
  renderStats();
}

function clearLearningFilters() {
  const hadPracticeSet = learningPracticeSet !== null;
  learningPracticeSet = null;
  resetFilterDropdowns(LEARNING_DROPDOWNS);
  document.getElementById("searchInput").value = "";
  window.selectedLetters.clear();
  applyFilter();
  if (hadPracticeSet && currentItem) renderWordCardStatus();
}

function updateClearLearningButton() {
  document.getElementById("clearLearningFilters").disabled =
    learningPracticeSet === null &&
    filterDropdownsAtDefault(LEARNING_DROPDOWNS) &&
    !document.getElementById("searchInput").value.trim() &&
    !window.selectedLetters.size;
}

// Listens on the dropdown itself because Origin's options are rebuilt
function wireFilterSelect(id, onChange) {
  const container = document.getElementById(id);
  container.addEventListener("change", event => {
    const input = event.target;
    if (input.type !== "checkbox") return;
    const all = container.querySelector('input[value="all"]');
    if (input === all) {
      if (all.checked) container.querySelectorAll('input[type="checkbox"]').forEach(i => (i.checked = i === all));
      else all.checked = true; // "All" can't be unticked on its own
    } else {
      all.checked = !filterSelectValues(id).length;
    }
    updateFilterSelectSummary(id);
    onChange();
  });
}

// "Not started" vs "Completed": a word counts as completed once it's been
// opened on the Learning card or attempted in Practice
function isCompleted(item) {
  return item.covered || item.practice.attempts > 0;
}

function matchesResultFilter(w, filter) {
  switch (filter) {
    case "completed":
    case "not-started":
      return (w.covered || learningPractice(w).attempts > 0) === (filter === "completed");
    case "practice-ever-wrong": return practiceGroup(w, learningPractice(w)) === "everWrong";
    case "practice-always-right": return practiceGroup(w, learningPractice(w)) === "alwaysRight";
    case "practice-unsure": return learningPractice(w).unsure === true;
    case "practice-pending": return !learningPractice(w).attempts;
    case "correction": return w.markedForCorrection;
    default: return true;
  }
}

// Picks in the same group widen the list (Spelled wrong OR Not practiced);
// picks in different groups narrow it (Completed AND Spelled wrong)
const RESULT_GROUPS = [
  ["completed", "not-started", "correction"],
  ["practice-ever-wrong", "practice-always-right", "practice-unsure", "practice-pending"]
];

function matchesResults(w, picked) {
  return RESULT_GROUPS.every(group => {
    const chosen = group.filter(value => picked.includes(value));
    return !chosen.length || chosen.some(value => matchesResultFilter(w, value));
  });
}

// Languages in a word's origin: "Latin, French" -> ["Latin", "French"]
function originsOf(item) {
  return (item.origin || "").split(",").map(s => s.trim()).filter(Boolean);
}

// One option per language among `baseWords` (the words matching the filters
// before Origin), with counts. Picked languages stay listed (count 0) even if
// those filters no longer include them, so they can still be unticked.
function renderOriginOptions(id, baseWords) {
  const menu = document.querySelector(`#${id} .multi-select-menu`);
  const picked = filterSelectValues(id);
  const counts = new Map(picked.map(origin => [origin, 0]));
  baseWords.forEach(w => originsOf(w).forEach(o => counts.set(o, (counts.get(o) || 0) + 1)));

  const option = (value, text, count) => {
    const label = document.createElement("label");
    label.className = "multi-select-option";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = value;
    input.dataset.label = text;
    input.checked = value === "all" ? !picked.length : picked.includes(value);
    const countEl = document.createElement("span");
    countEl.className = "option-count";
    countEl.textContent = count;
    label.append(input, text, countEl);
    return label;
  };

  const scrollTop = menu.scrollTop; // rebuilt while open: don't jump to the top
  menu.replaceChildren(
    option("all", "All origins", baseWords.length),
    ...[...counts].sort((a, b) => a[0].localeCompare(b[0])).map(([o, n]) => option(o, o, n))
  );
  menu.scrollTop = scrollTop;
  updateFilterSelectSummary(id);
}

/* Shared filtering for Learning and Practice. Each tab names its own controls. */
const LEARNING_FILTERS = {
  scope: "scopeFilter", difficulty: "difficultyFilter", results: "resultFilter",
  origin: "originFilter", search: "searchInput", letters: () => window.selectedLetters
};

// Scope, Difficulty and Results: the words the Origin options are counted from
function wordsBeforeOrigin(f) {
  const scopes = selectedValues(f.scope);
  const levels = selectedValues(f.difficulty);
  const results = filterSelectValues(f.results);
  return words.filter(w =>
    inScopes(w, scopes) && levels.includes(w.difficulty) && matchesResults(w, results)
  );
}

// Every filter; `ignoreLetters` gives the words the letter buttons are counted from
function wordsMatchingFilters(f, { ignoreLetters = false } = {}) {
  const base = wordsBeforeOrigin(f);
  renderOriginOptions(f.origin, base);
  const origins = filterSelectValues(f.origin);
  const query = document.getElementById(f.search).value.toLowerCase().trim();
  const letters = f.letters();
  return base.filter(w =>
    (!origins.length || originsOf(w).some(o => origins.includes(o))) &&
    w.word.toLowerCase().includes(query) &&
    (ignoreLetters || !letters || !letters.size || letters.has(firstLetter(w.word)))
  );
}

// A word's letter-button letter, ignoring accents: "éclair" -> "E"
function firstLetter(word) {
  return word.normalize("NFD").charAt(0).toUpperCase();
}

/* Collapsed-toggle text for a letter row, e.g. "All" or "A, C" */
function updateLetterSummary(containerId, letters) {
  const summary = document.getElementById(containerId)
    ?.closest(".collapsible")
    ?.querySelector(".collapse-summary");
  if (summary) summary.textContent = letters.size ? [...letters].sort().join(", ") : "All";
}

/* ---------------------------
   Shuffle helpers
--------------------------- */
function shuffleArray(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
}


/* ---------------------------
   Shuffle (Learning word list)
   While on, every word keeps one random position, so the order doesn't
   jump around as filters change. Off goes back to the list's own order.
--------------------------- */
let shuffleRanks = null; // "scope:word" -> random position, while Shuffle is on

function wordKey(item) {
  return `${item._scope}:${item.word}`;
}

function newShuffleRanks() {
  const keys = words.map(wordKey);
  shuffleArray(keys);
  return new Map(keys.map((key, i) => [key, i]));
}

function toggleShuffle() {
  shuffleRanks = shuffleRanks ? null : newShuffleRanks();
  document.getElementById("shuffleWordsBtn").setAttribute("aria-pressed", String(!!shuffleRanks));
  applyFilter();
  document.getElementById("wordList").closest(".word-list").scrollTop = 0;
}

/* ---------------------------
   Filtering
--------------------------- */
function applyFilter() {
  // The letter buttons count every filter except the letters themselves
  const pool = wordsMatchingFilters(LEARNING_FILTERS, { ignoreLetters: true });
  const letters = window.selectedLetters;
  filteredWords = letters.size ? pool.filter(w => letters.has(firstLetter(w.word))) : pool;
  letterPool = pool;
  renderLearningLetters(pool);
  if (filterSelectValues(LEARNING_FILTERS.results).includes("practice-ever-wrong")) {
    // Most misspelled first, even while Shuffle is on; ties keep their usual order
    filteredWords.sort((a, b) => learningPractice(b).wrong - learningPractice(a).wrong);
  } else if (shuffleRanks) {
    filteredWords.sort((a, b) => (shuffleRanks.get(wordKey(a)) ?? 0) - (shuffleRanks.get(wordKey(b)) ?? 0));
  }

  // Keep the selected word highlighted if it's still in the list
  currentIndex = currentItem ? filteredWords.indexOf(currentItem) : -1;

  updateLetterSummary("letterFilter", window.selectedLetters || new Set());
  updateClearLearningButton();
  renderWordList();
  updateProgress();
}

window.applyFilters = applyFilter;

/* Learning letter buttons: each has a bar of completed (blue) vs not started
   (grey) words, like the Practice tab's letters.
   Letters combine; adding one jumps the word list to that letter's words. */
let letterPool = []; // the words the buttons were last counted from
// Letters whose words were all completed at the last draw (with that pool), so a
// letter that just reached 100% gets crowned by a bee (bee-buddy.js)
let lettersDone = { pool: null, letters: new Set() };

function renderLearningLetters(pool = letterPool) {
  const container = document.getElementById("letterFilter");
  const counts = {};
  pool.forEach(w => {
    const c = counts[firstLetter(w.word)] || (counts[firstLetter(w.word)] = { total: 0, completed: 0 });
    c.total++;
    if (isCompleted(w)) c.completed++;
  });
  const loaded = words.length > 0; // before the word lists arrive, plain letters
  const done = new Set(Object.keys(counts).filter(l => counts[l].total && counts[l].completed === counts[l].total));
  // Only when a word was completed: a filter change (new pool) isn't an achievement
  const justDone = loaded && lettersDone.pool === pool ? [...done].filter(l => !lettersDone.letters.has(l)) : [];
  lettersDone = { pool, letters: done };

  container.replaceChildren(..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").map(letter => {
    const c = counts[letter] || { total: 0, completed: 0 };
    const btn = document.createElement("button");
    btn.className = "letter-btn graded";
    btn.classList.toggle("active", window.selectedLetters.has(letter));
    btn.classList.toggle("no-words", loaded && !c.total);
    btn.append(letter);
    if (loaded) {
      btn.title = c.total
        ? `${letter}: ${c.total} word${c.total === 1 ? "" : "s"} · ${c.completed} completed · ${c.total - c.completed} not started`
        : `${letter}: no words`;
    }
    if (c.total) {
      const pct = (c.completed / c.total) * 100;
      const grade = document.createElement("span");
      grade.className = "letter-grade";
      grade.style.background =
        `linear-gradient(to right, var(--covered) 0 ${pct}%, var(--border-strong) ${pct}% 100%)`;
      btn.append(grade);
    }
    if (loaded && done.has(letter)) {
      const crown = document.createElement("span");
      crown.className = justDone.includes(letter) ? "letter-crown crown-new" : "letter-crown";
      crown.append(iconEl("crown"));
      crown.setAttribute("aria-hidden", "true");
      btn.append(crown);
      btn.title += " · all completed!";
    }
    btn.onclick = () => {
      const adding = !window.selectedLetters.has(letter);
      if (adding) window.selectedLetters.add(letter);
      else window.selectedLetters.delete(letter);
      applyFilter();
      if (adding) showLetterInWordList(letter);
    };
    return btn;
  }));
  if (typeof buddyCrownLetter === "function") {
    justDone.forEach(letter => buddyCrownLetter(container.children[letter.charCodeAt(0) - 65]));
  }
}

/* ---------------------------
   Render list
--------------------------- */
function renderWordList() {
  const list = document.getElementById("wordList");
  list.innerHTML = "";

  filteredWords.forEach((item, index) => {
    const div = document.createElement("div");
    div.className = "word-item";
    div.onclick = () => selectWord(index);

    const label = document.createElement("span");
    label.className = "wi-word";
    label.textContent = `${index + 1}. ${item.word}`;
    if (item.image_url) {
      const pic = document.createElement("span");
      pic.className = "wi-pic" + (item.imageHidden ? " hidden-pic" : "");
      pic.append(iconEl("image"));
      pic.title = item.imageHidden ? "Has a picture (hidden)" : "Has a picture";
      label.appendChild(pic);
    }
    div.appendChild(label);

    const p = learningPractice(item);
    if (p.attempts) {
      const badge = document.createElement("span");
      badge.className = "wi-badge";
      badge.textContent = `✓${p.correct} ✗${p.wrong}${p.unsure ? " ?" : ""}`;
      badge.title = `Practice: ${p.attempts} attempts, ${p.correct} correct, ${p.wrong} wrong${p.unsure ? ", marked not sure" : ""}`;
      div.appendChild(badge);
    }

    if (index === currentIndex) {
      div.classList.add("active");
    }
    // Practice results win over "completed"; a wrong latest attempt shows red
    const status = p.last;
    if (status === "wrong") div.classList.add("wrong");
    else if (status === "correct") div.classList.add("correct");
    else if (isCompleted(item)) div.classList.add("covered");

    list.appendChild(div);
  });

  document.getElementById("wordListCount").textContent = `${filteredWords.length} words`;
  updateWordNav();
}

/* ---------------------------
   Previous / next word
--------------------------- */
function updateWordNav() {
  const total = filteredWords.length;
  const hasCurrent = currentIndex >= 0;
  document.getElementById("prevWordBtn").disabled = !hasCurrent || currentIndex === 0;
  document.getElementById("nextWordBtn").disabled =
    !total || (hasCurrent && currentIndex >= total - 1);
  document.getElementById("wordPosition").textContent =
    hasCurrent ? `${currentIndex + 1} of ${total}` : total ? `— of ${total}` : "";
}

// Nothing selected (or it was filtered out): Next starts at the top
function stepWord(delta) {
  const hasCurrent = currentIndex >= 0;
  const index = hasCurrent ? currentIndex + delta : 0;
  if (index < 0 || index >= filteredWords.length) return;
  selectWord(index);
  scrollActiveWordIntoView();
}

function openLearningWordList() {
  const panel = document.querySelector("#learningTab .word-list");
  if (!panel) return;
  if (panel.classList.contains("collapsed")) {
    panel.classList.remove("collapsed");
    panel.querySelector(".collapse-toggle")?.setAttribute("aria-expanded", "true");
  }
  return panel;
}

// Show that letter's first word without reading it out and scroll the list to it.
function showLetterInWordList(letter) {
  const panel = openLearningWordList();
  if (!panel) return;
  const index = filteredWords.findIndex(w => firstLetter(w.word) === letter);
  if (index >= 0) selectWord(index, false);
  const row = document.querySelectorAll("#wordList .word-item")[index];
  if (index <= 0 || !row) {
    panel.scrollTop = 0;
    return;
  }
  const header = panel.querySelector(".word-list-header");
  const rowTop = row.getBoundingClientRect().top - panel.getBoundingClientRect().top + panel.scrollTop;
  panel.scrollTop = Math.max(0, rowTop - (header ? header.offsetHeight + 8 : 0));
}

// Scroll the list panel only, never the whole page
function scrollActiveWordIntoView() {
  const panel = document.querySelector("#learningTab .word-list");
  const row = document.querySelector("#wordList .word-item.active");
  if (!panel || !row || panel.scrollHeight <= panel.clientHeight) return;
  const rowTop = row.getBoundingClientRect().top - panel.getBoundingClientRect().top + panel.scrollTop;
  // The pinned header covers the top of the panel
  const headerHeight = panel.querySelector(".word-list-header")?.offsetHeight || 0;
  if (rowTop < panel.scrollTop + headerHeight + 8 || rowTop > panel.scrollTop + panel.clientHeight - 60) {
    panel.scrollTop = Math.max(0, rowTop - panel.clientHeight / 2);
  }
}

/* ---------------------------
   Audio helpers
--------------------------- */
// One reusable element: iOS only lets an element play without a tap after
// it has played once from a tap, so a fresh Audio() per word would be blocked
// when the Practice timer moves on by itself.
const audioPlayer = new Audio();
audioPlayer.playsInline = true;

// Recordings (and finally the device voice) still to play after the current
// one; see playWordPronunciations
let audioQueue = [];
let audioQueueTimer = null;
const MW_RECORDING_GAP_MS = 150;
const DEVICE_VOICE_GAP_MS = 600;

// A recording that hasn't started this long after being asked for is treated
// as stuck and asked for again. One entry per try; later tries wait longer, so
// a slow connection isn't cut off just before the recording arrives.
const AUDIO_TRY_TIMEOUTS_MS = [3000, 6000, 8000];
// After a failed load, the wait before the next try: an instant retry just
// fails again while the network is still dropped
const AUDIO_RETRY_PAUSES_MS = [1500, 5000];
let audioWatchdog = null;
let audioRequest = null; // { url, attempt, started } of the recording being loaded/played
// Recordings whose load was cut off before they started playing. Their request
// may still be stuck in the browser, so the next play asks for a fresh copy
// straight away. Doing it then, inside the tap, matters on iPad: Safari there
// blocks the watchdog's later retry (it isn't a tap), which left MW silent
// until the stuck request timed out.
const abandonedAudioUrls = new Set();

/* The app keeps its own copy of every MW recording in mw_audio/ (filled by
   download_mw_audio.py). On iPad, Safari's connection to MW's server sometimes
   goes dead and every recording then stayed silent for about two minutes. So
   as soon as a word appears, its recordings are downloaded from the app's own
   site into memory, and a tap plays them from there with no network at all.
   Background downloads can be cancelled and retried freely (a tap isn't needed
   for that), unlike the audio element's own loading. */
const MW_AUDIO_PREFIX = "https://media.merriam-webster.com/audio/prons/en/us/mp3/";
const SYNTHESIZED_AUDIO_URL = /^mw_audio\/(?:[a-z]|number)\/synth_[a-z0-9][a-z0-9-]*\.wav$/;
const AUDIO_MEMORY_MAX = 40;                     // recordings kept in memory
const AUDIO_COPY_TIMEOUTS_MS = [4000, 8000, 12000];
const audioMemory = new Map();                   // audio URL -> { blobUrl } (oldest first)
const unhostedAudio = new Set();                 // no copy yet (word newer than the last download)

function audioCopyPath(url) {
  if (!url || unhostedAudio.has(url)) return null;
  if (SYNTHESIZED_AUDIO_URL.test(url)) return url;
  return url.startsWith(MW_AUDIO_PREFIX) ? `mw_audio/${url.slice(MW_AUDIO_PREFIX.length)}` : null;
}

async function fetchAudioCopy(path) {
  for (let attempt = 0; ; attempt++) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), AUDIO_COPY_TIMEOUTS_MS[attempt]);
    try {
      const response = await fetch(attempt ? `${path}?r=${Date.now()}` : path, { signal: abort.signal });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      if (blob.type.startsWith("audio/")) return blob;
      return new Blob([blob], { type: path.endsWith(".wav") ? "audio/wav" : "audio/mpeg" });
    } catch (err) {
      if (attempt + 1 >= AUDIO_COPY_TIMEOUTS_MS.length) throw err;
      await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
    } finally {
      clearTimeout(timer);
    }
  }
}

// Downloads the recordings into memory (in the background; safe to call often)
function preloadAudio(urls) {
  for (const url of urls || []) {
    const path = audioCopyPath(url);
    if (!path) continue;
    const known = audioMemory.get(url);
    audioMemory.delete(url);
    if (known) {
      audioMemory.set(url, known); // now the most recently wanted
      continue;
    }
    const entry = { blobUrl: null };
    audioMemory.set(url, entry);
    const forget = () => { if (audioMemory.get(url) === entry) audioMemory.delete(url); };
    fetchAudioCopy(path).then(blob => {
      if (!blob) {
        unhostedAudio.add(url); // plays from MW until the next download adds it
        forget();
      } else if (audioMemory.get(url) === entry) {
        entry.blobUrl = URL.createObjectURL(blob);
      }
    }).catch(forget); // the tap will still try the copy, then MW
  }
  // Forget the oldest, except one that's playing right now
  for (const [url, entry] of audioMemory) {
    if (audioMemory.size <= AUDIO_MEMORY_MAX) break;
    if (entry.blobUrl && audioPlayer.src === entry.blobUrl) continue;
    if (entry.blobUrl) URL.revokeObjectURL(entry.blobUrl);
    audioMemory.delete(url);
  }
}

// Where to play a recording from: memory, else the app's copy, and on the last
// try MW itself. `fresh` adds a one-off query so it can't wait behind a stuck request.
function audioSource(url, attempt, fresh) {
  const inMemory = audioMemory.get(url)?.blobUrl;
  if (inMemory) return inMemory;
  const copy = audioCopyPath(url);
  const src = copy && attempt < AUDIO_TRY_TIMEOUTS_MS.length - 1 ? copy : url;
  return fresh ? `${src}${src.includes("?") ? "&" : "?"}r=${Date.now()}` : src;
}

function stopAllAudio() {
  if (synth) synth.cancel();
  if (typeof sfxHush === "function") sfxHush(); // sound effects never talk over a word (sfx.js)
  audioQueue = [];
  clearTimeout(audioQueueTimer);
  releaseAudio();
}

// Pausing alone leaves a half-loaded recording's request open, and the browser
// makes the next request for the same file wait behind it. That left MW audio
// silent, even when tapped, for a minute or two until the request timed out.
function releaseAudio() {
  clearTimeout(audioWatchdog);
  if (audioRequest && !audioRequest.started) abandonedAudioUrls.add(audioRequest.url);
  audioRequest = null;
  audioPlayer.pause();
  if (audioPlayer.hasAttribute("src")) {
    audioPlayer.removeAttribute("src");
    audioPlayer.load();
  }
}

// Plays one recording on the shared element (from memory when it's there; see
// audioSource). If it hasn't started in time or fails to load, it's asked for
// again under a fresh URL (so it can't queue behind a stuck request); once the
// tries run out it's skipped.
function startAudio(url, attempt = 0) {
  releaseAudio();
  preloadAudio([url]); // for next time, if it isn't in memory yet
  const fresh = attempt > 0 || abandonedAudioUrls.has(url);
  const request = audioRequest = { url, attempt, started: false };
  audioPlayer.src = audioSource(url, attempt, fresh);
  audioPlayer.play().catch(err => {
    // Blocked without a tap: retrying won't help
    if (err.name === "NotAllowedError" && audioRequest === request) clearTimeout(audioWatchdog);
  });
  audioWatchdog = setTimeout(() => audioStalled(request), AUDIO_TRY_TIMEOUTS_MS[attempt]);
}

function audioStalled(request) {
  if (audioRequest !== request) return;
  if (request.attempt + 1 < AUDIO_TRY_TIMEOUTS_MS.length) startAudio(request.url, request.attempt + 1);
  else {
    releaseAudio();
    playNextQueued();
  }
}

function playRecording(url) {
  stopAllAudio();
  startAudio(url);
}

// Play the dictionary pronunciations, then say the word with the device voice.
function playWordPronunciations(item) {
  const urls = [...new Set(wordPronunciationUrls(item))];
  const [first, ...rest] = urls;
  if (!first) {
    speakAmerican(item.word);
    return;
  }
  const gap = urls.some(url => SYNTHESIZED_AUDIO_URL.test(url))
    ? DEVICE_VOICE_GAP_MS
    : MW_RECORDING_GAP_MS;
  playRecording(first);
  audioQueue = [
    ...rest.map(url => ({ url, delay: gap })),
    { speak: item.word, delay: DEVICE_VOICE_GAP_MS },
  ];
}

function playNextQueued() {
  const next = audioQueue[0];
  if (!next) return;
  audioQueueTimer = setTimeout(() => {
    audioQueue.shift();
    if (next.speak) {
      speakAmerican(next.speak);
      return;
    }
    startAudio(next.url);
  }, next.delay);
}

audioPlayer.addEventListener("playing", () => {
  clearTimeout(audioWatchdog);
  if (audioRequest) {
    audioRequest.started = true;
    abandonedAudioUrls.delete(audioRequest.url);
  }
});
audioPlayer.addEventListener("ended", () => {
  audioRequest = null;
  playNextQueued();
});
// Errors from releasing the element (no src) aren't failed recordings
audioPlayer.addEventListener("error", () => {
  if (audioRequest && audioPlayer.hasAttribute("src")) {
    const request = audioRequest;
    clearTimeout(audioWatchdog);
    audioWatchdog = setTimeout(() => audioStalled(request), AUDIO_RETRY_PAUSES_MS[request.attempt] || 0);
  }
});

// Recorded MW pronunciations of a word, the default (MW's preferred) first.
// Older word files only have audio_url.
function recordedPronunciations(item) {
  const urls = (item?.pronunciations || []).map(p => p.audio_url).filter(Boolean);
  return urls.length ? urls : (item?.audio_url ? [item.audio_url] : []);
}

function fallbackPronunciations(item) {
  const fallback = pronunciationFallbacks.get(item?.word);
  return fallback && !recordedPronunciations(item).length ? fallback : [];
}

function wordPronunciationUrls(item) {
  const fallback = fallbackPronunciations(item);
  return fallback.length ? fallback.map(p => p.audio_url) : recordedPronunciations(item);
}

function primaryPronunciationUrl(item) {
  return wordPronunciationUrls(item)[0];
}

// Show dictionary pronunciations as written, with playback where available.
function renderPronunciations(item) {
  const el = document.getElementById("pronunciations");
  el.replaceChildren();
  const fallback = fallbackPronunciations(item);
  const list = fallback.length ? fallback : (item?.pronunciations || []);
  if (!list.length) {
    el.textContent = "—";
    return;
  }
  const defaultUrl = primaryPronunciationUrl(item);
  for (const p of list) {
    const chip = document.createElement(p.audio_url ? "button" : "span");
    chip.className = "pronunciation-chip";
    chip.replaceChildren(...(p.audio_url ? [iconEl("volume")] : []), document.createTextNode(`\\${p.written}\\`));
    if (p.label) {
      const label = document.createElement("small");
      label.textContent = p.label;
      chip.append(label);
    }
    if (p.audio_url) {
      chip.type = "button";
      chip.title = p.ipa ? "Play synthesized pronunciation" : "Play this pronunciation";
      chip.addEventListener("click", () => playRecording(p.audio_url));
      if (p.audio_url === defaultUrl) chip.classList.add("default");
    } else {
      chip.classList.add("unrecorded");
      chip.title = "Merriam-Webster gives this pronunciation but has no recording of it";
    }
    el.append(chip);
  }
}

function speakAmerican(text) {
  stopAllAudio();
  if (!synth) return;
  const u = new SpeechSynthesisUtterance(`​ ${text}`);
  u.lang = "en-US";
  u.rate = 0.85;
  if (americanVoice) u.voice = americanVoice;
  synth.speak(u);
}

/* ---------------------------
   Select word (marks it covered)
--------------------------- */
// autoplay: false shows the word without reading it out (used when picking a letter)
function selectWord(index, autoplay = true) {
  stopLearnClock();
  currentIndex = index;
  currentItem = filteredWords[index];
  startLearnClock();

  if (!currentItem.covered) setCovered(currentItem, true);

  showCardWord(currentItem.word);
  document.getElementById("difficulty").innerText =
    difficultyLabel(currentItem.difficulty);
  document.getElementById("origin").innerText =
    currentItem.origin || "—";
  document.getElementById("definition").innerText =
    currentItem.definition;
  document.getElementById("sentence").innerText =
    currentItem.sentence;
  document.getElementById("pos").innerText =
    currentItem.part_of_speech;
  renderPronunciations(currentItem);
  renderSourceBadge("definitionSource", currentItem.definition, currentItem.definition_source);
  renderSourceBadge("sentenceSource", currentItem.sentence, currentItem.sentence_source);
  renderPicture(currentItem);
  renderCardTips(currentItem);
  document.getElementById("correctionCheckbox").checked = currentItem.markedForCorrection;
  document.getElementById("correctionNote").value = currentItem.correctionNote;
  updateCorrectionNoteState(currentItem);
  renderWordCardStatus();

  updateMWButtonState(currentItem);
  followMWPage(currentItem);
  // If the MW pop-up is open when the card changes word, it shows the new word
  if (mwPanelOpen()) showMWPanel(currentItem);
  showWordVariants(currentItem);

  if (!autoplay) stopAllAudio();
  else playWordPronunciations(currentItem);

  renderWordList();
  updateProgress();
}

// Merriam-Webster definitions and sentences get their own badge; every other
// source shows as generated
// Where a definition or sentence came from: Merriam-Webster, the official
// bee study list (study_list: the 2026-2027 School Spelling Bee Study List,
// which takes its definitions from MW), or generated
const SOURCE_BADGES = {
  merriam_webster: { icon: "book", label: "Merriam-Webster", cls: "source-mw", title: "Merriam-Webster Collegiate Dictionary" },
  study_list: { icon: "book", label: "Bee study list", cls: "source-mw", title: "Official School Spelling Bee Study List" },
};
function renderSourceBadge(id, text, source) {
  const badge = document.getElementById(id);
  const kind = SOURCE_BADGES[source] ||
    { icon: "sparkle", label: "Generated", cls: "source-generated", title: "Not from Merriam-Webster" };
  badge.hidden = !text;
  setIconText(badge, kind.icon, kind.label);
  badge.className = `source-badge ${kind.cls}`;
  badge.title = kind.title;
}

// Language-of-origin tips that fit this word (spelling-help.js)
function renderCardTips(item) {
  const tips = item ? spellingTips(item) : [];
  const list = document.getElementById("spellingTips");
  document.getElementById("spellingTipsSection").hidden = !tips.length;
  renderSpellingTips(list, tips);
  // patterns.js: a Drill button on each pattern tip, and the word's roots
  if (typeof addDrillButtons === "function") addDrillButtons(list, tips, item);
  if (typeof renderWordParts === "function") renderWordParts(item);
}

// The last few misspellings from Practice, newest first, each lined up with
// the right spelling: "dashund  Missing “ch”  · Oct 11"
function renderPastMistakes(item) {
  const mistakes = (item ? learningPractice(item).misspellings || [] : []).slice().reverse();
  document.getElementById("pastMistakesSection").hidden = !mistakes.length;
  document.getElementById("pastMistakes").replaceChildren(...mistakes.map(m => {
    const steps = spellingDiff(item.word, m.typed);
    const li = document.createElement("li");
    const note = document.createElement("span");
    note.className = "pm-note";
    note.textContent = mistakeNotes(steps, 2).join(" · ");
    const when = document.createElement("span");
    when.className = "pm-when";
    const date = new Date(m.at);
    when.textContent = isNaN(date) ? "" : date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    li.append(renderSpellingDiff(steps, "got"), note, when);
    return li;
  }));
}

// The word's picture, if the word file has one. A picture can be hidden (a wrong
// or unhelpful match); that's saved with the word and can be undone.
function renderPicture(item) {
  const section = document.getElementById("pictureSection");
  section.hidden = !item?.image_url;
  if (section.hidden) return;

  const img = document.getElementById("wordPicture");
  const source = document.getElementById("pictureSource");
  const isMW = item.image_source === "merriam_webster";
  document.getElementById("pictureFrame").hidden = item.imageHidden;
  document.getElementById("pictureHiddenNote").hidden = !item.imageHidden;
  document.getElementById("togglePictureBtn").textContent =
    item.imageHidden ? "Show picture" : "Wrong or unhelpful picture? Hide it";
  setIconText(source, isMW ? "book" : "globe", isMW ? "Merriam-Webster" : "Wikipedia");
  source.href = item.image_link || item.image_url;
  source.title = item.image_credit || "";
  img.alt = `Picture of ${item.word}`;
  // A picture that no longer loads is left out instead of showing a broken image
  img.onerror = () => { if (currentItem === item) section.hidden = true; };
  if (img.getAttribute("src") !== item.image_url) img.src = item.image_url;
}

function togglePicture() {
  if (!currentItem) return;
  currentItem.imageHidden = !currentItem.imageHidden;
  saveWord(currentItem, { imageHidden: currentItem.imageHidden });
  renderPicture(currentItem);
  renderWordList();
}

document.getElementById("togglePictureBtn").addEventListener("click", togglePicture);

// The big word at the top of the card; null shows the "Select a word" placeholder
function showCardWord(word) {
  const el = document.getElementById("word");
  el.innerText = word || "Select a word";
  el.closest(".word-header").classList.toggle("empty", !word);
  el.classList.remove("word-enter");
  if (word) {
    void el.offsetWidth; // restart the fade-in for each new word
    el.classList.add("word-enter");
  }
}

/* ---------------------------
   Covered (Learning) + undo
--------------------------- */
function setCovered(item, covered) {
  // A word learned just now (not an undo): learn-bee.js counts these for its flyby
  if (covered && !item.covered && typeof learnBeeLearned === "function") learnBeeLearned();
  item.covered = covered;
  // When it was learned, for Stats > Activity; undoing clears it
  item.coveredAt = covered ? item.coveredAt || new Date().toISOString() : null;
  // Don't wait on the network before showing the word and playing audio
  saveWord(item, { covered, coveredAt: item.coveredAt });
}

// Undo an accidental tap: the word goes back to not covered
function clearCovered() {
  if (!currentItem || !currentItem.covered) return;
  setCovered(currentItem, false);
  renderWordCardStatus();
  renderWordList();
  updateProgress();
}

function renderWordCardStatus() {
  const clearBtn = document.getElementById("clearCoveredBtn");
  const history = document.getElementById("practiceHistory");
  document.getElementById("practiceHistoryLabel").textContent = learningPracticeSet
    ? `Practice history · ${practiceSetName(learningPracticeSet)}`
    : "Practice history";
  clearBtn.hidden = !currentItem?.covered;
  renderPastMistakes(currentItem);
  if (!currentItem) {
    history.textContent = "—";
    return;
  }

  const p = learningPractice(currentItem);
  history.innerHTML = "";
  if (!p.attempts) {
    history.textContent = "Not practiced yet";
    return;
  }
  history.appendChild(renderAttemptHistory(p));
}

// Group attempts by their recorded day, newest first.
function renderAttemptHistory(p) {
  const strip = document.createElement("div");
  strip.className = "history-strip";

  const count = document.createElement("span");
  count.className = "history-count";
  count.textContent = `${p.attempts} attempt${p.attempts === 1 ? "" : "s"}`;
  strip.appendChild(count);

  // Attempts saved before history was kept only have their last result
  const recorded = p.history || (p.last ? p.last.charAt(0) : "");
  const attempts = [...recorded].reverse();
  const days = p.days || [];
  const lastAt = p.lastAt ? new Date(p.lastAt) : null;
  const latestDay = lastAt && !isNaN(lastAt) ? dayNumber(lastAt) : null;
  let group;
  let groupDay;
  let dateLabel;
  attempts.forEach((result, i) => {
    // Stored days align with the newest results, even when the older dates are missing.
    const day = days[days.length - 1 - i] ?? (i === 0 ? latestDay : null);
    if (!group || groupDay !== day) {
      groupDay = day;
      dateLabel = day === null ? "Date unavailable" : dayLabel(day, { year: "numeric", month: "short", day: "numeric" });
      group = document.createElement("span");
      group.className = "history-day";
      const date = document.createElement("span");
      date.className = "history-date";
      date.textContent = dateLabel;
      group.appendChild(date);
      strip.appendChild(group);
    }
    const mark = document.createElement("span");
    const correct = result === "c";
    mark.className = `history-mark ${correct ? "correct" : "wrong"}${i === 0 ? " latest" : ""}`;
    mark.textContent = correct ? "✓" : "✗";
    const detail = i === 0 && latestDay !== null ? formatSessionDate(p.lastAt) : dateLabel;
    mark.title = `Attempt ${p.attempts - i}: ${correct ? "correct" : "wrong"} · ${detail}`;
    mark.setAttribute("aria-label", mark.title);
    group.appendChild(mark);
  });

  const untracked = p.attempts - recorded.length;
  if (untracked > 0) {
    const note = document.createElement("span");
    note.className = "history-note";
    note.textContent = `+${untracked} earlier`;
    note.title = "Attempts from before history was recorded";
    strip.appendChild(note);
  }
  if (p.unsure) {
    const note = document.createElement("span");
    note.className = "history-note history-unsure";
    setIconText(note, "question", "Not sure");
    note.title = "Clears the next time it's spelled right without “Not sure”";
    strip.appendChild(note);
  }
  return strip;
}

/* ---------------------------
   Correction flag
--------------------------- */
function toggleCorrection(event) {
  if (!currentItem) return;

  currentItem.markedForCorrection = event.target.checked;
  // Unmarking clears the comment too
  if (!currentItem.markedForCorrection) {
    currentItem.correctionNote = "";
    document.getElementById("correctionNote").value = "";
  }
  updateCorrectionNoteState(currentItem);
  saveWord(currentItem, {
    markedForCorrection: currentItem.markedForCorrection,
    correctionNote: currentItem.correctionNote
  });
  renderLearningCounts(); // "Marked for correction" count

  applyFilter();
}

function updateCorrectionNoteState(item) {
  const note = document.getElementById("correctionNote");
  if (!note) return;
  note.hidden = !item?.markedForCorrection;
}

function saveCorrectionNote(event) {
  if (!currentItem || !currentItem.markedForCorrection) return;

  currentItem.correctionNote = event.target.value;
  saveWord(currentItem, { correctionNote: currentItem.correctionNote });
}

/* ---------------------------
   Pronunciation / Text buttons
--------------------------- */
function playPrimaryPronunciation(item) {
  const url = primaryPronunciationUrl(item);
  if (url) playRecording(url);
}

function playAmericanPronunciation() {
  if (currentItem) {
    speakAmerican(currentItem.word);
  }
}

function readDefinition() {
  if (currentItem) {
    speakAmerican(currentItem.definition);
  }
}

function readSentence() {
  if (currentItem) {
    speakAmerican(currentItem.sentence);
  }
}

/* ---------------------------
   Progress
--------------------------- */
function updateProgress() {
  renderLearningLetters(); // a word just completed (or cleared) moves its letter's bar
  const total = filteredWords.length;
  const completed = filteredWords.filter(isCompleted).length;

  document.getElementById("categoryCount").innerText =
    `${difficultySummary()} — ${total} words`;

  document.getElementById("progressText").innerText =
    `${completed} / ${total} completed`;

  const fill = document.getElementById("progressBarFill");
  if (fill) {
    const pct = total ? Math.round((completed / total) * 100) : 0;
    fill.style.width = `${pct}%`;
  }

  // Opening or practicing a word moves it between Results groups
  renderLearningCounts();
  if (activeTab === "stats") renderStats();
}

/* ---------------------------
   Stats tab
--------------------------- */
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, c => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

function learningCounts(list) {
  const completed = list.filter(isCompleted).length;
  return {
    total: list.length,
    completed,
    notStarted: list.length - completed,
    correction: list.filter(w => w.markedForCorrection).length
  };
}

// "c" / "w" for the word's first attempt, or null if never practiced or it
// can't be told (mixed results from before history was kept)
function firstAttemptResult(p) {
  if (!p.attempts) return null;
  if (!p.wrong) return "c";
  if (!p.correct) return "w";
  return (p.history || "").length === p.attempts ? p.history[0] : null;
}

function practiceCounts(list) {
  const counts = {
    total: list.length, alwaysRight: 0, everWrong: 0, // practiceGroup
    pending: 0, // not attempted (since Start over; may also be in everWrong)
    unsure: 0, // marked "Not sure"
    stillWrong: 0, // ever wrong and wrong on the latest attempt
    attempts: 0, correctAttempts: 0, wrongAttempts: 0,
    firstTried: 0, firstTryCorrect: 0 // words whose first attempt is known
  };
  list.forEach(w => {
    const p = w.practice;
    if (!p.attempts) counts.pending++;
    if (practiceGroup(w) !== "pending") counts[practiceGroup(w)]++;
    if (p.unsure) counts.unsure++;
    if (practiceStatus(w) === "wrong") counts.stillWrong++;
    counts.attempts += p.attempts;
    counts.correctAttempts += p.correct;
    counts.wrongAttempts += p.wrong;

    const first = firstAttemptResult(p);
    if (first) {
      counts.firstTried++;
      if (first === "c") counts.firstTryCorrect++;
    }
  });
  return counts;
}

function percent(part, whole) {
  return whole ? `${Math.round((part / whole) * 100)}%` : "—";
}

// segments: [{ count, cls, label }]
function stackBarHtml(segments, total, small) {
  if (!total) return `<div class="${small ? "mini-bar-track" : "stack-bar"}"></div>`;
  const segs = segments
    .filter(s => s.count)
    .map(s => `<div class="stack-seg ${s.cls}" style="flex-basis:${(s.count / total) * 100}%" title="${s.label}: ${s.count}"></div>`)
    .join("");
  return `<div class="${small ? "mini-bar-track" : "stack-bar"}">${segs}</div>`;
}

function statTile(label, value, color, filter, extraClass = "", note = "") {
  const attrs = filter
    ? ` stat-filter" data-filter="${filter}" role="button" tabindex="0" title="Show these words in Learning`
    : "";
  return `
    <div class="stat-tile${extraClass ? ` ${extraClass}` : ""}${attrs}">
      <div class="stat-label">${label}</div>
      <div class="stat-value"${color ? ` style="color:${color}"` : ""}>${value}</div>
      ${note ? `<div class="stat-note">${note}</div>` : ""}
    </div>`;
}

function formatSessionDate(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return "";
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) +
    " · " + d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

// "Sep 30 · 4:07 PM – 4:19 PM · 12 min" (tests saved before start times were
// recorded say so: "ended 4:19 PM · start time not recorded")
function formatSessionTimes(session) {
  const end = new Date(session.at);
  if (isNaN(end)) return "";
  const time = d => d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const start = new Date(session.startedAt);
  const parts = [end.toLocaleDateString(undefined, { month: "short", day: "numeric" })];
  if (isNaN(start)) {
    parts.push(`ended ${time(end)}`, "start time not recorded");
  } else {
    // Time actually spent on the test; older tests only have start and end
    const ms = typeof session.activeMs === "number" ? session.activeMs : end - start;
    const minutes = Math.round(ms / 60000);
    parts.push(`${time(start)} – ${time(end)}`, minutes < 1 ? "under 1 min" : `${minutes} min`);
  }
  return parts.join(" · ");
}

// "School · All Bees · Letters A, B". Older tests only saved a description
// ("School · All Bees · A, B · Wrong + Not attempted"), so read it from that.
function formatSessionFilters(session) {
  let { scope, difficulty, letters } = session;
  const set = savedPracticeSet(session);
  if (scope === undefined && session.label) {
    const parts = session.label.split(" · ").filter(p => p !== "Retry");
    [scope, difficulty] = parts;
    const letterPart = parts.slice(2).find(p => /^[A-Z](, [A-Z])*$/.test(p));
    letters = letterPart ? letterPart.split(", ") : [];
  }
  return [
    set ? practiceSetTitle(set) : "",
    scope || "",
    difficulty || "",
    session.results || "",
    session.origins && session.origins.length ? session.origins.join(", ") : "",
    letters && letters.length ? `Letters ${letters.join(", ")}` : "All letters"
  ].filter(Boolean).join(" · ");
}

/* Stats tab filters (independent of Learning and Practice) */
const statsLetters = new Set();

function statsScopeAndLevelWords() {
  const scopes = selectedValues("statsScopeFilter");
  const levels = selectedValues("statsDifficultyFilter");
  return words.filter(w => inScopes(w, scopes) && levels.includes(w.difficulty));
}

function renderStatsLetters(pool) {
  const container = document.getElementById("statsLetterFilter");
  if (!container) return;
  container.innerHTML = "";
  updateLetterSummary("statsLetterFilter", statsLetters);

  const counts = {};
  pool.forEach(w => {
    const letter = firstLetter(w.word);
    counts[letter] = (counts[letter] || 0) + 1;
  });

  const add = (text, active, count, onclick) => {
    const btn = document.createElement("button");
    btn.className = "letter-btn";
    btn.textContent = text;
    btn.classList.toggle("active", active);
    btn.classList.toggle("no-words", !count);
    btn.title = `${count || 0} words`;
    btn.onclick = onclick;
    container.appendChild(btn);
    return btn;
  };

  add("All", !statsLetters.size, pool.length, () => {
    statsLetters.clear();
    renderStats();
  }).classList.add("all-btn");

  "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").forEach(letter => {
    add(letter, statsLetters.has(letter), counts[letter], () => {
      if (statsLetters.has(letter)) statsLetters.delete(letter);
      else statsLetters.add(letter);
      renderStats();
    });
  });
}

/* Tapping a stat opens Learning with the same Scope/Difficulty/letters */
function copyStatsFiltersToLearning() {
  [["statsScopeFilter", "scopeFilter"], ["statsDifficultyFilter", "difficultyFilter"]].forEach(([from, to]) => {
    const picked = selectedValues(from);
    document.querySelectorAll(`#${to} input[type="checkbox"]`).forEach(input => {
      input.checked = picked.includes(input.value);
    });
    updateMultiSelectSummary(document.getElementById(to));
  });
  if (window.selectedLetters) {
    window.selectedLetters.clear();
    statsLetters.forEach(letter => window.selectedLetters.add(letter)); // buttons redraw in applyFilter
  }
  document.getElementById("searchInput").value = "";
}

function learningStatsHtml(words, levels) {
  const lc = learningCounts(words);
  const learningSegments = c => [
    { count: c.completed, cls: "seg-covered", label: "Completed" },
    { count: c.notStarted, cls: "seg-empty", label: "Not started" }
  ];
  const learningRows = levels.map(level => {
    const c = learningCounts(words.filter(w => w.difficulty === level));
    if (!c.total) return "";
    return `
      <div class="mini-bar-row">
        <div class="mini-bar-row-header">
          <span class="mini-bar-title">${difficultyLabel(level)}</span>
          <span class="mini-bar-caption">${c.completed} of ${c.total} completed</span>
        </div>
        ${stackBarHtml(learningSegments(c), c.total, true)}
      </div>`;
  }).join("");

  return `
    <section class="stats-col" aria-label="Learning">
      <div class="stats-col-header learning"><h2 class="stats-heading">${iconSvg("book")}Learning</h2></div>
      <div class="stat-grid">
        ${statTile("Total words", lc.total)}
        ${statTile(`${iconSvg("check")}Completed`, lc.completed, "var(--covered)", "completed")}
        ${statTile(`${iconSvg("hourglass")}Not started`, lc.notStarted, null, "not-started")}
        ${statTile(`${iconSvg("flag")}Marked for correction`, lc.correction, "var(--accent-hover)", "correction")}
      </div>
      <div class="stat-section">
        <h3>Overall</h3>
        ${stackBarHtml(learningSegments(lc), lc.total, false)}
        <div class="stack-legend">
          <div class="legend-item"><span class="legend-swatch" style="background:var(--covered)"></span>Completed — <strong>${lc.completed}</strong></div>
          <div class="legend-item"><span class="legend-swatch" style="background:var(--border-strong)"></span>Not started — <strong>${lc.notStarted}</strong></div>
          <div class="legend-item">${lc.total ? Math.round((lc.completed / lc.total) * 100) : 0}% completed</div>
        </div>
      </div>
      <div class="stat-section">
        <h3>By difficulty</h3>
        <div class="mini-bars">${learningRows || `<div class="stats-empty">No words.</div>`}</div>
      </div>
    </section>`;
}

function renderStats() {
  const container = document.getElementById("statsContent");
  if (!container) return;

  const set = statsPracticeSet();
  const showLearning = set === INITIAL_PRACTICE_SET;
  const pool = statsScopeAndLevelWords();
  renderStatsLetters(pool);
  const scopeWords = statsLetters.size ? pool.filter(w => statsLetters.has(firstLetter(w.word))) : pool;
  const practiceWords = scopeWords.map(word => ({ ...word, practice: practiceRecord(word, set) }));
  const levels = ["one", "two", "three"];
  const scopeLabel = scopeNames("statsScopeFilter") || "No scope";
  const lettersLabel = statsLetters.size ? ` · Letters ${[...statsLetters].sort().join(", ")}` : "";

  // ---- Practice ----
  const pc = practiceCounts(practiceWords);
  const practicedCount = pc.total - pc.pending;
  const scopeCount = showLearning ? pc.total : practicedCount;
  const accuracy = pc.attempts ? Math.round((pc.correctAttempts / pc.attempts) * 100) : 0;
  const practiceSegments = c => [
    { count: c.alwaysRight, cls: "seg-correct", label: "Always right" },
    { count: c.everWrong, cls: "seg-wrong", label: "Ever spelled wrong" },
    { count: c.total - c.alwaysRight - c.everWrong, cls: "seg-empty", label: "Not attempted" }
  ];
  const practiceRows = levels.map(level => {
    const c = practiceCounts(practiceWords.filter(w => w.difficulty === level));
    if (!c.total) return "";
    return `
      <div class="mini-bar-row">
        <div class="mini-bar-row-header">
          <span class="mini-bar-title">${difficultyLabel(level)}</span>
          <span class="mini-bar-caption"><span title="Always right">${c.alwaysRight} ✓</span> · <span title="Ever spelled wrong">${c.everWrong} !</span> · ${c.pending} left</span>
        </div>
        ${stackBarHtml(practiceSegments(c), c.total, true)}
      </div>`;
  }).join("");

  const missed = practiceWords
    .filter(w => w.practice.wrong > 0)
    .sort((a, b) => b.practice.wrong - a.practice.wrong || (a.practice.last === "wrong" ? -1 : 1))
    .slice(0, 10);
  const missedHtml = missed.length
    ? missed.map(w => `
        <button class="missed-word ${practiceStatus(w)}" data-word="${escapeHtml(w.word)}">
          <span>${escapeHtml(w.word)}</span>
          <span class="missed-count">✗${w.practice.wrong} ✓${w.practice.correct}</span>
        </button>`).join("")
    : `<div class="stats-empty">No misspelled words yet.</div>`;

  const monthAgo = Date.now() - SESSIONS_MONTH_DAYS * DAY_MS;
  const allSessions = practiceSessions().filter(s => savedPracticeSet(s) === set);
  const sessions = sessionsView === "month"
    ? allSessions.filter(s => new Date(s.at) >= monthAgo).reverse()
    : allSessions.slice(-RECENT_SESSIONS).reverse();
  const sessionTotals = sessions.reduce((t, s) => ({ correct: t.correct + (s.correct || 0), wrong: t.wrong + (s.wrong || 0) }), { correct: 0, wrong: 0 });
  const sessionsSummary = sessionsView === "month" && sessions.length
    ? `<div class="session-summary">${sessions.length} test${sessions.length === 1 ? "" : "s"} · ${sessionTotals.correct} / ${sessionTotals.correct + sessionTotals.wrong} right · ${percent(sessionTotals.correct, sessionTotals.correct + sessionTotals.wrong)}</div>`
    : "";
  const sessionsHtml = sessions.length
    ? sessions.map(s => {
        const answered = (s.correct || 0) + (s.wrong || 0);
        const pct = answered ? Math.round((s.correct / answered) * 100) : 0;
        return `
          <div class="session-row">
            <div>
              <div class="session-score">${s.correct} / ${answered} <span class="session-pct">${pct}%${s.unsure ? ` · ${s.unsure} not sure` : ""}</span></div>
              <div class="session-meta">${escapeHtml(formatSessionTimes(s))}</div>
              <div class="session-meta">${escapeHtml(formatSessionFilters(s))}</div>
            </div>
            ${stackBarHtml([
              { count: s.correct, cls: "seg-correct", label: "Correct" },
              { count: s.wrong, cls: "seg-wrong", label: "Wrong" }
            ], answered, true)}
          </div>`;
      }).join("")
    : `<div class="stats-empty">${sessionsView === "month" ? `No tests in the past ${SESSIONS_MONTH_DAYS} days.` : "Finish a Practice test to see it here."}</div>`;

  container.innerHTML = `
    <div class="stats-scope">${scopeCount} ${scopeCount === 1 ? "word" : "words"}${showLearning ? "" : " practiced"} · ${escapeHtml(scopeLabel)} · ${escapeHtml(difficultySummary("statsDifficultyFilter"))}${escapeHtml(lettersLabel)}</div>
    ${activitySectionHtml(scopeWords, set)}

    <div class="stats-columns${showLearning ? " with-learning" : ""}">
      ${showLearning ? learningStatsHtml(practiceWords, levels) : ""}

      <section class="stats-col" aria-label="Practice">
        <div class="stats-col-header practice"><h2 class="stats-heading">${iconSvg("pen")}Practice</h2></div>
        <div class="stat-grid">
          ${statTile(`${iconSvg("pen")}Words practiced`, practicedCount, null, null, "", `of ${pc.total} words`)}
          ${statTile(`${iconSvg("hourglass")}Not attempted`, pc.pending, null, "practice-pending")}
          ${statTile(`${iconSvg("check-circle")}Always right`, pc.alwaysRight, "var(--success)", "practice-always-right", "", "never spelled wrong")}
          ${statTile(`${iconSvg("alert")}Ever spelled wrong`, pc.everWrong, "var(--warning)", "practice-ever-wrong", "",
            pc.stillWrong ? `${pc.stillWrong} still wrong last time` : "")}
          ${statTile(`${iconSvg("question")}Not sure`, pc.unsure, "var(--accent-hover)", "practice-unsure", "stat-wide", "marked while practicing, to revise")}
          ${statTile(`${iconSvg("target")}First-try accuracy`, percent(pc.firstTryCorrect, pc.firstTried), null, null, "stat-wide",
            pc.firstTried ? `${pc.firstTryCorrect} of ${pc.firstTried} words right first time` : "no words practiced yet")}
        </div>
        <div class="stat-section">
          <h3>Overall</h3>
          ${stackBarHtml([
            { count: pc.correctAttempts, cls: "seg-correct", label: "Correct attempts" },
            { count: pc.wrongAttempts, cls: "seg-wrong", label: "Wrong attempts" }
          ], pc.attempts, false)}
          <div class="stack-legend">
            <div class="legend-item">Total attempts — <strong>${pc.attempts}</strong></div>
            <div class="legend-item"><span class="legend-swatch" style="background:var(--success)"></span>Correct — <strong>${pc.correctAttempts}</strong></div>
            <div class="legend-item"><span class="legend-swatch" style="background:var(--danger)"></span>Wrong — <strong>${pc.wrongAttempts}</strong></div>
            <div class="legend-item">${accuracy}% correct</div>
          </div>
        </div>
        <div class="stat-section">
          <h3>By difficulty</h3>
          <div class="mini-bars">${practiceRows || `<div class="stats-empty">No words match these filters.</div>`}</div>
        </div>
        <div class="stat-section">
          <h3>Most missed words</h3>
          <div class="missed-list">${missedHtml}</div>
        </div>
        ${typeof patternStatsHtml === "function" ? patternStatsHtml(practiceWords, set) : ""}
        <div class="stat-section">
          <div class="stat-section-head">
            <h3>Recent tests</h3>
            <div class="act-toggle sessions-toggle" role="group" aria-label="Tests to show">
              <button type="button" data-sessions="recent" aria-pressed="${sessionsView === "recent"}">Last ${RECENT_SESSIONS}</button>
              <button type="button" data-sessions="month" aria-pressed="${sessionsView === "month"}">Past ${SESSIONS_MONTH_DAYS} days</button>
            </div>
          </div>
          ${sessionsSummary}
          <div class="session-list${sessionsView === "month" ? " scrollable" : ""}">${sessionsHtml}</div>
        </div>
      </section>
    </div>
  `;

  wireActivity(container, set);
  wireSessionsToggle(container);
  if (typeof wirePatternStats === "function") wirePatternStats(container, scopeWords, practiceWords, set);

  container.querySelectorAll(".stat-filter").forEach(tile => {
    const open = () => {
      copyStatsFiltersToLearning();
      const filter = tile.dataset.filter;
      showFilteredResults(filter, set);
    };
    tile.addEventListener("click", open);
    tile.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        open();
      }
    });
  });
  container.querySelectorAll(".missed-word").forEach(btn => {
    btn.addEventListener("click", () => {
      copyStatsFiltersToLearning();
      showWordInLearning(btn.dataset.word, set);
    });
  });
}

/* ---------------------------
   Stats: activity by day or week. In Foundations a word is completed when it
   is opened on the Learning card or first attempted in Foundations. Attempts
   use the selected set's practice days.
   Dates were only recorded from TRACKING_START on, so older activity is
   counted separately.
--------------------------- */
const TRACKING_START = "2026-10-11";
const DAY_MS = 86400000;
const MAX_ACTIVITY_DAYS = 366;

// Calendar days as whole numbers in local time, so "today" matches the device
function dayNumber(date = new Date()) {
  return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS);
}
function dayFromInput(value) {
  const [y, m, d] = (value || "").split("-").map(Number);
  return y && m && d ? Math.floor(Date.UTC(y, m - 1, d) / DAY_MS) : null;
}
function dayToInput(day) {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}
function dayLabel(day, options) {
  return new Date(day * DAY_MS).toLocaleDateString(undefined, { timeZone: "UTC", ...options });
}
function weekStart(day) {
  return day - ((new Date(day * DAY_MS).getUTCDay() + 6) % 7); // weeks start on Monday
}

const activityView = { chart: "words", group: "day", range: "7", from: null, to: null, offset: 0 };

function latestActivityDay() {
  const today = dayNumber();
  return activityView.group === "week" ? weekStart(today) + 6 : today;
}

function activityRange() {
  const today = dayNumber();
  if (activityView.range === "custom") {
    let from = dayFromInput(activityView.from) ?? today - 6;
    let to = dayFromInput(activityView.to) ?? today;
    if (from > to) [from, to] = [to, from];
    from = Math.max(from, to - MAX_ACTIVITY_DAYS + 1);
    return activityView.group === "week"
      ? { from: weekStart(from), to: weekStart(to) + 6 }
      : { from, to };
  }
  const days = Number(activityView.range);
  if (activityView.group === "week") {
    // A weekly bar always represents one complete calendar week: Monday
    // 12:00 AM through Sunday 11:59 PM. The current week is included even
    // though its future days naturally have no activity yet.
    const weeks = Math.ceil(days / 7);
    const currentWeek = weekStart(today) - activityView.offset * weeks * 7;
    return { from: currentWeek - (weeks - 1) * 7, to: currentWeek + 6 };
  }
  const to = today - activityView.offset * days;
  return { from: to - days + 1, to };
}

// Practice counts as "new" when the word was learned this many days ago or
// less, or had never been practiced before
const NEW_WORD_DAYS = 7;

// [{ start, end, learned, practiced: Set, fresh, missed, solid, attempts, correct, wrong }]
// oldest first. fresh + missed + solid = practiced.size: each practiced word
// is new, ever spelled wrong (spelled wrong at least once earlier), or always
// right (practiced before, never wrong).
function activityPeriods(list, set) {
  const { from, to } = activityRange();
  const showLearning = set === INITIAL_PRACTICE_SET;
  const periods = [];
  const byDay = new Map();
  for (let day = from; day <= to; day++) {
    const start = activityView.group === "week" ? Math.max(weekStart(day), from) : day;
    let period = periods[periods.length - 1];
    if (!period || period.start !== start) {
      period = { start, end: start, learned: 0, practiced: new Set(), fresh: 0, missed: 0, solid: 0, attempts: 0, correct: 0, wrong: 0 };
      periods.push(period);
    }
    period.end = day;
    byDay.set(day, period);
  }

  const undated = { learned: 0, attempts: 0 };
  list.forEach(w => {
    const p = practiceRecord(w, set);
    const days = p.days || [];
    const coveredDay = showLearning && w.covered && w.coveredAt ? dayNumber(new Date(w.coveredAt)) : null;
    if (showLearning && (w.covered || p.attempts)) {
      const completedDay = coveredDay === null && !days.length ? null : Math.min(coveredDay ?? Infinity, ...days);
      if (completedDay === null) undated.learned++;
      else if (byDay.has(completedDay)) byDay.get(completedDay).learned++;
    }
    undated.attempts += Math.max(0, p.attempts - days.length);
    // days lines up with the newest attempts in history. Walk the attempts in
    // order, counting how many came before and how many of those were wrong
    // (including ones from before history was kept), so each practiced word
    // can be sorted by what it was like when first practiced in the period.
    const history = p.history || "";
    const offset = history.length - days.length;
    let seen = Math.max(0, p.attempts - history.length);
    let missed = Math.max(0, (p.wrong || 0) - [...history].filter(r => r === "w").length);
    for (let i = 0; i < offset; i++) {
      seen++;
      if (history[i] === "w") missed++;
    }
    days.forEach((day, i) => {
      const result = history[offset + i];
      const period = byDay.get(day);
      if (period) {
        if (!period.practiced.has(w)) {
          const isNew = !seen || (coveredDay !== null && day - coveredDay < NEW_WORD_DAYS);
          period[isNew ? "fresh" : missed ? "missed" : "solid"]++;
        }
        period.practiced.add(w);
        period.attempts++;
        if (result === "c") period.correct++;
        else if (result === "w") period.wrong++;
      }
      seen++;
      if (result === "w") missed++;
    });
  });
  return { periods, undated };
}

function periodText(period, long) {
  if (activityView.group === "day") {
    return dayLabel(period.start, long ? { weekday: "short", month: "short", day: "numeric" } : { weekday: "short", day: "numeric" });
  }
  const start = dayLabel(period.start, { month: "short", day: "numeric" });
  if (!long) return start;
  return period.end === period.start ? start : `${start} – ${dayLabel(period.end, { month: "short", day: "numeric" })}`;
}

// One grouped column chart: a learned bar and a practiced bar for every day
// or week, on one shared scale. The practiced bar is stacked by kind of word
// (new at the bottom, then ever spelled wrong, then always right). Values sit on
// the caps when there's room; each group has a hover/focus tooltip listing
// everything, and the table below does too.
const ACTIVITY_SERIES = [
  { key: "learned", name: "Completed", color: "var(--series-learned)", value: p => p.learned },
  { key: "practiced", name: "Practiced", color: "transparent", value: p => p.practiced.size }
];
const PRACTICE_KINDS = [
  { key: "fresh", name: "New words", color: "var(--series-new)" },
  { key: "missed", name: "Ever spelled wrong", color: "var(--series-missed)" },
  { key: "solid", name: "Always right", color: "var(--series-solid)" }
];

function activityChartFrame(title, legend, plotLabel, groups) {
  return `
    <div class="act-chart">
      <div class="act-chart-head">
        <span class="act-chart-title">${title}</span>
        <span class="act-legend">${legend}</span>
      </div>
      <div class="act-plot" role="img" aria-label="${plotLabel}">${groups}</div>
    </div>`;
}

function activityChartHtml(periods, set) {
  const showLearning = set === INITIAL_PRACTICE_SET;
  const series = showLearning ? ACTIVITY_SERIES : ACTIVITY_SERIES.slice(1);
  const max = Math.max(1, ...periods.flatMap(p => series.map(s => s.value(p))));
  const labelEvery = Math.ceil(periods.length / 10);
  const showValues = periods.length <= 14;
  const groups = periods.map((period, i) => {
    const bars = series.map(s => {
      const v = s.value(period);
      const height = v ? Math.max(2, Math.round((v / max) * 100)) : 0;
      const bar = s.key === "practiced"
        ? `<div class="act-bar act-stack" style="height:${height}%">${PRACTICE_KINDS.filter(k => period[k.key])
            .map(k => `<div style="flex:${period[k.key]};background:${k.color}"></div>`).join("")}</div>`
        : `<div class="act-bar" style="height:${height}%;background:${s.color}"></div>`;
      return `
          <div class="act-bar-slot">
            ${showValues && v ? `<span class="act-value">${v}</span>` : ""}
            ${bar}
          </div>`;
    }).join("");
    const time = timeByDay(period.start, period.end, set);
    const learningSeconds = time.reduce((n, d) => n + d.learning, 0);
    const practiceSeconds = time.reduce((n, d) => n + d.practice, 0);
    const tip = [period.learned, period.practiced.size, period.attempts, period.correct, period.wrong,
      learningSeconds, practiceSeconds, ...PRACTICE_KINDS.map(k => period[k.key])].join("|");
    return `
      <div class="act-col" tabindex="0" data-tip="${tip}" data-tip-label="${escapeHtml(periodText(period, true))}">
        <div class="act-bar-area">${bars}</div>
        <span class="act-x">${i % labelEvery === 0 ? escapeHtml(periodText(period, false)) : ""}</span>
      </div>`;
  }).join("");
  const legendItems = showLearning ? [ACTIVITY_SERIES[0], ...PRACTICE_KINDS] : PRACTICE_KINDS;
  const legend = legendItems.map(s =>
    `<span class="act-legend-item"><span class="act-swatch" style="background:${s.color}"></span>${s.name}</span>`).join("");
  const title = `Words ${showLearning ? "completed and practiced" : "practiced"} per ${activityView.group}`;
  return activityChartFrame(title, legend,
    `${title}, with practiced split into new words, ever spelled wrong and always right; the table below lists every value`,
    groups);
}

function activitySectionHtml(list, set) {
  const { periods, undated } = activityPeriods(list, set);
  const showLearning = set === INITIAL_PRACTICE_SET;
  const { from, to } = activityRange();
  const latestEnd = latestActivityDay();
  const canMoveForward = to < latestEnd;
  const learned = periods.reduce((n, p) => n + p.learned, 0);
  const practicedWords = new Set(periods.flatMap(p => [...p.practiced])).size;
  const attempts = periods.reduce((n, p) => n + p.attempts, 0);
  const correct = periods.reduce((n, p) => n + p.correct, 0);
  const wrong = periods.reduce((n, p) => n + p.wrong, 0);
  const unit = activityView.group === "day" ? "Day" : "Week";

  const rangeOptions = [["1", "Today"], ["7", "Last 7 days"], ["14", "Last 14 days"], ["30", "Last 30 days"], ["84", "Last 12 weeks"], ["custom", "Custom dates…"]]
    .map(([v, t]) => `<option value="${v}"${activityView.range === v ? " selected" : ""}>${t}</option>`).join("");
  const rows = periods.slice().reverse().map(p => `
    <tr>
      <th scope="row">${escapeHtml(periodText(p, true))}</th>
      ${showLearning ? `<td>${p.learned}</td>` : ""}<td>${p.practiced.size}</td>${PRACTICE_KINDS.map(k => `<td>${p[k.key]}</td>`).join("")}<td>${p.attempts}</td><td>${p.correct}</td><td>${p.wrong}</td>
    </tr>`).join("");
  const startText = dayLabel(dayFromInput(TRACKING_START), { month: "short", day: "numeric", year: "numeric" });
  const undatedCounts = [
    undated.learned && `${undated.learned} completed word${undated.learned === 1 ? "" : "s"}`,
    undated.attempts && `${undated.attempts} practice attempt${undated.attempts === 1 ? "" : "s"}`
  ].filter(Boolean);
  const note = undatedCounts.length
    ? `<p class="act-note">Dates are recorded from ${startText}. Activity from before then (${undatedCounts.join(" and ")}) is excluded from the chart.</p>`
    : "";

  return `
    <section class="stat-section activity-section" aria-label="Activity">
      <h3>${iconSvg("calendar")}Activity by ${unit.toLowerCase()}</h3>
      <div class="act-controls">
        <div class="act-toggle" role="group" aria-label="Show">
          <button type="button" data-chart="words" aria-pressed="${activityView.chart === "words"}">Words</button>
          <button type="button" data-chart="time" aria-pressed="${activityView.chart === "time"}">Time</button>
        </div>
        <div class="act-toggle" role="group" aria-label="Group by">
          <button type="button" data-group="day" aria-pressed="${activityView.group === "day"}">Daily</button>
          <button type="button" data-group="week" aria-pressed="${activityView.group === "week"}">Weekly</button>
        </div>
        <select class="act-select" id="activityRange" aria-label="Date range">${rangeOptions}</select>
        <div class="act-range-nav" role="group" aria-label="Move through date ranges">
          <button type="button" id="activityPrevious" aria-label="Show previous date range" title="Previous date range">‹</button>
          <button type="button" id="activityNext" aria-label="Show next date range" title="Next date range"${canMoveForward ? "" : " disabled"}>›</button>
        </div>
        <div class="act-custom"${activityView.range === "custom" ? "" : " hidden"}>
          <input type="date" id="activityFrom" aria-label="From" value="${dayToInput(from)}" max="${dayToInput(latestEnd)}" />
          <span>to</span>
          <input type="date" id="activityTo" aria-label="To" value="${dayToInput(to)}" max="${dayToInput(latestEnd)}" />
        </div>
      </div>
      <div class="act-range-text">${escapeHtml(dayLabel(from, { month: "short", day: "numeric", year: "numeric" }))}${from === to ? "" : ` – ${escapeHtml(dayLabel(to, { month: "short", day: "numeric", year: "numeric" }))}`}</div>
      ${activityView.chart === "time" ? timeViewHtml(periods, unit, set) : `
      <div class="stat-grid act-tiles">
        ${showLearning ? statTile(`${iconSvg("check")}Words completed`, learned) : ""}
        ${statTile(`${iconSvg("pen")}Words practiced`, practicedWords)}
        ${statTile("Attempts", attempts)}
        ${statTile(`${iconSvg("target")}Accuracy`, attempts ? `${Math.round((correct / attempts) * 100)}%` : "—")}
      </div>
      ${activityChartHtml(periods, set)}
      <details class="act-table-wrap">
        <summary>Show as a table</summary>
        <table class="act-table">
          <thead><tr><th scope="col">${unit}</th>${showLearning ? '<th scope="col">Completed</th>' : ""}<th scope="col">Practiced</th>${PRACTICE_KINDS.map(k => `<th scope="col">${k.name}</th>`).join("")}<th scope="col">Attempts</th><th scope="col">✓</th><th scope="col">✗</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </details>
      ${note}`}
    </section>`;
}

/* ---------------------------
   Stats: the Time view uses whole sittings from the selected practice set.
   Learning sittings appear in Foundations.
--------------------------- */
const SITTING_NAMES = { learning: `${iconSvg("book")}Learning`, practice: `${iconSvg("pen")}Practice` };
const TIME_SERIES = [
  { key: "learning", name: "Learning", color: "var(--series-learned)" },
  { key: "practice", name: "Practice", color: "var(--series-new)" }
];

// Whole seconds: totals add these up, so a day always equals its sittings
function sittingSeconds(sitting) {
  return Math.round(sitting.ms / 1000);
}

// "6 min 42 sec", "6 min" or "42 sec"
function formatDuration(seconds) {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (!minutes) return `${rest} sec`;
  return rest ? `${minutes} min ${rest} sec` : `${minutes} min`;
}

// "Learning 12 min 5 sec · Practice 25 min", leaving out whichever she didn't do
// (plain text: it's also used where only text can go)
function timeSplit(learning, practice) {
  return [
    learning && `Learning ${formatDuration(learning)}`,
    practice && `Practice ${formatDuration(practice)}`
  ].filter(Boolean).join(" · ");
}

// Newest day first: [{ day, learning, practice, sittings }] with learning and
// practice in seconds, sittings in order
function timeByDay(from, to, set) {
  const days = new Map();
  Object.values(timeLog())
    .sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)))
    .forEach(sitting => {
      if (sitting.kind === "learning" ? set !== INITIAL_PRACTICE_SET : savedPracticeSet(sitting) !== set) return;
      const day = dayNumber(new Date(sitting.startedAt));
      if (day < from || day > to) return;
      if (!days.has(day)) days.set(day, { day, learning: 0, practice: 0, sittings: [] });
      const entry = days.get(day);
      entry[sitting.kind] += sittingSeconds(sitting);
      entry.sittings.push(sitting);
    });
  return [...days.values()].sort((a, b) => b.day - a.day);
}

// Learning and Practice seconds for one bar, plus its days
function periodTime(period, set) {
  const days = timeByDay(period.start, period.end, set);
  return {
    days,
    learning: days.reduce((n, d) => n + d.learning, 0),
    practice: days.reduce((n, d) => n + d.practice, 0),
    sittings: days.reduce((n, d) => n + d.sittings.length, 0)
  };
}

// Fits on a bar's cap: "45s", "12m"
function shortDuration(seconds) {
  return seconds < 60 ? `${seconds}s` : `${Math.round(seconds / 60)}m`;
}

// The Time view of the Activity chart: a Learning bar and a Practice bar for
// every day or week, laid out like the words chart
function timeChartHtml(periods, times, showLearning) {
  const series = showLearning ? TIME_SERIES : TIME_SERIES.slice(1);
  const max = Math.max(1, ...times.flatMap(t => series.map(s => t[s.key])));
  const labelEvery = Math.ceil(periods.length / 10);
  const showValues = periods.length <= 14;
  const groups = periods.map((period, i) => {
    const bars = series.map(s => {
      const v = times[i][s.key];
      const height = v ? Math.max(2, Math.round((v / max) * 100)) : 0;
      return `
          <div class="act-bar-slot">
            ${showValues && v ? `<span class="act-value">${shortDuration(v)}</span>` : ""}
            <div class="act-bar" style="height:${height}%;background:${s.color}"></div>
          </div>`;
    }).join("");
    return `
      <div class="act-col" tabindex="0" data-start="${period.start}" data-end="${period.end}" data-tip-label="${escapeHtml(periodText(period, true))}">
        <div class="act-bar-area">${bars}</div>
        <span class="act-x">${i % labelEvery === 0 ? escapeHtml(periodText(period, false)) : ""}</span>
      </div>`;
  }).join("");
  const legend = series.map(s =>
    `<span class="act-legend-item"><span class="act-swatch" style="background:${s.color}"></span>${s.name}</span>`).join("");
  const title = `${showLearning ? "Time" : "Practice time"} per ${activityView.group}`;
  return activityChartFrame(title, legend,
    `${title}; the table below lists every value`,
    groups);
}

function timeViewHtml(periods, unit, set) {
  const showLearning = set === INITIAL_PRACTICE_SET;
  const times = periods.map(period => periodTime(period, set));
  const sum = key => times.reduce((n, t) => n + t[key], 0);
  const learning = sum("learning");
  const practice = sum("practice");
  const duration = seconds => (seconds ? formatDuration(seconds) : "—");
  const rows = periods.map((p, i) => `
    <tr>
      <th scope="row">${escapeHtml(periodText(p, true))}</th>
      ${showLearning ? `<td>${duration(times[i].learning + times[i].practice)}</td><td>${duration(times[i].learning)}</td>` : ""}<td>${duration(times[i].practice)}</td><td>${times[i].sittings}</td>
    </tr>`).reverse().join("");
  return `
      <div class="stat-grid act-tiles">
        ${showLearning ? statTile(`${iconSvg("clock")}Total`, duration(learning + practice)) : ""}
        ${showLearning ? statTile(`${iconSvg("book")}Learning`, duration(learning)) : ""}
        ${statTile(`${iconSvg("pen")}Practice`, duration(practice))}
        ${statTile("Sittings", sum("sittings"))}
      </div>
      ${timeChartHtml(periods, times, showLearning)}
      <details class="act-table-wrap">
        <summary>Show as a table</summary>
        <table class="act-table">
          <thead><tr><th scope="col">${unit}</th>${showLearning ? '<th scope="col">Total</th><th scope="col">Learning</th>' : ""}<th scope="col">Practice</th><th scope="col">Sittings</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </details>`;
}

// Tooltip for a Time bar: the total, then every sitting of a single day, or
// each day's total for a week
function timeTipHtml(col, set) {
  const period = { start: Number(col.dataset.start), end: Number(col.dataset.end) };
  const { days, learning, practice } = periodTime(period, set);
  const time = iso => new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const lines = !days.length ? `<div class="act-tip-row">No time recorded</div>` : `
    <div class="act-tip-row"><strong>${formatDuration(learning + practice)}</strong> ${timeSplit(learning, practice)}</div>
    ${days.length > 1
      ? days.map(d => `<div class="act-tip-row">${escapeHtml(dayLabel(d.day, { weekday: "short", month: "short", day: "numeric" }))} · ${formatDuration(d.learning + d.practice)}</div>`).join("")
      : sittingLines(days[0].sittings, time)}`;
  return `${lines}<div class="act-tip-label">${escapeHtml(col.dataset.tipLabel)}</div>`;
}

function sittingLines(sittings, time) {
  const seen = { learning: 0, practice: 0 };
  return sittings.map(s => `
    <div class="act-tip-sitting">${SITTING_NAMES[s.kind]} ${++seen[s.kind]} · <strong>${formatDuration(sittingSeconds(s))}</strong> · ${time(s.startedAt)} – ${time(s.endedAt)} · ${s.words} word${s.words === 1 ? "" : "s"}</div>`).join("");
}

// Recent tests on Stats: the last few, or every test from the past month
const RECENT_SESSIONS = 8;
const SESSIONS_MONTH_DAYS = 30;
let sessionsView = "recent";

function wireSessionsToggle(container) {
  container.querySelectorAll(".sessions-toggle button").forEach(btn =>
    btn.addEventListener("click", () => { sessionsView = btn.dataset.sessions; renderStats(); }));
}

function wireActivitySwipe(plot, shiftRange) {
  let start = null;
  plot.addEventListener("touchstart", event => {
    start = null;
    if (event.touches.length !== 1) return;
    const touch = event.touches[0];
    // Let a wide plot scroll until a swipe starts at the relevant edge.
    start = {
      id: touch.identifier, x: touch.clientX, y: touch.clientY, direction: 0,
      atLeft: plot.scrollLeft <= 1,
      atRight: plot.scrollLeft + plot.clientWidth >= plot.scrollWidth - 1
    };
  }, { passive: true });
  plot.addEventListener("touchmove", event => {
    if (!start) return;
    if (!event.cancelable || event.touches.length !== 1) {
      start = null;
      return;
    }
    const touch = event.touches[0];
    const x = start.x - touch.clientX;
    const y = Math.abs(start.y - touch.clientY);
    if (!start.direction && Math.max(Math.abs(x), y) >= 8) {
      const direction = x < 0 ? -1 : 1;
      const atEdge = direction < 0 ? start.atLeft : start.atRight;
      if (Math.abs(x) <= y * 1.25 || !atEdge) {
        start = null;
        return;
      }
      start.direction = direction;
    }
    if (start.direction) event.preventDefault();
  }, { passive: false });
  plot.addEventListener("touchend", event => {
    const gesture = start;
    start = null;
    const touch = event.changedTouches[0];
    if (!gesture?.direction || touch?.identifier !== gesture.id || event.touches.length) return;
    const x = gesture.x - touch.clientX;
    const y = Math.abs(gesture.y - touch.clientY);
    if (x * gesture.direction >= 48 && Math.abs(x) > y * 1.25) shiftRange(gesture.direction);
  }, { passive: true });
  plot.addEventListener("touchcancel", () => { start = null; }, { passive: true });
}

function wireActivity(container, set) {
  container.querySelectorAll(".act-toggle [data-group]").forEach(btn =>
    btn.addEventListener("click", () => { activityView.group = btn.dataset.group; activityView.offset = 0; renderStats(); }));
  container.querySelectorAll(".act-toggle [data-chart]").forEach(btn =>
    btn.addEventListener("click", () => { activityView.chart = btn.dataset.chart; renderStats(); }));
  container.querySelector("#activityRange").addEventListener("change", event => {
    const { from, to } = activityRange();
    activityView.range = event.target.value;
    if (activityView.range === "custom" && !activityView.from) {
      activityView.from = dayToInput(from);
      activityView.to = dayToInput(to);
    }
    activityView.offset = 0;
    renderStats();
  });
  ["activityFrom", "activityTo"].forEach(id => container.querySelector(`#${id}`).addEventListener("change", event => {
    if (!event.target.value) return;
    activityView[id === "activityFrom" ? "from" : "to"] = event.target.value;
    renderStats();
  }));
  const shiftRange = (direction, focusedArrow) => {
    if (activityView.range === "custom") {
      const { from, to } = activityRange();
      const days = to - from + 1;
      const shift = direction < 0 ? -days : Math.min(days, Math.max(0, latestActivityDay() - to));
      if (!shift) return;
      activityView.from = dayToInput(from + shift);
      activityView.to = dayToInput(to + shift);
    } else {
      const offset = Math.max(0, activityView.offset - direction);
      if (offset === activityView.offset) return;
      activityView.offset = offset;
    }
    tip.hidden = true;
    renderStats();
    if (focusedArrow) {
      const arrow = container.querySelector(`#${focusedArrow}`);
      (arrow.disabled ? container.querySelector("#activityPrevious") : arrow).focus({ preventScroll: true });
    }
  };

  // One shared tooltip: value first, then the period
  let tip = document.getElementById("actTip");
  if (!tip) {
    tip = document.createElement("div");
    tip.id = "actTip";
    tip.className = "act-tip";
    tip.hidden = true;
    document.body.appendChild(tip);
    // Phones have no hover: a tapped bar's tooltip stays until a tap elsewhere
    document.addEventListener("pointerdown", event => {
      if (!event.target.closest(".act-col")) tip.hidden = true;
    });
  }
  tip.hidden = true;
  container.querySelector("#activityPrevious").addEventListener("click", event =>
    shiftRange(-1, event.detail === 0 ? event.currentTarget.id : null));
  container.querySelector("#activityNext").addEventListener("click", event =>
    shiftRange(1, event.detail === 0 ? event.currentTarget.id : null));
  wireActivitySwipe(container.querySelector(".act-plot"), shiftRange);

  const place = col => {
    tip.hidden = false;
    const r = col.getBoundingClientRect();
    const left = Math.min(window.innerWidth - tip.offsetWidth - 8, Math.max(8, r.left + r.width / 2 - tip.offsetWidth / 2));
    tip.style.left = `${left + window.scrollX}px`;
    tip.style.top = `${window.scrollY + Math.max(8, r.top - tip.offsetHeight - 6)}px`;
  };
  const show = col => {
    if (!col.dataset.tip) {
      tip.innerHTML = timeTipHtml(col, set);
      place(col);
      return;
    }
    // Values lead, the period follows; a short colour key marks each series
    const [learned, practiced, attempts, correct, wrong, learningSeconds, practiceSeconds, ...kinds] = col.dataset.tip.split("|");
    tip.replaceChildren();
    const label = document.createElement("div");
    label.className = "act-tip-label";
    label.textContent = col.dataset.tipLabel;
    const row = (series, value, detail) => {
      const line = document.createElement("div");
      line.className = "act-tip-row";
      const key = document.createElement("span");
      key.className = "act-tip-key";
      key.style.background = series.color;
      const strong = document.createElement("strong");
      strong.textContent = value;
      line.append(key, strong, document.createTextNode(` ${series.name.toLowerCase()}${detail}`));
      return line;
    };
    if (set === INITIAL_PRACTICE_SET) tip.append(row(ACTIVITY_SERIES[0], learned, ""));
    tip.append(
      row(ACTIVITY_SERIES[1], practiced, ` · ${attempts} attempt${attempts === "1" ? "" : "s"}, ${correct} right, ${wrong} wrong`),
      ...PRACTICE_KINDS.map((k, i) => {
        const line = row(k, kinds[i], "");
        line.classList.add("act-tip-sub");
        return line;
      }),
      label
    );
    const timeSeconds = Number(learningSeconds) + Number(practiceSeconds);
    if (timeSeconds) {
      const line = document.createElement("div");
      line.className = "act-tip-row";
      setIconText(line, "clock", `${formatDuration(timeSeconds)} · ${timeSplit(Number(learningSeconds), Number(practiceSeconds))}`);
      label.before(line);
    }
    place(col);
  };
  container.querySelectorAll(".act-col").forEach(col => {
    col.addEventListener("pointerenter", event => {
      if (event.pointerType !== "touch") show(col);
    });
    col.addEventListener("click", () => show(col));
    col.addEventListener("focus", () => show(col));
    col.addEventListener("pointerleave", event => {
      if (event.pointerType === "mouse") tip.hidden = true;
    });
    col.addEventListener("blur", () => (tip.hidden = true));
  });

}

/* ---------------------------
   MW button state
--------------------------- */
function updateMWButtonState(item) {
  const btn = document.getElementById("mwPronunciationBtn");
  if (btn) updatePrimaryPronunciationButton(btn, item);
  preloadAudio(wordPronunciationUrls(item));
  const page = document.getElementById("mwPageBtn");
  if (page) page.disabled = !item;
}

function updatePrimaryPronunciationButton(button, item) {
  const url = primaryPronunciationUrl(item);
  const synthesized = SYNTHESIZED_AUDIO_URL.test(url);
  button.disabled = !url;
  button.title = synthesized ? "Synthesized pronunciation from Merriam-Webster’s written pronunciation" : "Merriam-Webster pronunciation";
  button.setAttribute("aria-label", synthesized ? "MW(Synth) pronunciation" : "MW pronunciation");
  setIconText(button, "volume", synthesized ? "MW(Synth)" : "MW");
}

/* ---------------------------
   Full Merriam-Webster web page, opened from the "Open the full page" link at
   the bottom of the MW info pop-up (below). MW's site refuses to be shown
   inside other sites, so it gets a window of its own: a small one on the right
   of the screen on computers, a new tab on phones and iPads. There is only
   ever one: later clicks load the new word in that same window/tab.
--------------------------- */
const MW_WINDOW_NAME = "spellingBeeMW"; // the one window every MW page opens in
let mwWindow = null;                    // that window, once opened (null after a reload)

// merriam-webster.com/dictionary/<word>, accents and spaces encoded
function mwPageUrl(word) {
  return `https://www.merriam-webster.com/dictionary/${encodeURIComponent(word)}`;
}

// Is the MW window still open? (Reading another site's window can throw.)
function mwWindowOpen() {
  try {
    return Boolean(mwWindow && !mwWindow.closed);
  } catch {
    return false;
  }
}

// Every click goes through window.open with the same name: the browser finds the
// MW window/tab that's already open, loads the new word in it and brings it to
// the front, instead of opening another one. (Its link back to the app is left
// in place on purpose: without it the browser refuses to let the app send that
// tab to the next word, which is why a second click used to do nothing.)
function openMWPage(word = currentItem?.word) {
  if (!word) return;
  // Right-hand side of the screen (sizes fall back if the browser doesn't say);
  // only used the first time, when the window is created
  const screenW = screen.availWidth || window.outerWidth || 1280;
  const screenH = screen.availHeight || window.outerHeight || 900;
  const width = Math.max(360, Math.min(560, screenW));
  const height = Math.max(480, Math.min(860, screenH - 40));
  const left = Math.max(0, (screen.availLeft || 0) + screenW - width);
  const top = screen.availTop || 0;
  const opened = window.open(mwPageUrl(word), MW_WINDOW_NAME,
    `popup,width=${width},height=${height},left=${left},top=${top}`);
  if (opened) mwWindow = opened;
  try { mwWindow?.focus(); } catch {}
}

// The Learning card moved to another word (selectWord): if the full MW page is
// still open in its window, show the new word there too. Never called from
// Practice, so it can't reveal a test word.
function followMWPage(item) {
  if (!item || !mwWindowOpen()) return;
  try { mwWindow.location.href = mwPageUrl(item.word); } catch {}
}

/* ---------------------------
   MW info pop-up ("Show MW info"): the word's Merriam-Webster entry shown
   inside the app, over a dimmed page. The entries are saved ahead of time by
   fetch_mw_entries.py (and the nightly "Fetch MW entries" workflow) into
   mw_entries/<scope>_<letter>.json, so the MW API key never reaches the
   browser. Each letter's file is downloaded the first time one of its words is
   opened, then kept for the rest of the visit. Words not saved yet show a
   note and the link to the full MW page.
   In Practice it opens only after a word is answered, and the next question
   closes it (practice.js), so it can never give a spelling away.
--------------------------- */
// Added to the file URLs so a phone fetches fresh copies right away. Not
// required for the nightly additions: GitHub Pages lets browsers keep a file
// for only ~10 minutes, so new entries show up on their own.
const MW_ENTRIES_VERSION = "2026110801";
const mwEntryFiles = new Map(); // "school_a" -> Promise of { word: record }, or null when offline
let mwPanelItem = null;         // the word the pop-up is showing (null when closed)

// One letter's saved entries, downloaded once per visit. Resolves to
// { word: record } ({} if there's no file for that letter yet), or null if it
// couldn't be downloaded (offline), in which case the next call tries again.
function loadMWEntryFile(part) {
  if (!mwEntryFiles.has(part)) {
    mwEntryFiles.set(part, fetch(`mw_entries/${part}.json?v=${MW_ENTRIES_VERSION}`)
      .then(r => (r.ok ? r.json() : { words: {} })) // no file yet for this letter
      .then(data => data.words || {})
      .catch(() => {
        mwEntryFiles.delete(part); // offline: try again next time
        return null;
      }));
  }
  return mwEntryFiles.get(part);
}

// The saved text has only <i>/<b> tags (fetch_mw_entries.py escapes the rest);
// anything else that looks like a tag is shown as text
function mwHtml(text) {
  return String(text || "").replace(/<(?!\/?[ib]>)/g, "&lt;");
}

// A new element for the pop-up; htmlText (optional) goes through mwHtml first
function mwEl(tag, className, htmlText) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (htmlText !== undefined) el.innerHTML = mwHtml(htmlText);
  return el;
}

// "or theatre; or less commonly cliche" (syllable dots dropped: they're spellings)
function variantText(variants) {
  return variants.map(v => `<i>${v.label}</i> <b>${v.spelling.replace(/·/g, "")}</b>`).join("; ");
}

/* One MW entry (a word can have several: "barge" noun and "barge" verb), laid
   out like MW's own page: headword, "plural of …", other spellings,
   pronunciations, forms, drawing, numbered meanings, phrases, synonym
   discussion, word history, first known use, other forms. Fields a word
   doesn't have are simply left out. See compact_entry() in fetch_mw_entries.py
   for what each field holds. */
function renderMWEntry(entry) {
  const box = mwEl("section", "mw-entry");
  const head = mwEl("div", "mw-head");
  head.append(mwEl("span", "mw-hw", entry.hw));
  if (entry.hom) head.append(mwEl("sup", "mw-hom", String(entry.hom)));
  if (entry.fl) head.append(mwEl("span", "mw-fl", entry.fl));
  box.append(head);
  if (entry.labels) box.append(mwEl("div", "mw-labels", entry.labels.join("; ")));
  // "plural of mouse", "past tense of swim"
  if (entry.crossRefs?.length) box.append(mwEl("div", "mw-crossref", entry.crossRefs.join("; ")));
  // Other accepted spellings: what a bee judge would also accept
  if (entry.variants?.length) {
    const variants = mwEl("div", "mw-variants", `Also spelled: ${variantText(entry.variants)}`);
    variants.prepend(iconEl("pen"));
    box.append(variants);
  }

  if (entry.prs?.length) {
    const prs = mwEl("div", "mw-prs");
    entry.prs.forEach(p => {
      if (p.audio) {
        const btn = mwEl("button", "mw-pr", `\\${p.mw}\\`);
        btn.prepend(iconEl("volume"));
        btn.type = "button";
        btn.addEventListener("click", () => playRecording(p.audio));
        prs.append(btn);
      } else {
        prs.append(mwEl("span", "mw-pr mw-pr-silent", `\\${p.mw}\\`));
      }
    });
    box.append(prs);
  }
  if (entry.forms) box.append(mwEl("div", "mw-forms", entry.forms.join("; ")));

  // MW's drawing, for the words that have one (left out if it doesn't load)
  if (entry.art?.url) {
    const figure = mwEl("figure", "mw-art");
    const img = document.createElement("img");
    img.setAttribute("loading", "lazy");
    img.alt = entry.art.caption ? entry.art.caption.replace(/<[^>]*>/g, "") : `Drawing of ${entry.hw}`;
    img.onerror = () => figure.remove();
    img.src = entry.art.url;
    figure.append(img);
    if (entry.art.caption) figure.append(mwEl("figcaption", "", entry.art.caption));
    box.append(figure);
  }

  (entry.defs || []).forEach(group => {
    if (group.vd) box.append(mwEl("div", "mw-vd", group.vd));
    const list = mwEl("ol", "mw-senses");
    group.senses.forEach(sense => {
      const li = mwEl("li", "mw-sense");
      if (sense.sn) li.append(mwEl("span", "mw-sn", sense.sn));
      if (sense.label) li.append(mwEl("span", "mw-sls", sense.label));
      li.append(mwEl("span", "mw-dt", sense.text));
      if (sense.variants?.length) li.append(mwEl("div", "mw-also", `also spelled ${variantText(sense.variants)}`));
      if (sense.also) li.append(mwEl("div", "mw-also", sense.also));
      if (sense.note) li.append(mwEl("div", "mw-note", `— ${sense.note}`));
      (sense.examples || []).forEach(example => li.append(mwEl("div", "mw-example", `“${example}”`)));
      list.append(li);
    });
    box.append(list);
  });

  if (entry.phrases?.length) {
    const list = mwEl("ul", "mw-phrases");
    entry.phrases.forEach(p => list.append(mwEl("li", "", `<b>${p.phrase}</b> — ${p.meaning}`)));
    box.append(mwEl("div", "mw-section", "Phrases"), list);
  }
  if (entry.synonyms) {
    box.append(mwEl("div", "mw-section", `${entry.synonyms.title} discussion`),
      mwEl("p", "mw-synonyms", entry.synonyms.text));
    (entry.synonyms.examples || []).forEach(example => box.append(mwEl("div", "mw-example", `“${example}”`)));
  }

  if (entry.history) {
    box.append(mwEl("div", "mw-section", "Word history"), mwEl("p", "mw-history", entry.history));
  }
  if (entry.firstUse) box.append(mwEl("p", "mw-first", `<b>First known use:</b> ${entry.firstUse}`));
  if (entry.related?.length) {
    box.append(mwEl("p", "mw-related",
      `<b>Other forms:</b> ${entry.related.map(r => `${r.word} <i>${r.fl}</i>`).join(", ")}`));
  }
  return box;
}

/* Fills the pop-up for `word`. `record` is what loadMWEntryFile gave for it:
     null       the letter's file couldn't be downloaded (offline)
     undefined  not fetched yet (the nightly job hasn't reached it)
     { offensive: true }        MW has it but marks it offensive: not shown
     { entries: [] }            not in MW's Collegiate Dictionary (its suggestions aren't shown)
     { entries: [ … ] }         the entries; a plural like "beans" gets MW's
                                "bean" entry, so the pop-up says which word it is
     { entries: [ … ], within: true }  MW only has the word inside a longer
                                entry ("fipple" -> fipple flute) */
function renderMWRecord(word, record) {
  const body = document.getElementById("mwPanelBody");
  if (record === null) {
    body.replaceChildren(mwEl("p", "mw-empty", "Couldn't load the dictionary entry (no connection?). Try again, or open the full page below."));
    return;
  }
  if (!record) {
    body.replaceChildren(mwEl("p", "mw-empty", `The Merriam-Webster entry for <b>${word}</b> hasn't been downloaded yet. Open the full page below.`));
    return;
  }
  if (record.offensive) {
    body.replaceChildren(mwEl("p", "mw-empty", `Merriam-Webster marks <b>${word}</b> as offensive, so its entry isn't shown here.`));
    return;
  }
  if (!record.entries.length) {
    // The app only has MW's Collegiate Dictionary; merriam-webster.com also
    // searches its larger Unabridged one, which has many rare bee words
    // (e.g. dariole). MW's suggestions are just near spellings, so not shown.
    body.replaceChildren(mwEl("p", "mw-empty",
      `The app's copy of Merriam-Webster doesn't include <b>${word}</b>, but merriam-webster.com may have it in its larger dictionary. Open the full page below.`));
    return;
  }
  const parts = [];
  const shown = record.entries[0].hw.replace(/·/g, "").toLowerCase();
  if (record.within) {
    const names = record.entries.map(e => `<b>${e.hw.replace(/·/g, "")}</b>`).join(" and ");
    parts.push(mwEl("p", "mw-form-of", `Merriam-Webster has <b>${word}</b> only as part of ${names}:`));
  } else if (shown !== word.toLowerCase()) {
    parts.push(mwEl("p", "mw-form-of", `<b>${word}</b> is a form of <b>${record.entries[0].hw.replace(/·/g, "")}</b>:`));
  }
  body.replaceChildren(...parts, ...record.entries.map(renderMWEntry));
  body.scrollTop = 0;
}

// Opens the pop-up for a word (the Learning card's word by default): shows
// "Loading…" at once, then the entry once its letter's file is in
async function showMWPanel(item = currentItem) {
  if (!item) return;
  mwPanelItem = item;
  const panel = document.getElementById("mwPanel");
  panel.hidden = false;
  document.body.classList.add("mw-panel-open");
  document.getElementById("mwPanelWord").textContent = item.word;
  document.getElementById("mwPanelBody").replaceChildren(mwEl("p", "mw-empty", "Loading…"));
  const words = await loadMWEntryFile(letterPart(item._scope, item.word));
  if (mwPanelItem !== item) return; // moved on to another word meanwhile
  renderMWRecord(item.word, words ? words[item.word] : null);
}

// Learning card: the official study list's other spellings under the word
// (alternate_spellings, with preferred_spelling when the list marks the main
// one as preferred). Only the study list's: Merriam-Webster's variants are
// left to the MW pop-up, since the bee goes by the list. Learning only: it
// would give the spelling away in a test.
//   ★ Preferred spelling: brazier · Also accepted: brasier
//   Also accepted: fertiliser (British spelling)
function showWordVariants(item) {
  const el = document.getElementById("wordVariants");
  el.hidden = true;
  if (!item?.alternate_spellings?.length) return;
  el.replaceChildren(iconEl("pen"), ...studyListSpellingNodes(item));
  el.hidden = false;
}

// "★ Preferred spelling: brazier · Also accepted: brasier" as DOM nodes
// (also used by practice.js after an answer)
function studyListSpellingNodes(item) {
  const nodes = [];
  const bold = text => Object.assign(document.createElement("b"), { textContent: text });
  if (item.preferred_spelling) {
    nodes.push(Object.assign(document.createElement("span"), { className: "spelling-preferred", textContent: "★ Preferred spelling" }),
      document.createTextNode(": "), bold(item.word), document.createTextNode(" · "));
  }
  nodes.push(document.createTextNode("Also accepted: "));
  (item.alternate_spellings || []).forEach((alt, i) => {
    if (i) nodes.push(document.createTextNode(", "));
    nodes.push(bold(alt.spelling));
    if (alt.note) nodes.push(document.createTextNode(` (${alt.note})`));
  });
  return nodes;
}

// Every spelling a judge would accept: the word, then the list's other spellings
function acceptedSpellings(item) {
  return [item.word, ...(item.alternate_spellings || []).map(alt => alt.spelling)];
}

// Also called by practice.js before each new question
function closeMWPanel() {
  mwPanelItem = null;
  document.getElementById("mwPanel").hidden = true;
  document.body.classList.remove("mw-panel-open"); // lets the page scroll again
}

function mwPanelOpen() {
  return !document.getElementById("mwPanel").hidden;
}

// Ways to open and close it: the card's button, ✕, tapping outside, Esc
document.getElementById("mwPageBtn")?.addEventListener("click", () => showMWPanel());
document.getElementById("mwPanelClose").addEventListener("click", closeMWPanel);
// Tapping the dimmed page around the pop-up closes it
document.getElementById("mwPanel").addEventListener("click", event => {
  if (event.target.id === "mwPanel") closeMWPanel();
});
document.getElementById("mwPanelFull").addEventListener("click", () => openMWPage(mwPanelItem?.word));
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && mwPanelOpen()) closeMWPanel();
});
