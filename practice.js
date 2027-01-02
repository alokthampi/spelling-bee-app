/* ---------------------------
   Practice tab: hear the word, type the spelling.
   Uses globals from app.js (words, saveWord, savePracticeSession, audio helpers...).
--------------------------- */
const TIME_LIMIT_MS = 90 * 1000;
const AUTO_NEXT_SECONDS = 4;        // after time runs out, move on by itself
const MIN_LEARNED_WORDS = 50;       // "Completed in Learning" unlocks at this many words
// Parent passcode for lifting that lock. Stored as a hash so it isn't readable
// at a glance; it only keeps a curious kid out, it isn't real security.
const PARENT_CODE_HASH = 420285646;

let practice = null;                // running/finished test: { entries, index, label, mode, saved }
const practiceLetters = new Set();  // first letters picked on the Practice tab
let lockLifted = false;              // parent lifted the 50-word lock for the next test

/* ---------------------------
   Each set tracks its own answers, groups, counts and letter colours.
   Practice and Stats share a saved default.
--------------------------- */
let practiceBee = INITIAL_PRACTICE_SET;

function loadPracticeBee() {
  setPracticeBee(pickedPracticeSet("practiceSetFilter") ?? INITIAL_PRACTICE_SET);
}

function applyModeDefaults(set) {
  document.querySelectorAll('input[name="practiceMode"]').forEach(input => {
    input.checked = set === INITIAL_PRACTICE_SET ? input.defaultChecked : ["wrong", "pending", "unsure"].includes(input.value);
  });
}

function setPracticeBee(set) {
  set = practiceSetOf(set);
  if (!set) return;
  setPracticeSetDropdown("practiceSetFilter", set);
  if (set === practiceBee) return;
  practiceBee = set;
  applyModeDefaults(set);
}

// The record the start screen works from, for the picked practice set
function beeRecord(w, set = practiceBee) {
  return practiceRecord(w, set);
}

// Same as practiceStatus / practiceGroup (app.js), for the picked bee
function beeStatus(w) {
  return beeRecord(w).last || "pending";
}

function beeGroup(w) {
  const p = beeRecord(w);
  if (everWrong(p)) return "everWrong";
  return p.attempts > 0 ? "alwaysRight" : "pending";
}

function practiceEl(id) {
  return document.getElementById(id);
}

function showPracticeScreen(name) {
  ["practiceStart", "practiceQuestion", "practiceDone"].forEach(id => {
    practiceEl(id).hidden = id !== name;
  });
  // Filters can't change mid-test; they come back on the start/results screens
  practiceEl("practiceFilters").hidden = name === "practiceQuestion";
  // "Your Words" only appears once a test has started (questions and results)
  practiceEl("practiceListPanel").hidden = name === "practiceStart";
  // No leaving mid-test: Save for later or End test brings the tabs back
  document.querySelectorAll('.tab-btn:not([data-tab="practice"])').forEach(btn => {
    btn.disabled = name === "practiceQuestion";
    btn.title = btn.disabled ? "Finish, save or end your test first" : "";
  });
}

/* ---------------------------
   Practice filters (independent of the Learning tab)
--------------------------- */
function practiceScopeAndLevelWords() {
  const scopes = selectedValues("practiceScopeFilter");
  const levels = selectedValues("practiceDifficultyFilter");
  return words.filter(w => inScopes(w, scopes) && levels.includes(w.difficulty));
}

// Scope + Difficulty + Origin. Origin's options are counted from Scope + Difficulty.
function practiceFilteredWords() {
  const base = practiceScopeAndLevelWords();
  renderOriginOptions("practiceOriginFilter", base);
  const origins = filterSelectValues("practiceOriginFilter");
  return origins.length ? base.filter(w => originsOf(w).some(o => origins.includes(o))) : base;
}

function practicePool() {
  return practiceFilteredWords().filter(w =>
    !practiceLetters.size || practiceLetters.has(firstLetter(w.word))
  );
}

const MODE_NAMES = { wrong: "Wrong", pending: "Not attempted", alwaysRight: "Always right", everWrong: "Ever spelled wrong", learned: "Completed in Learning", earlierWrong: "Wrong in earlier sets", unsure: "Not sure" };

// Which practice groups to test: any mix of the MODE_NAMES keys. A locked
// group stays ticked, so it's back in the test once it unlocks.
function selectedModes() {
  return Array.from(document.querySelectorAll('input[name="practiceMode"]:checked:enabled'))
    .map(input => input.value);
}

// Groups combine: a word is in the test if it's in any picked group.
// "wrong" = wrong on the latest attempt. "alwaysRight" / "everWrong" /
// "pending" are beeGroup, except that after Start over a word can be both
// "pending" and "everWrong". "learned" = completed in Learning (opened on the
// card or practised in any set) and not practised yet in the picked set: once
// it's spelled in a test there it moves to Always right or Ever spelled wrong
// instead. "earlierWrong" = spelled wrong in any set before the picked one, until
// it's spelled right (without "Not sure") in the picked one. "unsure" = marked
// "Not sure" and not settled since. All of these are for the set picked in the Practice set dropdown.
function wordsForModes(pool, modes) {
  return pool.filter(w =>
    modes.includes(beeGroup(w)) ||
    (modes.includes("pending") && !beeRecord(w).attempts) ||
    (modes.includes("wrong") && beeStatus(w) === "wrong") ||
    (modes.includes("earlierWrong") && !spelledSurely(beeRecord(w)) && wrongInEarlierSets(w, practiceBee)) ||
    (modes.includes("unsure") && isUnsure(w, practiceBee)) ||
    // Completed the same way the Learning tab counts it: opened on the card or
    // practised in any set (the main record has every set's attempts), and
    // not practised yet in the picked set
    (modes.includes("learned") && isCompleted(w) && !beeRecord(w).attempts)
  );
}

function gradeGradient(c) {
  const total = c.correct + c.wrong + c.pending;
  if (!total) return "transparent";
  const a = (c.correct / total) * 100;
  const b = a + (c.wrong / total) * 100;
  return `linear-gradient(to right, var(--success) 0 ${a}%, var(--danger) ${a}% ${b}%, var(--border-strong) ${b}% 100%)`;
}

function renderPracticeLetters() {
  const container = practiceEl("practiceLetterFilter");
  container.innerHTML = "";
  updateLetterSummary("practiceLetterFilter", practiceLetters);
  practiceEl("clearPracticeFilters").disabled =
    filterDropdownsAtDefault(PRACTICE_DROPDOWNS) && !practiceLetters.size;

  // Bar colours: red = ever spelled wrong (even if right since), green =
  // practiced and never wrong, grey = not attempted
  const barGroup = w => ({ everWrong: "wrong", alwaysRight: "correct", pending: "pending" })[beeGroup(w)];
  const counts = {};
  const all = { correct: 0, wrong: 0, pending: 0 };
  practiceFilteredWords().forEach(w => {
    const letter = firstLetter(w.word);
    const c = counts[letter] || (counts[letter] = { correct: 0, wrong: 0, pending: 0 });
    c[barGroup(w)]++;
    all[barGroup(w)]++;
  });

  const makeButton = (text, c, active, onclick) => {
    const btn = document.createElement("button");
    btn.className = "letter-btn graded";
    btn.textContent = text;
    btn.classList.toggle("active", active);
    const total = c ? c.correct + c.wrong + c.pending : 0;
    btn.classList.toggle("no-words", !total);
    btn.title = total
      ? `${text}: ${c.correct} always right · ${c.wrong} ever spelled wrong · ${c.pending} not attempted`
      : `${text}: no words`;
    if (total) {
      const grade = document.createElement("span");
      grade.className = "letter-grade";
      grade.style.background = gradeGradient(c);
      btn.appendChild(grade);
    }
    btn.onclick = onclick;
    container.appendChild(btn);
    return btn;
  };

  makeButton("All", all, !practiceLetters.size, () => {
    practiceLetters.clear();
    practiceFiltersChanged();
  }).classList.add("all-btn");

  "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").forEach(letter => {
    makeButton(letter, counts[letter], practiceLetters.has(letter), () => {
      if (practiceLetters.has(letter)) practiceLetters.delete(letter);
      else practiceLetters.add(letter);
      practiceFiltersChanged();
    });
  });
}

const PRACTICE_DROPDOWNS = ["practiceScopeFilter", "practiceDifficultyFilter", "practiceOriginFilter"];

function clearPracticeFilters() {
  resetFilterDropdowns(PRACTICE_DROPDOWNS);
  practiceLetters.clear();
  practiceFiltersChanged();
}

function practiceFiltersChanged() {
  practice = null; // any finished test is replaced by a fresh start screen
  showPracticeStart();
}

/* Called by switchTab() whenever the Practice tab is opened */
function openPractice() {
  if (practice && practice.index >= 0) {
    startActiveClock();
    renderPracticeList();
    const entry = currentEntry();
    if (entry && !isAnswered(entry)) resumeTimer();
    return;
  }
  if (!practice) showPracticeStart();
  else renderPracticeLetters(); // results screen: refresh letter colours
}

/* Called by switchTab() when leaving the Practice tab */
function leavePractice() {
  pauseTimer();
  pauseActiveClock();
  cancelAutoNext();
}

/* Called by app.js once the word lists have loaded (or after a reset) */
function onWordsLoaded() {
  // Saved results (practice-results.js): once Firestore is up
  if (typeof loadSavedResults === "function" && savedResults === null) loadSavedResults();
  if (practice) return; // a test is running or showing results: leave its bee alone
  loadPracticeBee();
  showPracticeStart();
}

function learnedModeInput() {
  return document.querySelector('input[name="practiceMode"][value="learned"]');
}

function pendingModeInput() {
  return document.querySelector('input[name="practiceMode"][value="pending"]');
}

/* Parent unlock: lifts the 50-word lock for one test. Starting a test uses it
   up, and it's only held in memory, so a refresh locks it again too. */
function setLockLifted(lifted) {
  lockLifted = lifted;
  showPracticeStart();
}

function parentCodeHash(code) {
  let hash = 2166136261;
  for (const ch of `spelling-bee:${code}`) {
    hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619) >>> 0;
  }
  return hash;
}

function showParentUnlock() {
  practiceEl("parentCode").value = "";
  practiceEl("parentError").hidden = true;
  practiceEl("parentDialog").showModal();
  practiceEl("parentCode").focus();
}

function checkParentCode(event) {
  event.preventDefault();
  if (parentCodeHash(practiceEl("parentCode").value.trim()) !== PARENT_CODE_HASH) {
    practiceEl("parentError").hidden = false;
    practiceEl("parentCode").value = "";
    practiceEl("parentCode").focus();
    return;
  }
  practiceEl("parentDialog").close();
  setLockLifted(true);
}

function practiceSetLabel(modes) {
  const scopes = scopeNames("practiceScopeFilter");
  const origins = filterSelectValues("practiceOriginFilter");
  const originText = origins.length ? ` · ${document.querySelector("#practiceOriginFilter .summary-text").textContent}` : "";
  const letters = practiceLetters.size ? ` · ${[...practiceLetters].sort().join(", ")}` : "";
  const everyWord = modes && ["pending", "alwaysRight", "everWrong"].every(m => modes.includes(m));
  const modeText = modes && !everyWord ? ` · ${modes.map(m => MODE_NAMES[m]).join(" + ")}` : "";
  const beeText = practiceBee === INITIAL_PRACTICE_SET ? "" : `${practiceSetTitle(practiceBee)} · `;
  return `${beeText}${scopes} · ${difficultySummary("practiceDifficultyFilter")}${originText}${letters}${modeText}`;
}

function showPracticeStart() {
  const pool = practicePool();
  const counts = {
    wrong: wordsForModes(pool, ["wrong"]).length,
    pending: wordsForModes(pool, ["pending"]).length,
    alwaysRight: wordsForModes(pool, ["alwaysRight"]).length,
    everWrong: wordsForModes(pool, ["everWrong"]).length,
    learned: wordsForModes(pool, ["learned"]).length,
    earlierWrong: wordsForModes(pool, ["earlierWrong"]).length,
    unsure: wordsForModes(pool, ["unsure"]).length
  };
  practiceEl("modeCountWrong").textContent = counts.wrong;
  practiceEl("modeCountPending").textContent = counts.pending;
  practiceEl("modeCountAlwaysRight").textContent = counts.alwaysRight;
  practiceEl("modeCountEverWrong").textContent = counts.everWrong;
  practiceEl("modeCountLearned").textContent = counts.learned;
  practiceEl("modeCountUnsure").textContent = counts.unsure;
  // Foundations has no earlier sets. Shows "41 of 58" once some are cleared.
  const earlierInput = document.querySelector('input[name="practiceMode"][value="earlierWrong"]');
  const earlierNames = earlierSets(practiceBee).map(practiceSetName).join(" + ");
  const earlierTotal = pool.filter(w => wrongInEarlierSets(w, practiceBee)).length;
  earlierInput.disabled = !earlierNames;
  earlierInput.closest(".mode-option").hidden = !earlierNames;
  earlierInput.closest(".mode-option").title = `Ever spelled wrong in ${earlierNames}, until spelled right in ${practiceSetTitle(practiceBee)}`;
  practiceEl("practiceEarlierHint").hidden = !earlierNames;
  practiceEl("modeCountEarlierWrong").textContent =
    counts.earlierWrong === earlierTotal ? earlierTotal : `${counts.earlierWrong} of ${earlierTotal}`;
  // Foundations asks the speller to learn words before testing them.
  const setUnlocked = practiceBee !== INITIAL_PRACTICE_SET;
  pendingModeInput().disabled = !setUnlocked;
  pendingModeInput().closest(".mode-option").title = setUnlocked
    ? `Not practised in ${practiceSetTitle(practiceBee)} yet`
    : "Finish the learning first";
  // Completed in Learning: locked until enough words are learned, unless these
  // filters have no unlearned words left (the last few words would never
  // unlock otherwise). Kept ticked while locked, so it always unlocks ticked.
  const learnedLocked = !setUnlocked && !lockLifted && counts.learned < MIN_LEARNED_WORDS && counts.pending > counts.learned;
  const learnedInput = learnedModeInput();
  learnedInput.closest(".mode-option").hidden = setUnlocked;
  learnedInput.disabled = setUnlocked || learnedLocked;
  practiceEl("practiceLearnedHint").hidden = setUnlocked;
  practiceEl("lockOffNote").hidden = !lockLifted || setUnlocked;
  if (learnedLocked) learnedInput.checked = true;

  document.querySelectorAll(".mode-option").forEach(option => {
    const input = option.querySelector("input");
    option.classList.toggle("selected", input.checked && !input.disabled);
    option.classList.toggle("disabled", input.disabled || !counts[input.value]);
  });

  const modes = selectedModes();
  const count = wordsForModes(pool, modes).length;
  let text;
  if (!pool.length) {
    text = "No words match these filters. Try a different Scope, Difficulty, Origin or letter.";
  } else if (learnedLocked && !count) {
    const left = MIN_LEARNED_WORDS - counts.learned;
    text = `Learn ${left} more word${left === 1 ? "" : "s"} to unlock Completed in Learning, or pick another group below.`;
  } else if (!modes.length) {
    text = "Pick at least one group of words below.";
  } else if (!count) {
    text = "No words in the groups you picked. Try adding another group.";
  } else {
    text = `${count} word${count === 1 ? "" : "s"} to test · ${practiceSetLabel()}`;
  }
  practiceEl("practiceSetText").textContent = text;
  practiceEl("startTallyTotal").textContent = pool.length;
  practiceEl("startTallyCompleted").textContent = pool.length - counts.pending;
  practiceEl("startTallyTest").textContent = count;
  // Greyed out with nothing to test, except while Completed in Learning is
  // locked: then it stays pressable so Start can show the "learn more" pop-up
  practiceEl("practiceStartBtn").disabled = !count && !(learnedLocked && pool.length);

  renderPracticeLetters();
  renderSavedPractice();
  if (typeof renderSavedResults === "function") renderSavedResults(); // practice-results.js
  buddyHome();
  showPracticeScreen("practiceStart");
  renderPracticeList();
}

function startPractice(items, mode, label, bee = practiceBee) {
  endLearnSitting();
  const list = items.slice();
  if (practiceEl("practiceShuffle").checked) shuffleArray(list);
  practice = {
    entries: list.map(item => ({ item, status: null, typed: "", timedOut: false })),
    index: 0,
    mode,
    label,
    bee: practiceSetOf(bee) ?? INITIAL_PRACTICE_SET,
    startedAt: new Date().toISOString(),
    // Filters the test was taken with, shown under Recent tests on Stats
    scope: scopeNames("practiceScopeFilter"),
    difficulty: difficultySummary("practiceDifficultyFilter"),
    letters: [...practiceLetters].sort(),
    origins: filterSelectValues("practiceOriginFilter"),
    showPictures: practiceEl("practiceShowPictures").checked,
    activeMs: 0,
    activeSince: Date.now(),
    sitting: newPracticeSitting(0),
    saved: false
  };
  showQuestion(0, true);
}

/* Active time: only the time the test is actually on screen counts. The clock
   stops while the test is saved for later, the app is in the background, or
   another tab is open, so a test resumed days later doesn't count the gap. */
function startActiveClock() {
  if (practice && practice.index >= 0 && !practice.activeSince) practice.activeSince = Date.now();
}

function pauseActiveClock() {
  if (!practice?.activeSince) return;
  practice.activeMs += Date.now() - practice.activeSince;
  practice.activeSince = null;
}

function activeTimeMs() {
  return practice.activeMs + (practice.activeSince ? Date.now() - practice.activeSince : 0);
}

/* Time log: a test resumed from Saved tests is a new sitting, and only counts
   the active time since it was resumed. Nothing answered, nothing logged. */
function newPracticeSitting(baseMs) {
  return { id: `p${Date.now().toString(36)}`, startedAt: new Date().toISOString(), baseMs, words: 0 };
}

function savePracticeSitting() {
  const { id, startedAt, baseMs, words } = practice.sitting;
  if (!words) return;
  saveSitting(id, { kind: "practice", practiceSet: practice.bee, startedAt, endedAt: new Date().toISOString(), ms: activeTimeMs() - baseMs, words });
}

/* ---------------------------
   Save for later / resume (several tests can be saved)
   A saved test keeps itself up to date after every word, so closing the app
   after resuming doesn't lose answers. Ending or finishing it removes it.
--------------------------- */
function practiceSnapshot() {
  const entry = currentEntry();
  const timeLeft = entry && !isAnswered(entry)
    ? (timerInterval ? Math.max(0, timerDeadline - Date.now()) : timerRemaining)
    : null;
  return {
    savedAt: new Date().toISOString(),
    startedAt: practice.startedAt,
    activeMs: activeTimeMs(),
    label: practice.label,
    mode: practice.mode,
    practiceSet: practice.bee,
    scope: practice.scope,
    difficulty: practice.difficulty,
    letters: practice.letters,
    origins: practice.origins,
    showPictures: practice.showPictures,
    index: practice.index,
    timeLeft,
    entries: practice.entries.map(e => ({
      scope: e.item._scope,
      word: e.item.word,
      status: e.status,
      typed: e.typed,
      timedOut: e.timedOut,
      unsure: Boolean(e.unsure)
    }))
  };
}

// Saved tests are stored by id; `practice.savedId` is set once a test is saved
function persistSavedTest() {
  if (practice?.savedId && practice.index >= 0) storeSavedPracticeTest(practice.savedId, practiceSnapshot());
}

function savePracticeForLater() {
  if (!practice) return;
  if (!practice.savedId && savedPracticeTests().length >= MAX_SAVED_TESTS) {
    alert(`You already have ${MAX_SAVED_TESTS} saved tests across your practice sets. Discard one from its set's start screen to free up space.`);
    return;
  }
  pauseTimer();
  pauseActiveClock();
  cancelAutoNext();
  stopAllAudio();
  practice.savedId = practice.savedId || `t${Date.now().toString(36)}`;
  persistSavedTest();
  savePracticeSitting();
  practice = null;
  showPracticeStart();
}

function resumeSavedPractice(id) {
  const saved = savedPracticeTests().find(test => test.id === id);
  if (!saved) return;
  endLearnSitting();
  const byKey = new Map(words.map(w => [`${w._scope}|${w.word}`, w]));
  const entries = saved.entries
    .map(e => ({ ...e, item: byKey.get(`${e.scope}|${e.word}`) }))
    .filter(e => e.item) // a word since removed from its list is dropped
    .map(e => ({ item: e.item, status: e.status, typed: e.typed || "", timedOut: Boolean(e.timedOut), unsure: Boolean(e.unsure) }));
  if (!entries.length) {
    discardSavedPractice(id, false);
    return;
  }

  // Tests saved before active time was tracked: best guess is start-to-save
  const activeMs = typeof saved.activeMs === "number"
    ? saved.activeMs
    : Math.max(0, (new Date(saved.savedAt) - new Date(saved.startedAt)) || 0);
  const bee = savedPracticeSet(saved);
  setPracticeBee(bee);
  practice = {
    entries,
    index: Math.min(saved.index || 0, entries.length - 1),
    mode: saved.mode,
    label: saved.label,
    bee,
    startedAt: saved.startedAt,
    activeMs,
    activeSince: Date.now(),
    sitting: newPracticeSitting(activeMs),
    scope: saved.scope,
    difficulty: saved.difficulty,
    letters: saved.letters || [],
    origins: saved.origins || [],
    showPictures: saved.showPictures !== false, // tests saved before this option showed none, but on is the default
    savedId: id,
    saved: false
  };
  // Carry on from the word that was showing, or the next one still to answer
  let index = practice.index;
  if (isAnswered(entries[index])) index = nextUnansweredIndex();
  if (index === -1) {
    finishPractice();
    return;
  }
  const resumeOnSameWord = index === practice.index;
  showQuestion(index, true);
  // Give back the time that was left on that word
  if (resumeOnSameWord && saved.timeLeft > 0) {
    stopTimer();
    timerRemaining = saved.timeLeft;
    resumeTimer();
    persistSavedTest();
  }
}

function discardSavedPractice(id, confirmFirst = true) {
  if (confirmFirst && !confirm("Discard this saved test? Answers already given stay in your practice history.")) return;
  storeSavedPracticeTest(id, null);
  renderSavedPractice();
}

function renderSavedPractice() {
  const tests = savedPracticeTests().filter(test => savedPracticeSet(test) === practiceBee);
  practiceEl("practiceSaved").hidden = !tests.length;
  practiceEl("practiceSavedCount").textContent = tests.length > 1 ? `(${tests.length})` : "";
  practiceEl("practiceSavedList").replaceChildren(...tests.map(test => {
    const total = test.entries.length;
    const correct = test.entries.filter(e => e.status === "correct").length;
    const wrong = test.entries.filter(e => e.status === "wrong").length;

    const row = document.createElement("div");
    row.className = "saved-test";
    const info = document.createElement("div");
    info.className = "saved-test-info";
    const progress = document.createElement("div");
    progress.className = "saved-test-progress";
    progress.textContent = `${correct + wrong} of ${total} answered · ✓ ${correct} · ✗ ${wrong} · ${total - correct - wrong} left`;
    const meta = document.createElement("div");
    meta.className = "saved-test-meta";
    meta.textContent = [test.label, `saved ${formatSessionDate(test.savedAt)}`].filter(Boolean).join(" · ");
    info.append(progress, meta);

    const actions = document.createElement("div");
    actions.className = "saved-test-actions";
    const resume = document.createElement("button");
    resume.type = "button";
    resume.className = "primary-btn";
    setIconText(resume, "play", "Resume");
    resume.addEventListener("click", () => resumeSavedPractice(test.id));
    const discard = document.createElement("button");
    discard.type = "button";
    discard.className = "link-btn";
    discard.textContent = "Discard";
    discard.addEventListener("click", () => discardSavedPractice(test.id));
    actions.append(resume, discard);

    row.append(info, actions);
    return row;
  }));
}

/* ---------------------------
   Timer (90 seconds per word)
--------------------------- */
let timerDeadline = 0;
let timerRemaining = TIME_LIMIT_MS;
let timerInterval = null;

function startTimer() {
  stopTimer();
  timerRemaining = TIME_LIMIT_MS;
  practiceEl("practiceTimer").hidden = false;
  resumeTimer();
}

function resumeTimer() {
  if (timerInterval || timerRemaining <= 0) return;
  timerDeadline = Date.now() + timerRemaining;
  practiceEl("practiceTimer").classList.remove("paused");
  timerInterval = setInterval(tickTimer, 250);
  tickTimer();
}

function pauseTimer() {
  if (!timerInterval) return;
  timerRemaining = Math.max(0, timerDeadline - Date.now());
  clearInterval(timerInterval);
  timerInterval = null;
  practiceEl("practiceTimer").classList.add("paused");
}

function stopTimer() {
  clearInterval(timerInterval);
  timerInterval = null;
}

let lastTickSecond = null;

function tickTimer() {
  const left = Math.max(0, timerDeadline - Date.now());
  timerRemaining = left;
  const seconds = Math.ceil(left / 1000);
  if (seconds !== lastTickSecond) {
    practiceEl("practiceTimerText").textContent =
      `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  }
  // Slides instead of changing width, so the page isn't laid out again on every frame
  practiceEl("practiceTimerFill").style.transform = `translateX(${(left / TIME_LIMIT_MS) * 100 - 100}%)`;
  const timer = practiceEl("practiceTimer");
  // Yellow once 30 seconds have passed, red once 60 have passed
  const elapsed = (TIME_LIMIT_MS - left) / 1000;
  timer.classList.toggle("warn", elapsed >= 30 && elapsed < 60);
  timer.classList.toggle("danger", elapsed >= 60);
  buddyTimer(elapsed);
  // A soft tick for each of the last 5 seconds (sfx.js)
  if (seconds !== lastTickSecond && seconds > 0 && seconds <= 5 && typeof sfx === "function") {
    sfx(seconds === 1 ? "tickLast" : "tick");
  }
  lastTickSecond = seconds;
  if (left <= 0) {
    stopTimer();
    timeUp();
  }
}

function timeUp() {
  const entry = currentEntry();
  if (!entry || isAnswered(entry)) return;
  entry.typed = practiceEl("practiceInput").value.trim();
  entry.status = "wrong";
  entry.timedOut = true;
  recordPracticeResult(entry);
  showAnswerState(entry);
  renderPracticeList();
  updatePracticeCounter();
  startAutoNext();
}

// Pause while the app is in the background (phone locked, other app, other tab)
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    pauseTimer();
    pauseActiveClock();
  } else if (activeTab === "practice" && practice && practice.index >= 0) {
    startActiveClock();
    const entry = currentEntry();
    if (entry && !isAnswered(entry) && !practiceEl("practiceQuestion").hidden) resumeTimer();
  }
});

/* After time runs out, count down on the Next button and move on */
let autoNextInterval = null;

function startAutoNext() {
  cancelAutoNext();
  let left = AUTO_NEXT_SECONDS;
  const btn = practiceEl("practiceNextBtn");
  const label = btn.textContent.replace(/ \(\d+\)$/, "");
  btn.textContent = `${label} (${left})`;
  autoNextInterval = setInterval(() => {
    left--;
    if (left <= 0) {
      cancelAutoNext();
      nextPracticeWord();
    } else {
      btn.textContent = `${label} (${left})`;
    }
  }, 1000);
}

function cancelAutoNext() {
  if (!autoNextInterval) return;
  clearInterval(autoNextInterval);
  autoNextInterval = null;
  const btn = practiceEl("practiceNextBtn");
  btn.textContent = btn.textContent.replace(/ \(\d+\)$/, "");
}

/* ---------------------------
   Question flow
--------------------------- */
function currentEntry() {
  return practice?.entries[practice.index] || null;
}

function isAnswered(entry) {
  return entry.status === "correct" || entry.status === "wrong";
}

function showQuestion(index, autoplay) {
  cancelAutoNext();
  // The MW panel showed the last answer; it mustn't sit over (or hint at) the next word
  if (typeof closeMWPanel === "function") closeMWPanel();
  practice.index = index;
  const entry = currentEntry();
  const input = practiceEl("practiceInput");

  showPracticeScreen("practiceQuestion");
  updatePracticeCounter();

  // This word's recordings into memory now, and the next word's, so taps
  // (and the next word's auto-play) don't wait on the network
  const urls = wordPronunciationUrls(entry.item);
  preloadAudio(urls);
  const nextEntry = practice.entries[index + 1];
  if (nextEntry) preloadAudio(wordPronunciationUrls(nextEntry.item));
  updatePrimaryPronunciationButton(practiceEl("practiceMWBtn"), entry.item);
  practiceEl("practiceAltBtn").disabled = urls.length < 2;
  practice.altPronunciation = 0;
  practiceEl("practiceDefBtn").disabled = !entry.item.definition;
  practiceEl("practiceSentBtn").disabled = !entry.item.sentence;
  practiceEl("practiceOriginBtn").disabled = !entry.item.origin;
  practiceEl("practicePosBtn").disabled = !entry.item.part_of_speech;
  clearPracticeInfo();
  renderPracticePicture(entry.item);
  buddyNewWord(isAnswered(entry));

  if (isAnswered(entry)) {
    // Reviewing a word that was already answered
    stopTimer();
    practiceEl("practiceTimer").hidden = true;
    input.value = entry.typed;
    showAnswerState(entry);
  } else {
    input.value = "";
    input.readOnly = false;
    input.classList.remove("is-correct", "is-wrong");
    practiceEl("practiceFeedback").hidden = true;
    practiceEl("practiceCheckBtn").hidden = false;
    practiceEl("practiceUnsureBtn").hidden = false;
    practiceEl("practiceNextBtn").hidden = true;
    startTimer();
  }

  renderPracticeList();
  persistSavedTest();
  // focus() must run inside the tap/keypress for iOS to raise the keyboard
  input.focus({ preventScroll: true });
  if (autoplay) playPracticeWord();
}

// The word's picture, when the test was started with "Show pictures" and the
// word has one that wasn't hidden on the Learning card
function renderPracticePicture(item) {
  const frame = practiceEl("practicePictureFrame");
  const img = practiceEl("practicePicture");
  frame.hidden = !(practice.showPictures && item.image_url && !item.imageHidden);
  if (frame.hidden) {
    img.removeAttribute("src");
    return;
  }
  img.onerror = () => { if (currentEntry()?.item === item) frame.hidden = true; };
  img.src = item.image_url;
}

// Only letters (and digits) count: accents, spaces, hyphens, apostrophes and any
// other punctuation can be left out or added. "pinata" matches "piñata",
// "acapella" matches "a capella" and "tamoshanter" matches "tam-o'-shanter".
function normalizeSpelling(text) {
  return (text || "").toLowerCase().normalize("NFD").replace(/[^\p{L}\p{N}]|\p{Lm}/gu, "");
}

// `unsure`: checked with "Check, but not sure". Scored the same, and flagged to revise.
function checkPracticeAnswer(unsure = false) {
  const entry = currentEntry();
  if (!entry || isAnswered(entry)) {
    nextPracticeWord();
    return;
  }

  const input = practiceEl("practiceInput");
  const typed = input.value.trim();
  if (!typed) {
    input.focus();
    return;
  }

  stopTimer();
  entry.typed = typed;
  entry.unsure = unsure;
  // The list's other spellings count too ("fertiliser", "brasier")
  entry.status = acceptedSpellings(entry.item).some(s => normalizeSpelling(s) === normalizeSpelling(typed))
    ? "correct" : "wrong";
  recordPracticeResult(entry);
  showAnswerState(entry);
  // Only on a fresh answer, not when an answered word is shown again
  if (entry.status === "correct" && typeof buddyBounceWord === "function") {
    buddyBounceWord(practiceEl("practiceFeedback").querySelector(".fb-word"), entry.item.word);
  }
  renderPracticeList();
  updatePracticeCounter();
}

function showAnswerState(entry) {
  const input = practiceEl("practiceInput");
  const feedback = practiceEl("practiceFeedback");
  const correct = entry.status === "correct";

  input.readOnly = true;
  input.classList.toggle("is-correct", correct);
  input.classList.toggle("is-wrong", !correct);

  feedback.className = `practice-feedback ${correct ? "correct" : "wrong"}`;
  if (correct) {
    feedback.innerHTML = `<div class="fb-title">${iconSvg("check-circle")}Correct!</div><div class="fb-word"></div>`;
  } else {
    feedback.innerHTML = `
      <div class="fb-title">${entry.timedOut ? `${iconSvg("clock")}Time's up` : `${iconSvg("x-circle")}Not quite`}</div>
      <div>Correct spelling: <span class="fb-word"></span></div>
      <div class="fb-typed-row">You typed: <span class="fb-typed"></span></div>
      <ul class="sd-notes"></ul>
      <ul class="spelling-tips fb-tips"></ul>`;
    // Line the two spellings up so the wrong letters stand out
    const steps = entry.typed ? spellingDiff(entry.item.word, entry.typed) : null;
    if (steps) {
      feedback.querySelector(".fb-word").append(renderSpellingDiff(steps, "want"));
      feedback.querySelector(".fb-typed").append(renderSpellingDiff(steps, "got"));
      feedback.querySelector(".sd-notes").replaceChildren(...mistakeNotes(steps).map(note => {
        const li = document.createElement("li");
        li.textContent = note;
        return li;
      }));
    } else {
      feedback.querySelector(".fb-word").textContent = entry.item.word;
      feedback.querySelector(".fb-typed-row").remove();
    }
    // A rule the mistake touched comes first ("This is where it slipped")
    renderSpellingTips(feedback.querySelector(".fb-tips"), tipsForMistake(entry.item, steps, 2));
  }
  if (correct) feedback.querySelector(".fb-word").textContent = entry.item.word;
  // The study list's other spellings, once the answer is in
  if (entry.item.alternate_spellings?.length) {
    const also = document.createElement("div");
    also.className = "fb-also";
    also.append(...studyListSpellingNodes(entry.item));
    feedback.querySelector(".fb-word").closest("div").after(also);
  }
  if (entry.unsure) {
    const note = document.createElement("div");
    note.className = "fb-unsure";
    setIconText(note, "question", "Saved to your Not sure words");
    feedback.append(note);
  }
  // Only after answering, so the page can't give the spelling away
  const mw = document.createElement("button");
  mw.type = "button";
  mw.className = "fb-mw";
  setIconText(mw, "book", "Show MW info");
  mw.addEventListener("click", () => showMWPanel(entry.item));
  // Keep focus in the answer box, so Enter still moves on to the next word
  mw.addEventListener("mousedown", event => event.preventDefault());
  feedback.append(mw);
  feedback.hidden = false;

  practiceEl("practiceCheckBtn").hidden = true;
  practiceEl("practiceUnsureBtn").hidden = true;
  const next = practiceEl("practiceNextBtn");
  next.hidden = false;
  next.textContent = nextUnansweredIndex() === -1 ? "See results →" : "Next word →";
}

// One attempt added to a practice record (the main one or a bee's)
function addAttempt(p, entry, at) {
  p.attempts++;
  p[entry.status]++;
  p.last = entry.status;
  p.lastAt = at;
  // The day of every attempt from TRACKING_START on, for Stats > Activity
  p.days = [...(p.days || []), dayNumber(new Date(at))];
  // Every attempt in order, oldest first: "c" = correct, "w" = wrong
  p.history = (p.history || "") + (entry.status === "correct" ? "c" : "w");
  // "Not sure" stays on until the word is spelled right without it
  if (entry.unsure) {
    p.unsure = true;
    if (entry.status === "correct") p.unsureCorrect = (p.unsureCorrect || 0) + 1;
  } else if (entry.status === "correct" && p.unsure) {
    p.unsure = false;
  }
  // The last few misspellings. Not when time ran out: whatever was
  // half-typed then isn't really an answer.
  if (entry.status === "wrong" && !entry.timedOut && entry.typed) {
    p.misspellings = [...(p.misspellings || []), { typed: entry.typed, at }].slice(-MAX_MISSPELLINGS);
  }
}

// Save one attempt for Stats and one for the selected set.
function recordPracticeResult(entry) {
  const item = entry.item;
  const at = new Date().toISOString();
  const set = practice.bee;
  saveAttempt(item, {
    scope: item._scope, word: item.word, set, status: entry.status, typed: entry.typed, timedOut: entry.timedOut,
    unsure: Boolean(entry.unsure), at
  });
  persistSavedTest();
  practice.sitting.words++;
  savePracticeSitting();
  buddyAnswer(entry);

  // The Learning list isn't redrawn here: it's hidden, slow (thousands of rows),
  // and switchTab() redraws it when Learning opens
  if (currentItem === item) renderWordCardStatus();
}

function nextUnansweredIndex() {
  const { entries, index } = practice;
  for (let step = 1; step <= entries.length; step++) {
    const i = (index + step) % entries.length;
    if (!isAnswered(entries[i])) return i;
  }
  return -1;
}

function nextPracticeWord() {
  cancelAutoNext();
  const next = nextUnansweredIndex();
  if (next === -1) finishPractice();
  else showQuestion(next, true);
}

function needsAnotherTry(entry) {
  return entry.status === "wrong" || Boolean(entry.unsure);
}

function finishPractice() {
  stopTimer();
  pauseActiveClock();
  cancelAutoNext();
  stopAllAudio();
  savePracticeSitting();
  // Ending or finishing a saved test removes it from Saved tests
  if (practice.savedId) storeSavedPracticeTest(practice.savedId, null);
  practice.savedId = null;
  const { correct, wrong, total } = testCounts();
  const answered = correct + wrong;
  const pct = answered ? Math.round((correct / answered) * 100) : 0;

  const doneTitle = practiceEl("practiceDoneTitle");
  if (!answered) doneTitle.textContent = "Test ended";
  else if (pct === 100) setIconText(doneTitle, "trophy", "Perfect score!");
  else if (pct >= 80) setIconText(doneTitle, "sparkle", "Great job!");
  else setIconText(doneTitle, "target", "Keep practicing!");
  practiceEl("practiceDoneScore").textContent = `${correct} / ${answered}`;
  const unanswered = total - answered;
  const timedOut = practice.entries.filter(e => e.timedOut).length;
  const unsure = practice.entries.filter(e => e.unsure).length;
  const again = practice.entries.filter(needsAnotherTry).length;
  practiceEl("practiceDoneText").textContent =
    `${pct}% correct` +
    (unsure ? ` · ${unsure} not sure` : "") +
    (again ? ` · ${again} to practice again` : "") +
    (timedOut ? ` · ${timedOut} ran out of time` : "") +
    (unanswered ? ` · ${unanswered} not answered` : "");

  const retry = practiceEl("practiceRetryBtn");
  retry.hidden = !again;
  const kind = !unsure ? "missed" : !wrong ? "not sure" : "missed or not sure";
  setIconText(retry, "repeat", `Practice ${again} ${kind} word${again === 1 ? "" : "s"}`);

  if (answered && !practice.saved) {
    practice.saved = true;
    savePracticeSession({
      at: new Date().toISOString(), // when the test ended
      startedAt: practice.startedAt,
      activeMs: practice.activeMs, // time actually spent on the test (pauses left out)
      scope: practice.scope,
      difficulty: practice.difficulty,
      letters: practice.letters,
      origins: practice.origins,
      label: practice.label,
      mode: practice.mode,
      practiceSet: practice.bee,
      total,
      correct,
      wrong,
      timedOut,
      unsure
    });
  }

  practice.index = -1;
  buddyResults(answered, pct);
  renderPracticeLetters();
  showPracticeScreen("practiceDone");
  renderPracticeList();
}

/* ---------------------------
   Audio (spoken only, never shown)
--------------------------- */
/* Origin / part of speech: read aloud like a bee pronouncer, and shown as text
   (neither gives away the spelling) */
const practiceInfoShown = {};

function clearPracticeInfo() {
  Object.keys(practiceInfoShown).forEach(key => delete practiceInfoShown[key]);
  const box = practiceEl("practiceInfo");
  box.innerHTML = "";
  box.hidden = true;
}

function showPracticeInfo(key, label, value) {
  speakAmerican(value);
  practiceInfoShown[key] = [label, value];
  const box = practiceEl("practiceInfo");
  box.innerHTML = "";
  ["origin", "pos"].forEach(k => {
    if (!practiceInfoShown[k]) return;
    const [l, v] = practiceInfoShown[k];
    const row = document.createElement("span");
    const labelEl = document.createElement("span");
    labelEl.className = "info-label";
    labelEl.textContent = l;
    row.append(labelEl, v);
    box.appendChild(row);
  });
  box.hidden = false;
}

function playPracticeWord() {
  const item = currentEntry()?.item;
  if (!item) return;
  playWordPronunciations(item);
}

/* ---------------------------
   Left-hand list and counters
--------------------------- */
function testCounts() {
  const entries = practice?.entries || [];
  return {
    total: entries.length,
    correct: entries.filter(e => e.status === "correct").length,
    wrong: entries.filter(e => e.status === "wrong").length
  };
}

function updatePracticeCounter() {
  const { total, correct, wrong } = testCounts();
  const bee = practice.bee === INITIAL_PRACTICE_SET ? "" : ` · ${practiceSetTitle(practice.bee)}`;
  practiceEl("practiceCounter").textContent = `Word ${practice.index + 1} of ${total}${bee}`;
  practiceEl("practiceScore").textContent = total ? `✓ ${correct} · ✗ ${wrong} · ${total} words` : "";
  practiceEl("tallyTotal").textContent = total;
  practiceEl("tallyCorrect").textContent = correct;
  practiceEl("tallyWrong").textContent = wrong;
  practiceEl("tallyLeft").textContent = total - correct - wrong;
}

let practiceRows = []; // the rows on screen: { entry, key, row }

// Only rows that changed are rebuilt: a test can have hundreds
function renderPracticeList() {
  const list = practiceEl("practiceList");
  if (!practice || practiceRows.length !== practice.entries.length) {
    list.innerHTML = "";
    practiceRows = [];
  }

  if (!practice) return; // start screen: the panel is hidden

  const { total, correct, wrong } = testCounts();
  practiceEl("practiceScore").textContent = `✓ ${correct} · ✗ ${wrong} · ${total} words`;

  let currentRow = null;
  practice.entries.forEach((entry, i) => {
    const current = i === practice.index;
    const key = [entry.status, entry.timedOut, entry.unsure, current].join();
    const shown = practiceRows[i];
    if (shown?.entry === entry && shown.key === key) {
      if (current) currentRow = shown.row;
      return;
    }
    const row = document.createElement("div");
    row.className = "practice-item";
    if (entry.status) row.classList.add(entry.status);
    if (current) {
      row.classList.add("current");
      currentRow = row;
    }

    const num = document.createElement("span");
    num.className = "pi-num";
    num.textContent = `${i + 1}.`;
    row.appendChild(num);

    if (isAnswered(entry)) {
      const word = document.createElement("span");
      word.textContent = entry.item.word;
      if (entry.timedOut) word.append(iconEl("clock")); // ran out of time
      if (entry.unsure) word.append(iconEl("question"));
      row.appendChild(word);
    } else {
      const blank = document.createElement("span");
      blank.className = "pi-blank";
      row.appendChild(blank);
    }

    row.onclick = () => {
      if (practice.index === -1) return; // results screen: list is read-only
      showQuestion(i, !isAnswered(entry));
    };
    if (shown) shown.row.replaceWith(row);
    else list.appendChild(row);
    practiceRows[i] = { entry, key, row };
  });

  // Keep the current word visible without scrolling the whole page
  const panel = practiceEl("practiceListPanel");
  if (currentRow && panel.scrollHeight > panel.clientHeight) {
    const top = currentRow.offsetTop - panel.clientHeight / 2;
    panel.scrollTop = Math.max(0, top);
  }
}

// "Not attempted" is locked so words are learned before they're tested;
// tapping it gets a (hopefully funny) nudge back to the Learning card
const LEARN_FIRST_JOKES = [
  ["🐝", "Whoa there, speedy bee! You can't test words you haven't met yet. Go say hello to them on the Learning card first."],
  ["🦉", "Even the wisest owl reads the book before the quiz. Hoo-hoo-hop over to Learning!"],
  ["🍪", "Testing words you haven't learned is like eating cookies before they're baked. Gooey. Learn them first!"],
  ["🐢", "Slow and steady wins the spelling bee. Learn the words, then come back and crush the test."],
  ["🧙", "Even wizards practice their spells before casting them. Off to Learning, young speller!"],
  ["🦖", "A T. rex once tried a test without learning. Now it's extinct. Coincidence? Learn first!"]
];
const LEARN_50_JOKES = [
  ["🐝", `Bzzt! This hive only opens at ${MIN_LEARNED_WORDS} words. No honey for early bees!`],
  ["🎢", `Sorry, you must be ${MIN_LEARNED_WORDS} words tall to ride this test!`],
  ["🚀", `Houston, we have a problem! This rocket needs ${MIN_LEARNED_WORDS} words of fuel before it can launch.`],
  ["🍕", `Nobody orders a pizza with just a few toppings. This test needs ${MIN_LEARNED_WORDS} words on it!`],
  ["🐒", `Even the monkeys at the zoo learn ${MIN_LEARNED_WORDS} words before showtime. Back to Learning!`],
  ["🦸", `Every superhero needs training first. Yours is ${MIN_LEARNED_WORDS} words long!`]
];
let lastJoke = -1;

function showLearnFirstDialog(emoji, text, parentOption = false) {
  practiceEl("learnFirstDialog").returnValue = "";
  practiceEl("parentUnlockBtn").hidden = !parentOption;
  practiceEl("learnFirstEmoji").textContent = emoji;
  practiceEl("learnFirstText").textContent = text;
  practiceEl("learnFirstDialog").showModal();
}

function pickJoke(jokes) {
  let pick;
  do { pick = Math.floor(Math.random() * jokes.length); } while (pick === lastJoke);
  lastJoke = pick;
  return jokes[pick];
}

function showLearnFirst(event) {
  if (!pendingModeInput().disabled) return;
  event.preventDefault();
  showLearnFirstDialog(...pickJoke(LEARN_FIRST_JOKES));
}

// Tapping "Completed in Learning" while it's locked, or pressing Start with
// nothing else to test, gets a joke plus how far there is to go
function showLearnedLocked(event) {
  if (practiceBee !== INITIAL_PRACTICE_SET || !learnedModeInput().disabled) return;
  event.preventDefault();
  const learned = wordsForModes(practicePool(), ["learned"]).length;
  const left = MIN_LEARNED_WORDS - learned;
  const [emoji, joke] = pickJoke(LEARN_50_JOKES);
  showLearnFirstDialog(emoji, `${joke} You've done ${learned} so far, just ${left} more to go!`, true);
}

/* ---------------------------
   Wiring
--------------------------- */
document.addEventListener("DOMContentLoaded", () => {
  practiceEl("practiceStartBtn").addEventListener("click", event => {
    const modes = selectedModes();
    const items = wordsForModes(practicePool(), modes);
    if (!items.length) return showLearnedLocked(event);
    startPractice(items, modes.join("+"), practiceSetLabel(modes));
    if (practiceBee === INITIAL_PRACTICE_SET) lockLifted = false;
  });
  document.querySelectorAll("#practiceFilters .multi-select:not(.filter-select):not(.set-select) input").forEach(input => {
    input.addEventListener("change", practiceFiltersChanged);
  });
  wireFilterSelect("practiceOriginFilter", practiceFiltersChanged);
  practiceEl("clearPracticeFilters").addEventListener("click", clearPracticeFilters);
  practiceEl("parentForm").addEventListener("submit", checkParentCode);
  practiceEl("parentCancelBtn").addEventListener("click", () => practiceEl("parentDialog").close());
  practiceEl("lockOnBtn").addEventListener("click", () => setLockLifted(false));
  document.querySelectorAll('input[name="practiceMode"]').forEach(input => {
    input.addEventListener("change", showPracticeStart);
  });
  wirePracticeSetDropdown("practiceSetFilter", set => {
    setPracticeBee(set);
    practiceFiltersChanged();
  });
  loadPracticeBee(); // this browser's choice for now; the saved one once progress loads
  document.querySelector(".mode-option.mode-pending").addEventListener("click", showLearnFirst);
  document.querySelector(".mode-option.mode-learned").addEventListener("click", showLearnedLocked);
  // A tap outside the pop-up (on the dimmed backdrop) closes it too. Backdrop
  // taps report the dialog itself as the target, so check they're outside its box
  practiceEl("learnFirstDialog").addEventListener("click", event => {
    const dialog = event.currentTarget;
    if (event.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    const inside = event.clientX >= box.left && event.clientX <= box.right &&
                   event.clientY >= box.top && event.clientY <= box.bottom;
    if (!inside) dialog.close();
  });
  practiceEl("learnFirstDialog").addEventListener("close", event => {
    if (event.target.returnValue === "learn") switchTab("learning");
    if (event.target.returnValue === "parent") showParentUnlock();
  });

  practiceEl("practiceRestartBtn").addEventListener("click", () => {
    practice = null;
    showPracticeStart();
  });
  practiceEl("practiceRetryBtn").addEventListener("click", () => {
    const missed = practice.entries.filter(needsAnotherTry).map(e => e.item);
    startPractice(missed, "wrong", `${practice.label} · Retry`, practiceSetOf(practice.bee));
  });
  practiceEl("practiceEndBtn").addEventListener("click", finishPractice);
  practiceEl("practiceSaveBtn").addEventListener("click", savePracticeForLater);
  practiceEl("practiceNextBtn").addEventListener("click", nextPracticeWord);

  practiceEl("practiceForm").addEventListener("submit", event => {
    event.preventDefault();
    checkPracticeAnswer();
  });
  practiceEl("practiceUnsureBtn").addEventListener("click", () => checkPracticeAnswer(true));
  // Keep focus in the answer box, so Enter still moves on to the next word
  practiceEl("practiceUnsureBtn").addEventListener("mousedown", event => event.preventDefault());
  // Enter after answering moves on (the Check button is hidden by then,
  // so don't rely on the form's implicit submit)
  practiceEl("practiceInput").addEventListener("input", buddyStopShow);
  practiceEl("practiceInput").addEventListener("keydown", event => {
    if (event.key === "Enter" && event.target.readOnly) {
      event.preventDefault();
      nextPracticeWord();
    }
  });

  practiceEl("practiceMWBtn").addEventListener("click", () => {
    playPrimaryPronunciation(currentEntry()?.item);
  });
  // Cycle through the alternate pronunciations without revealing the word.
  practiceEl("practiceAltBtn").addEventListener("click", () => {
    const urls = wordPronunciationUrls(currentEntry()?.item);
    if (urls.length < 2) return;
    practice.altPronunciation = (practice.altPronunciation % (urls.length - 1)) + 1;
    playRecording(urls[practice.altPronunciation]);
  });
  practiceEl("practiceUSBtn").addEventListener("click", () => {
    const item = currentEntry()?.item;
    if (item) speakAmerican(item.word);
  });
  practiceEl("practiceDefBtn").addEventListener("click", () => {
    const item = currentEntry()?.item;
    if (item?.definition) speakAmerican(item.definition);
  });
  practiceEl("practiceSentBtn").addEventListener("click", () => {
    const item = currentEntry()?.item;
    if (item?.sentence) speakAmerican(item.sentence);
  });
  practiceEl("practiceOriginBtn").addEventListener("click", () => {
    const item = currentEntry()?.item;
    if (item?.origin) showPracticeInfo("origin", "Origin", item.origin);
  });
  practiceEl("practicePosBtn").addEventListener("click", () => {
    const item = currentEntry()?.item;
    if (item?.part_of_speech) showPracticeInfo("pos", "Part of speech", item.part_of_speech);
  });

  renderPracticeList();
});
