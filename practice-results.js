/* ---------------------------
   Practice tab: Start over and Saved results, for the picked practice set.
   Start over clears one set's results (its word records, its tests and its
   unfinished saved tests); Learning, the other sets, and which words were ever
   spelled wrong or are still marked "Not sure" in the set are kept. Before
   clearing, the results can be saved under a name and restored later, to
   compare one round of practice with another.
   Uses globals from app.js and practice.js (practiceBee, replacePracticeRecords…).

   Saved results live in "progress" under ids that don't start with
   `${USER_ID}__`, so loading progress never reads them:
     nikku~results              { results: { id: { name, practiceSet, savedAt, words, tests, correct, wrong, parts } } }
     nikku~results_<id>_<part>  { words: { scope: { word: record } } }   part = letterPart (app.js)
     nikku~results_<id>_tests   { tests: [ session, … ] }
   GitBackup.py backs these up too.
--------------------------- */
const RESULTS_INDEX_DOC = `${USER_ID}~results`;
const RESULTS_TIMEOUT_MS = 20000;

let savedResults = null;     // { id: entry } once loaded; null = not loaded yet
let savedResultsError = false;

function resultsDocId(id, part) {
  return `${USER_ID}~results_${id}_${part}`;
}

/* What the set holds now */
function setSummary(set) {
  const practised = words.filter(w => practiceRecord(w, set).attempts > 0);
  const tests = practiceSessions().filter(s => savedPracticeSet(s) === set);
  const savedTests = savedPracticeTests().filter(t => savedPracticeSet(t) === set);
  return { practised, tests, savedTests };
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

// Saving, clearing and restoring all need the server's copy of progress
function resultsNeedConnection() {
  // Answers still waiting to be sent would otherwise land after the change
  if (window.db && progressData && !progressFromCache && !unsentAttempts().length) return false;
  alert("This needs a connection to your saved progress. Try again when you're online.");
  return true;
}

/* ---------------------------
   Firestore
--------------------------- */
async function loadSavedResults() {
  if (!window.db) return;
  try {
    const { doc, getDoc } = await import(FIRESTORE_URL);
    const snap = await withTimeout(getDoc(doc(window.db, "progress", RESULTS_INDEX_DOC)), RESULTS_TIMEOUT_MS);
    savedResults = (snap.exists() && snap.data().results) || {};
    savedResultsError = false;
    if (!snap.metadata.fromCache) {
      Object.entries(savedResults).forEach(([id, entry]) => {
        if (entry.set === "class") {
          deleteSavedResultsDocs(id, entry).catch(err => console.warn("Could not delete saved Class results:", err));
        }
      });
    }
  } catch (err) {
    console.warn("Could not load saved results:", err);
    savedResultsError = true;
  }
  renderSavedResults();
}

// Saves the set as it is now. Resolves true once the server has every part,
// so nothing is ever cleared unless its copy is safe.
async function saveResults(set, name) {
  const { practised, tests } = setSummary(set);
  const id = `r${Date.now().toString(36)}`;
  const parts = new Map();
  practised.forEach(w => {
    const part = letterPart(w._scope, w.word);
    const data = parts.get(part) || {};
    (data[w._scope] || (data[w._scope] = {}))[w.word] = JSON.parse(JSON.stringify(practiceRecord(w, set)));
    parts.set(part, data);
  });
  const entry = {
    name,
    practiceSet: set,
    savedAt: new Date().toISOString(),
    words: practised.length,
    tests: tests.length,
    correct: tests.reduce((n, s) => n + (s.correct || 0), 0),
    wrong: tests.reduce((n, s) => n + (s.wrong || 0), 0),
    parts: [...parts.keys(), "tests"]
  };
  try {
    await withTimeout(Promise.all([
      ...[...parts].map(([part, data]) => writeProgressDoc(resultsDocId(id, part), { words: data })),
      writeProgressDoc(resultsDocId(id, "tests"), { tests: JSON.parse(JSON.stringify(tests)) })
    ]), RESULTS_TIMEOUT_MS);
    // Listed only once its parts are all there
    await withTimeout(writeProgressDoc(RESULTS_INDEX_DOC, { results: { [id]: entry } }), RESULTS_TIMEOUT_MS);
  } catch (err) {
    console.warn("Could not save results:", err);
    return false;
  }
  savedResults = { ...(savedResults || {}), [id]: entry };
  return true;
}

// { words: Map("scope|word" → record), tests: [...] }, or null if it can't be read
async function readSavedResults(id) {
  const entry = savedResults?.[id];
  if (!entry) return null;
  try {
    const { doc, getDoc } = await import(FIRESTORE_URL);
    const snaps = await withTimeout(Promise.all(entry.parts.map(part =>
      getDoc(doc(window.db, "progress", resultsDocId(id, part))))), RESULTS_TIMEOUT_MS);
    const records = new Map();
    let tests = [];
    snaps.forEach(snap => {
      if (!snap.exists()) throw new Error(`missing ${snap.id}`);
      const data = snap.data();
      if (Array.isArray(data.tests)) tests = data.tests;
      Object.entries(data.words || {}).forEach(([scope, byWord]) =>
        Object.entries(byWord).forEach(([word, record]) => records.set(`${scope}|${word}`, record)));
    });
    return { records, tests };
  } catch (err) {
    console.warn("Could not read saved results:", err);
    return null;
  }
}

// Remove the index entry and its contents together.
async function deleteSavedResultsDocs(id, entry) {
  const { doc, writeBatch, FieldPath, deleteField } = await import(FIRESTORE_URL);
  const batch = writeBatch(window.db);
  batch.update(doc(window.db, "progress", RESULTS_INDEX_DOC), new FieldPath("results", id), deleteField());
  entry.parts.forEach(part => batch.delete(doc(window.db, "progress", resultsDocId(id, part))));
  await withTimeout(batch.commit(), RESULTS_TIMEOUT_MS);
}

async function deleteSavedResults(id) {
  const entry = savedResults?.[id];
  if (!entry) return;
  if (!confirm(`Delete the saved results "${savedResultsName(entry)}"? They can't be restored after this.`)) return;
  if (resultsNeedConnection()) return;
  try {
    await deleteSavedResultsDocs(id, entry);
    delete savedResults[id];
    renderSavedResults();
  } catch (err) {
    console.warn("Could not delete saved results:", err);
    alert("Couldn't delete these saved results. Try again when you're online.");
  }
}

/* ---------------------------
   Clearing and restoring a set
--------------------------- */
// Replaces the set's results with `saved` ({ records, tests }), or clears them
async function replaceSetResults(set, saved) {
  const { savedTests } = setSummary(set);
  savedTests.forEach(test => storeSavedPracticeTest(test.id, null));
  const key = w => `${w._scope}|${w.word}`;
  const items = words.filter(w =>
    practiceRecord(w, set).attempts > 0 ||
    (saved && saved.records.has(key(w))));
  await Promise.all([
    replacePracticeRecords(set, items, w => (saved && saved.records.get(key(w))) || null),
    removePracticeSessions(s => savedPracticeSet(s) === set).then(() =>
      saved && addPracticeSessions(saved.tests.map(session => ({ ...session, practiceSet: set }))))
  ]);
  renderWordList();
  updateProgress();
  if (currentItem) renderWordCardStatus();
}

function afterResultsChange(set) {
  setPracticeBee(set);
  practiceFiltersChanged(); // redraws the start screen, its counts and Saved results
}

/* The name pop-up: "save first?" with a name, skip saving, or cancel.
   Resolves { action: "save", name } | { action: "skip" } | null */
function askToSaveFirst({ title, text, saveLabel, skipLabel, defaultName }) {
  const dialog = practiceEl("resultsDialog");
  practiceEl("resultsDialogTitle").textContent = title;
  practiceEl("resultsDialogText").textContent = text;
  practiceEl("resultsSaveBtn").textContent = saveLabel;
  practiceEl("resultsSkipBtn").textContent = skipLabel;
  practiceEl("resultsName").value = defaultName;
  dialog.showModal();
  practiceEl("resultsName").select();
  return new Promise(resolve => {
    const form = practiceEl("resultsForm");
    const done = result => {
      form.onsubmit = practiceEl("resultsSkipBtn").onclick = practiceEl("resultsCancelBtn").onclick = dialog.oncancel = null;
      dialog.close();
      resolve(result);
    };
    form.onsubmit = event => {
      event.preventDefault();
      const name = practiceEl("resultsName").value.trim();
      if (!name) return practiceEl("resultsName").focus();
      done({ action: "save", name });
    };
    practiceEl("resultsSkipBtn").onclick = () => done({ action: "skip" });
    practiceEl("resultsCancelBtn").onclick = () => done(null);
    dialog.oncancel = event => { event.preventDefault(); done(null); }; // Esc
  });
}

function defaultResultsName(set) {
  const date = new Date().toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  return `${practiceSetTitle(set)} · ${date}`;
}

function savedResultsName(entry) {
  // Previous default titles used this prefix. Keep the saved name in storage.
  return savedPracticeSet(entry, entry.set) === INITIAL_PRACTICE_SET
    ? entry.name.replace(/^Initial Practice(?= · )/, practiceSetName(INITIAL_PRACTICE_SET))
    : entry.name;
}

async function startOverPracticeSet() {
  const set = practiceBee;
  const setName = practiceSetTitle(set);
  const { practised, tests, savedTests } = setSummary(set);
  if (!practised.length && !tests.length && !savedTests.length) {
    alert(`There are no ${setName} results to clear yet.`);
    return;
  }
  if (resultsNeedConnection()) return;
  const what = [plural(practised.length, "word") + " practised", plural(tests.length, "test")];
  if (savedTests.length) what.push(plural(savedTests.length, "unfinished saved test"));
  if (!confirm(`This clears all ${setName} results: ${what.join(", ")}.\n\n` +
    `Learning progress, activity totals, other practice sets, and this set's Ever spelled wrong and Not sure lists are kept.\n\nContinue?`)) return;

  const choice = await askToSaveFirst({
    title: `Save the ${setName} results first?`,
    text: "Give them a name to restore them later and compare.",
    saveLabel: "Save, then start over",
    skipLabel: "Start over without saving",
    defaultName: defaultResultsName(set)
  });
  if (!choice) return;
  if (!confirm("Are you REALLY sure?")) return;
  if (!confirm(choice.action === "save"
    ? `Last chance: ${setName} starts again from zero. The results will be saved as "${choice.name}" and can be restored any time.\n\nStart over?`
    : `Last chance: the ${setName} results will be permanently deleted. This cannot be undone.\n\nDelete them?`)) return;

  if (choice.action === "save" && !(await saveResults(set, choice.name))) {
    alert("Couldn't save the results, so nothing was cleared. Try again when you're online.");
    return;
  }
  await replaceSetResults(set, null);
  afterResultsChange(set);
}

async function restorePracticeSet(id) {
  const entry = savedResults?.[id];
  if (!entry) return;
  const set = savedPracticeSet(entry, entry.set);
  if (!set) return;
  const setName = practiceSetTitle(set);
  const name = savedResultsName(entry);
  if (resultsNeedConnection()) return;
  const { practised, tests } = setSummary(set);
  let saveFirst = null;
  if (practised.length || tests.length) {
    const choice = await askToSaveFirst({
      title: "Save the current results first?",
      text: `Restoring "${name}" replaces the current ${setName} results ` +
        `(${plural(practised.length, "word")} practised, ${plural(tests.length, "test")}).`,
      saveLabel: "Save, then restore",
      skipLabel: "Restore without saving",
      defaultName: defaultResultsName(set)
    });
    if (!choice) return;
    if (choice.action === "skip" && !confirm(`The current ${setName} results will be permanently deleted. ` +
      `This cannot be undone.\n\nRestore "${name}"?`)) return;
    if (choice.action === "save") saveFirst = choice.name;
  } else if (!confirm(`Restore "${name}" into ${setName}?`)) {
    return;
  }

  const saved = await readSavedResults(id);
  if (!saved) {
    alert("Couldn't read those saved results, so nothing was changed. Try again when you're online.");
    return;
  }
  if (saveFirst && !(await saveResults(set, saveFirst))) {
    alert("Couldn't save the current results, so nothing was changed. Try again when you're online.");
    return;
  }
  await replaceSetResults(set, saved);
  afterResultsChange(set);
}

/* ---------------------------
   Start screen section
--------------------------- */
function renderSavedResults() {
  const set = practiceBee;
  const setName = practiceSetTitle(set);
  practiceEl("practiceResultsTitleText").textContent = `${setName} results`;
  setIconText(practiceEl("practiceStartOverBtn"), "restart", `Start over ${setName}`);
  const list = practiceEl("practiceResultsList");
  const note = practiceEl("practiceResultsNote");
  if (!window.db || savedResultsError) {
    list.replaceChildren();
    note.textContent = "Saved results can't be loaded right now.";
    return;
  }
  if (!savedResults) {
    list.replaceChildren();
    note.textContent = "Loading saved results…";
    return;
  }
  const entries = Object.entries(savedResults)
    .map(([id, entry]) => ({ ...entry, id }))
    .filter(entry => savedPracticeSet(entry, entry.set) === set)
    .sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)));
  note.textContent = entries.length
    ? "Restore swaps saved results back in. You can save the current ones first."
    : `No saved ${setName} results yet. Start over offers to save the current ones under a name.`;
  list.replaceChildren(...entries.map(entry => {
    const row = document.createElement("div");
    row.className = "saved-test";
    const info = document.createElement("div");
    info.className = "saved-test-info";
    const name = document.createElement("div");
    name.className = "saved-test-progress";
    name.textContent = savedResultsName(entry);
    const meta = document.createElement("div");
    meta.className = "saved-test-meta";
    const answered = (entry.correct || 0) + (entry.wrong || 0);
    meta.textContent = [
      `${plural(entry.words, "word")} practised`,
      plural(entry.tests, "test"),
      answered ? `${entry.correct} / ${answered} right` : "",
      `saved ${formatSessionDate(entry.savedAt)}`
    ].filter(Boolean).join(" · ");
    info.append(name, meta);

    const actions = document.createElement("div");
    actions.className = "saved-test-actions";
    const restore = document.createElement("button");
    restore.type = "button";
    restore.className = "primary-btn";
    setIconText(restore, "undo", "Restore");
    restore.addEventListener("click", () => restorePracticeSet(entry.id));
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "link-btn";
    remove.textContent = "Delete";
    remove.addEventListener("click", () => deleteSavedResults(entry.id));
    actions.append(restore, remove);
    row.append(info, actions);
    return row;
  }));
}

document.addEventListener("DOMContentLoaded", () => {
  practiceEl("practiceStartOverBtn").addEventListener("click", startOverPracticeSet);
  renderSavedResults();
});
