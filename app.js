(() => {
  "use strict";

  const STORAGE_KEY = "scpm_practice_state_v1";
  const PREFS_KEY = "scpm_practice_prefs_v1";
  const LETTERS = ["A", "B", "C", "D", "E", "F"];

  const rawData = window.SCPM_DATA || { meta: {}, scenarios: [] };
  const scenarios = (rawData.scenarios || []).slice().sort((a, b) => {
    const ca = a.chapterNum ?? 999;
    const cb = b.chapterNum ?? 999;
    if (ca !== cb) return ca - cb;
    return (a.index ?? 0) - (b.index ?? 0);
  });

  // Build quick lookup
  const scenarioById = new Map(scenarios.map((s) => [String(s.id), s]));

  // Persistent state
  let state = loadJSON(STORAGE_KEY, {
    answers: {},       // { [scenarioId]: { [qIdx]: optionIndex } }
    revealed: {},      // { [scenarioId]: { [qIdx]: true } }
    bookmarks: {},     // { [`${scenarioId}:${qIdx}`]: true }
    flags: {},         // { [`${scenarioId}:${qIdx}`]: true }
    notes: {},         // { [scenarioId]: "text" }
    examSubmitted: {}, // { [scenarioId]: true }
    timers: {},        // { [scenarioId]: secondsElapsed }
    lastScenarioId: null,
  });

  let prefs = loadJSON(PREFS_KEY, {
    theme: "light",
    proseSize: 15,
    mode: "practice",   // "practice" | "exam"
    allQuestions: false,
    leftWidthPct: 47,
  });

  // UI view state
  let currentView = "dashboard"; // "dashboard" | "scenario" | "bookmarks" | "incorrect"
  let selectedChapter = "all";
  let selectedFilter = "all";
  let searchQuery = "";
  let currentScenarioId = null;
  let currentQIdx = 0;
  let timerInterval = null;
  let timerRunning = false;

  // DOM helpers
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function loadJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return structuredCloneFallback(fallback);
      const parsed = JSON.parse(raw);
      return Object.assign(structuredCloneFallback(fallback), parsed);
    } catch {
      return structuredCloneFallback(fallback);
    }
  }
  function structuredCloneFallback(obj) {
    return JSON.parse(JSON.stringify(obj));
  }
  function saveState() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch {}
  }
  function savePrefs() {
    try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch {}
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $("#toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 2200);
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function sanitizeHtml(html) {
    if (!html) return "";
    // Remove script/style/iframe tags just in case
    const tmp = document.createElement("div");
    tmp.innerHTML = String(html);
    tmp.querySelectorAll("script, style, iframe, object, embed").forEach((n) => n.remove());
    return tmp.innerHTML;
  }

  // Stats helpers
  function getScenarioProgress(sc) {
    const total = sc.questions.length;
    const ansMap = state.answers[sc.id] || {};
    let attempted = 0;
    let graded = 0;
    let correct = 0;
    let bookmarked = 0;
    sc.questions.forEach((q, idx) => {
      const key = `${sc.id}:${idx}`;
      if (state.bookmarks[key]) bookmarked++;
      if (ansMap[idx] !== undefined && ansMap[idx] !== null) {
        attempted++;
        if (q.correctIndex !== null && q.correctIndex !== undefined) {
          graded++;
          if (ansMap[idx] === q.correctIndex) correct++;
        }
      }
    });
    let status = "none";
    if (total === 0) status = "empty";
    else if (attempted >= total) status = "completed";
    else if (attempted > 0) status = "inprogress";
    return { total, attempted, graded, correct, bookmarked, status };
  }

  function getGlobalStats() {
    let scCompleted = 0;
    let totalQ = 0;
    let attemptedQ = 0;
    let gradedQ = 0;
    let correctQ = 0;
    let incorrectQ = 0;
    let bookmarkedQ = 0;

    scenarios.forEach((sc) => {
      const p = getScenarioProgress(sc);
      if (p.status === "completed") scCompleted++;
      totalQ += p.total;
      attemptedQ += p.attempted;
      gradedQ += p.graded;
      correctQ += p.correct;
      incorrectQ += p.graded - p.correct;
      bookmarkedQ += p.bookmarked;
    });

    return {
      totalScenarios: scenarios.length,
      scCompleted,
      totalQ,
      attemptedQ,
      gradedQ,
      correctQ,
      incorrectQ,
      bookmarkedQ,
      accuracy: gradedQ > 0 ? Math.round((correctQ / gradedQ) * 100) : null,
    };
  }

  function getChapters() {
    const map = new Map();
    scenarios.forEach((sc) => {
      const chKey = sc.chapter || "Other";
      if (!map.has(chKey)) {
        map.set(chKey, {
          key: chKey,
          num: sc.chapterNum ?? 999,
          scenarios: [],
          totalQ: 0,
          attemptedQ: 0,
        });
      }
      const g = map.get(chKey);
      g.scenarios.push(sc);
      const p = getScenarioProgress(sc);
      g.totalQ += p.total;
      g.attemptedQ += p.attempted;
    });
    return Array.from(map.values()).sort((a, b) => a.num - b.num || a.key.localeCompare(b.key));
  }

  function getFilteredScenarios() {
    const q = searchQuery.trim().toLowerCase();
    return scenarios.filter((sc) => {
      if (selectedChapter !== "all" && (sc.chapter || "Other") !== selectedChapter) return false;
      const p = getScenarioProgress(sc);
      if (selectedFilter === "unattempted" && p.status !== "none") return false;
      if (selectedFilter === "inprogress" && p.status !== "inprogress") return false;
      if (selectedFilter === "completed" && p.status !== "completed") return false;
      if (selectedFilter === "has-bookmarks" && p.bookmarked === 0) return false;
      if (q) {
        const hay = [
          sc.title,
          sc.chapter,
          sc.topic,
          sc.label,
          sc.id,
          sc.scenarioHtml,
          ...sc.questions.map((item) => item.stemHtml + " " + (item.options || []).join(" ")),
        ].join(" ").toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  // Apply theme & preferences
  function applyPrefs() {
    document.documentElement.setAttribute("data-theme", prefs.theme);
    $("#icon-moon").classList.toggle("hidden", prefs.theme === "dark");
    $("#icon-sun").classList.toggle("hidden", prefs.theme !== "dark");
    document.documentElement.style.setProperty("--prose-size", `${prefs.proseSize}px`);
    $$(".mode-btn").forEach((b) => b.classList.toggle("active", b.dataset.mode === prefs.mode));
    $("#btn-sc-layout").textContent = prefs.allQuestions ? "Single Q" : "All Qs";
    if (window.innerWidth > 960) {
      $("#pane-scenario").style.width = `${prefs.leftWidthPct}%`;
    }
  }

  // Render Sidebar
  function renderSidebar() {
    const gs = getGlobalStats();
    $("#nav-total-scenarios").textContent = gs.totalScenarios;
    $("#nav-bookmarked").textContent = gs.bookmarkedQ;
    $("#nav-incorrect").textContent = gs.incorrectQ;

    $$(".nav-item").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.view === currentView && (currentView !== "dashboard" || selectedChapter === "all"));
    });

    const chapters = getChapters();
    const list = $("#chapter-list");
    list.innerHTML = chapters.map((ch) => {
      const pct = ch.totalQ > 0 ? Math.round((ch.attemptedQ / ch.totalQ) * 100) : 0;
      const isActive = currentView === "dashboard" && selectedChapter === ch.key;
      const topicPreview = ch.scenarios.length > 0 ? ch.scenarios[0].chapter : ch.key;
      return `
        <button class="chapter-item ${isActive ? "active" : ""}" data-chapter="${escapeHtml(ch.key)}">
          <div class="chapter-item-top">
            <span class="chapter-item-name">${escapeHtml(topicPreview)}</span>
            <span class="chapter-item-count">${ch.attemptedQ}/${ch.totalQ} Q · ${ch.scenarios.length} CS</span>
          </div>
          <div class="chapter-progress-track">
            <div class="chapter-progress-fill" style="width:${pct}%"></div>
          </div>
        </button>
      `;
    }).join("");

    list.querySelectorAll(".chapter-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectedChapter = btn.dataset.chapter;
        showView("dashboard");
        if (window.innerWidth <= 960) $("#sidebar").classList.add("collapsed");
      });
    });
  }

  // Render Dashboard
  function renderDashboard() {
    const gs = getGlobalStats();
    const meta = rawData.meta || {};
    $("#hero-meta").textContent = `${meta.course || "CA Final"} · ${meta.paper || "SET B - SCPM"} · ${gs.totalScenarios} Case Scenarios · ${gs.totalQ} MCQs${meta.extractedAt ? ` · Updated ${meta.extractedAt}` : ""}`;
    $("#stat-scenarios").textContent = gs.totalScenarios;
    $("#stat-scenarios-done").textContent = `${gs.scCompleted} completed`;
    $("#stat-questions").textContent = gs.totalQ;
    $("#stat-questions-done").textContent = `${gs.attemptedQ} attempted`;
    $("#stat-accuracy").textContent = gs.accuracy !== null ? `${gs.accuracy}%` : "—";
    $("#stat-accuracy-sub").textContent = `${gs.correctQ} correct / ${gs.gradedQ} graded`;
    $("#stat-bookmarked").textContent = gs.bookmarkedQ;

    const btnCont = $("#btn-continue-last");
    if (state.lastScenarioId && scenarioById.has(String(state.lastScenarioId))) {
      btnCont.classList.remove("hidden");
    } else {
      btnCont.classList.add("hidden");
    }
    $("#btn-practice-weak").classList.toggle("hidden", gs.incorrectQ === 0);

    const list = getFilteredScenarios();
    $("#list-heading").textContent = selectedChapter === "all"
      ? `All Scenarios (${list.length})`
      : `${selectedChapter} (${list.length})`;

    const grid = $("#scenario-grid");
    const empty = $("#empty-list-state");
    if (list.length === 0) {
      grid.innerHTML = "";
      empty.classList.remove("hidden");
      return;
    }
    empty.classList.add("hidden");

    grid.innerHTML = list.map((sc) => {
      const p = getScenarioProgress(sc);
      let badgeCls = "none";
      let badgeText = "Not Started";
      if (p.status === "empty") {
        badgeCls = "empty";
        badgeText = "Empty on Portal";
      } else if (p.status === "completed") {
        badgeCls = "done";
        badgeText = p.graded > 0 ? `Done · ${p.correct}/${p.graded}` : "Completed";
      } else if (p.status === "inprogress") {
        badgeCls = "progress";
        badgeText = `${p.attempted}/${p.total} Done`;
      }

      const displayTopic = sc.topic ? `${sc.topic}` : sc.title;
      return `
        <button class="sc-card" data-sc-id="${escapeHtml(sc.id)}">
          <div class="sc-card-top">
            <span class="sc-chip">${escapeHtml(sc.chapter || "CS")} · ${escapeHtml(sc.label || `#${sc.index}`)}</span>
            <span class="sc-status ${badgeCls}">${escapeHtml(badgeText)}</span>
          </div>
          <div class="sc-card-topic">${escapeHtml(displayTopic)}</div>
          <div class="sc-card-meta">
            <span>${p.total} MCQ${p.total === 1 ? "" : "s"}${p.bookmarked ? ` · ★ ${p.bookmarked}` : ""}</span>
            <span>#${sc.index ?? sc.id}</span>
          </div>
        </button>
      `;
    }).join("");

    grid.querySelectorAll(".sc-card").forEach((card) => {
      card.addEventListener("click", () => openScenario(card.dataset.scId));
    });
  }

  // Render Bookmarks / Incorrect Drill View
  function renderDrill(mode) {
    const isBookmarks = mode === "bookmarks";
    $("#drill-title").textContent = isBookmarks ? "Bookmarked MCQs" : "Incorrect / Review MCQs";
    const items = [];
    scenarios.forEach((sc) => {
      const ansMap = state.answers[sc.id] || {};
      sc.questions.forEach((q, idx) => {
        const key = `${sc.id}:${idx}`;
        if (isBookmarks && state.bookmarks[key]) {
          items.push({ sc, q, idx, chosen: ansMap[idx] });
        } else if (!isBookmarks && ansMap[idx] !== undefined && q.correctIndex !== null && q.correctIndex !== undefined && ansMap[idx] !== q.correctIndex) {
          items.push({ sc, q, idx, chosen: ansMap[idx] });
        }
      });
    });

    $("#drill-count").textContent = `${items.length} MCQ${items.length === 1 ? "" : "s"}`;
    const container = $("#drill-container");
    if (items.length === 0) {
      container.innerHTML = `<div class="empty-state"><p>${isBookmarks ? "No bookmarked MCQs yet. Press the star button or B while practicing to save tricky questions." : "No incorrect MCQs right now — great work!"}</p></div>`;
      return;
    }

    container.innerHTML = items.map(({ sc, q, idx, chosen }) => {
      const hasAnswer = chosen !== undefined && chosen !== null;
      const key = `${sc.id}:${idx}`;
      const isBm = !!state.bookmarks[key];
      const opts = (q.options || []).map((opt, oi) => {
        const isCorrect = q.correctIndex === oi;
        const isChosen = chosen === oi;
        let cls = "";
        let tag = "";
        if (hasAnswer && q.correctIndex !== null) {
          if (isCorrect) { cls = "correct"; tag = "Correct"; }
          else if (isChosen) { cls = "wrong"; tag = "Your Answer"; }
        }
        return `
          <button class="opt-btn ${cls}" data-sc="${escapeHtml(sc.id)}" data-q="${idx}" data-opt="${oi}">
            <span class="opt-letter">${LETTERS[oi] || oi + 1}</span>
            <span>${sanitizeHtml(opt)}</span>
            ${tag ? `<span class="opt-tag">${tag}</span>` : ""}
          </button>
        `;
      }).join("");

      const exp = (hasAnswer && q.explanationHtml) ? `
        <div class="explanation-box">
          <div class="explanation-title">Official Explanation</div>
          <div class="prose">${sanitizeHtml(q.explanationHtml)}</div>
        </div>` : "";

      return `
        <div class="q-card">
          <div class="q-head">
            <button class="drill-context" data-open-sc="${escapeHtml(sc.id)}" data-open-q="${idx}">${escapeHtml(sc.title)} · Q${idx + 1}</button>
            <div class="q-actions">
              <button class="q-tool-btn ${isBm ? "active-bookmark" : ""}" data-bm-key="${escapeHtml(key)}">${isBm ? "★ Saved" : "☆ Save"}</button>
            </div>
          </div>
          <div class="q-stem prose">${sanitizeHtml(q.stemHtml)}</div>
          <div class="options-list">${opts}</div>
          ${exp}
        </div>
      `;
    }).join("");

    container.querySelectorAll("[data-open-sc]").forEach((btn) => {
      btn.addEventListener("click", () => openScenario(btn.dataset.openSc, Number(btn.dataset.openQ)));
    });
    container.querySelectorAll("[data-bm-key]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const k = btn.dataset.bmKey;
        if (state.bookmarks[k]) delete state.bookmarks[k];
        else state.bookmarks[k] = true;
        saveState();
        renderSidebar();
        renderDrill(mode);
      });
    });
    container.querySelectorAll(".opt-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const scId = btn.dataset.sc;
        const qi = Number(btn.dataset.q);
        const oi = Number(btn.dataset.opt);
        state.answers[scId] = state.answers[scId] || {};
        state.answers[scId][qi] = oi;
        state.revealed[scId] = state.revealed[scId] || {};
        state.revealed[scId][qi] = true;
        saveState();
        renderSidebar();
        renderDrill(mode);
      });
    });
  }

  // Timer helpers
  function formatTime(sec) {
    const s = Math.max(0, Math.floor(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }

  function stopTimer() {
    timerRunning = false;
    clearInterval(timerInterval);
    timerInterval = null;
    $("#btn-timer-toggle").textContent = "▶";
  }

  function startTimer() {
    if (!currentScenarioId) return;
    stopTimer();
    timerRunning = true;
    $("#btn-timer-toggle").textContent = "❚❚";
    timerInterval = setInterval(() => {
      state.timers[currentScenarioId] = (state.timers[currentScenarioId] || 0) + 1;
      $("#timer-display").textContent = formatTime(state.timers[currentScenarioId]);
      if (state.timers[currentScenarioId] % 5 === 0) saveState();
    }, 1000);
  }

  function toggleTimer() {
    if (timerRunning) stopTimer();
    else startTimer();
  }

  // Open Scenario
  function openScenario(id, startQIdx = 0) {
    const sc = scenarioById.get(String(id));
    if (!sc) return;
    currentScenarioId = String(sc.id);
    currentQIdx = Math.min(Math.max(0, startQIdx), Math.max(0, sc.questions.length - 1));
    state.lastScenarioId = currentScenarioId;
    saveState();

    showView("scenario");
    $("#timer-display").textContent = formatTime(state.timers[currentScenarioId] || 0);
    startTimer();
  }

  // Render Scenario View
  function renderScenario() {
    const sc = scenarioById.get(String(currentScenarioId));
    if (!sc) return;

    $("#sc-chapter").textContent = `${sc.chapter || "Case Scenario"} · ${sc.label || `#${sc.index}`}`;
    $("#sc-title").textContent = sc.topic || sc.title;
    $("#sc-portal-badge").textContent = `Portal ID: ${sc.id}${sc.resultId ? ` · Result: ${sc.resultId}` : ""}`;
    $("#sc-notes-input").value = state.notes[sc.id] || "";

    const bodyHtml = sc.scenarioHtml
      ? sanitizeHtml(sc.scenarioHtml)
      : `<div class="empty-state"><p>No case scenario narrative was populated for this item on the portal.</p></div>`;
    $("#sc-body").innerHTML = sc.note
      ? `<div class="explanation-box neutral" style="margin-top:0;margin-bottom:14px;"><div class="explanation-title">Note</div><div>${escapeHtml(sc.note)}</div></div>${bodyHtml}`
      : bodyHtml;

    const ansMap = state.answers[sc.id] || {};
    const revMap = state.revealed[sc.id] || {};
    const isExam = prefs.mode === "exam";
    const isSubmitted = !!state.examSubmitted[sc.id];

    // Palette
    const p = getScenarioProgress(sc);
    $("#palette-summary").textContent = `${p.attempted} / ${p.total} answered`;
    $("#palette-dots").innerHTML = sc.questions.map((q, idx) => {
      const key = `${sc.id}:${idx}`;
      const chosen = ansMap[idx];
      const hasAns = chosen !== undefined && chosen !== null;
      const showResult = (!isExam && (hasAns || revMap[idx])) || (isExam && isSubmitted);
      let cls = "";
      if (showResult && hasAns && q.correctIndex !== null && q.correctIndex !== undefined) {
        cls = chosen === q.correctIndex ? "correct" : "wrong";
      } else if (hasAns) {
        cls = "answered";
      }
      if (!prefs.allQuestions && idx === currentQIdx) cls += " active";
      if (state.flags[key]) cls += " flagged";
      return `<button class="p-dot ${cls}" data-jump="${idx}" title="Question ${idx + 1}">${idx + 1}</button>`;
    }).join("");

    $("#palette-dots").querySelectorAll(".p-dot").forEach((dot) => {
      dot.addEventListener("click", () => {
        currentQIdx = Number(dot.dataset.jump);
        if (prefs.allQuestions) {
          const target = $(`#q-card-${currentQIdx}`);
          if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
        } else {
          renderScenario();
        }
      });
    });

    // Exam banner
    const banner = $("#exam-banner");
    if (isExam && isSubmitted) {
      const pct = p.graded > 0 ? Math.round((p.correct / p.graded) * 100) : 0;
      banner.classList.remove("hidden");
      banner.innerHTML = `
        <div><strong>Exam Submitted — Score: ${p.correct} / ${p.graded} (${pct}%)</strong> · ${p.attempted}/${p.total} attempted in ${formatTime(state.timers[sc.id] || 0)}</div>
        <button id="btn-retake-exam" class="secondary-btn compact">Retake</button>
      `;
      $("#btn-retake-exam").addEventListener("click", () => resetCurrentScenario());
    } else {
      banner.classList.add("hidden");
    }

    // Questions container
    const qContainer = $("#questions-container");
    if (sc.questions.length === 0) {
      qContainer.innerHTML = `<div class="empty-state"><p>No questions were populated for this scenario on the ICAI BoS portal${sc.note ? ` (${escapeHtml(sc.note)})` : ""}.</p></div>`;
      $("#question-nav").classList.add("hidden");
    } else {
      $("#question-nav").classList.toggle("hidden", prefs.allQuestions && !(isExam && !isSubmitted));
      const indices = prefs.allQuestions ? sc.questions.map((_, i) => i) : [currentQIdx];
      qContainer.innerHTML = indices.map((idx) => renderQuestionCard(sc, idx, ansMap, revMap, isExam, isSubmitted)).join("");
      wireQuestionEvents(qContainer, sc, isExam, isSubmitted);
    }

    // Bottom navigation buttons
    $("#btn-q-prev").disabled = currentQIdx <= 0;
    $("#btn-q-prev").classList.toggle("hidden", prefs.allQuestions);
    $("#btn-q-next").disabled = currentQIdx >= sc.questions.length - 1;
    $("#btn-q-next").classList.toggle("hidden", prefs.allQuestions || (isExam && !isSubmitted && currentQIdx === sc.questions.length - 1));
    $("#btn-exam-submit").classList.toggle("hidden", !(isExam && !isSubmitted && sc.questions.length > 0));

    // Prev / Next Scenario
    const scPos = scenarios.findIndex((s) => String(s.id) === String(sc.id));
    $("#btn-prev-scenario").disabled = scPos <= 0;
    $("#btn-next-scenario").disabled = scPos < 0 || scPos >= scenarios.length - 1;
  }

  function renderQuestionCard(sc, idx, ansMap, revMap, isExam, isSubmitted) {
    const q = sc.questions[idx];
    const key = `${sc.id}:${idx}`;
    const chosen = ansMap[idx];
    const hasAns = chosen !== undefined && chosen !== null;
    const isRevealed = (!isExam && (hasAns || revMap[idx])) || (isExam && isSubmitted);
    const hasKey = q.correctIndex !== null && q.correctIndex !== undefined;
    const isBm = !!state.bookmarks[key];
    const isFlag = !!state.flags[key];

    const optsHtml = (q.options || []).map((opt, oi) => {
      const isChosen = chosen === oi;
      const isCorrect = hasKey && q.correctIndex === oi;
      let cls = "";
      let tag = "";
      if (isRevealed && hasKey) {
        if (isCorrect) {
          cls = "correct";
          tag = isChosen ? "✓ Your Answer" : "✓ Correct";
        } else if (isChosen) {
          cls = "wrong";
          tag = "✗ Your Answer";
        }
      } else if (isChosen) {
        cls = "selected";
        tag = "Selected";
      }
      return `
        <button class="opt-btn ${cls}" data-q="${idx}" data-opt="${oi}">
          <span class="opt-letter">${LETTERS[oi] || oi + 1}</span>
          <span>${sanitizeHtml(opt)}</span>
          ${tag ? `<span class="opt-tag">${tag}</span>` : ""}
        </button>
      `;
    }).join("");

    let expHtml = "";
    if (isRevealed) {
      if (q.explanationHtml) {
        expHtml = `
          <div class="explanation-box ${hasKey ? "" : "neutral"}">
            <div class="explanation-title">${hasKey ? "Official Explanation" : "Explanation"}</div>
            <div class="prose">${sanitizeHtml(q.explanationHtml)}</div>
          </div>
        `;
      } else if (!hasKey) {
        expHtml = `
          <div class="explanation-box neutral">
            <div class="explanation-title">Answer Key Unavailable</div>
            <div>This question did not include an official answer key from the portal.</div>
          </div>
        `;
      }
    }

    const revealBtn = (!isExam && !isRevealed && (hasKey || q.explanationHtml))
      ? `<button class="q-tool-btn" data-reveal="${idx}">Show Answer</button>`
      : "";
    const clearBtn = (hasAns && !(isExam && isSubmitted))
      ? `<button class="q-tool-btn" data-clear-q="${idx}">Clear</button>`
      : "";

    return `
      <div class="q-card" id="q-card-${idx}">
        <div class="q-head">
          <span class="q-num-badge">Question ${idx + 1} of ${sc.questions.length}</span>
          <div class="q-actions">
            ${isExam ? `<button class="q-tool-btn ${isFlag ? "active-flag" : ""}" data-flag="${idx}">${isFlag ? "⚑ Flagged" : "⚐ Flag"}</button>` : ""}
            <button class="q-tool-btn ${isBm ? "active-bookmark" : ""}" data-bm="${idx}">${isBm ? "★ Bookmarked" : "☆ Bookmark"}</button>
          </div>
        </div>
        <div class="q-stem prose">${sanitizeHtml(q.stemHtml)}</div>
        <div class="options-list">${optsHtml}</div>
        ${(revealBtn || clearBtn) ? `<div class="q-feedback-bar">${revealBtn}${clearBtn}</div>` : ""}
        ${expHtml}
      </div>
    `;
  }

  function wireQuestionEvents(container, sc, isExam, isSubmitted) {
    container.querySelectorAll(".opt-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (isExam && isSubmitted) return;
        const qi = Number(btn.dataset.q);
        const oi = Number(btn.dataset.opt);
        state.answers[sc.id] = state.answers[sc.id] || {};
        state.answers[sc.id][qi] = oi;
        if (!isExam) {
          state.revealed[sc.id] = state.revealed[sc.id] || {};
          state.revealed[sc.id][qi] = true;
        }
        saveState();
        renderSidebar();
        renderScenario();
      });
    });

    container.querySelectorAll("[data-reveal]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const qi = Number(btn.dataset.reveal);
        state.revealed[sc.id] = state.revealed[sc.id] || {};
        state.revealed[sc.id][qi] = true;
        saveState();
        renderScenario();
      });
    });

    container.querySelectorAll("[data-clear-q]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const qi = Number(btn.dataset.clearQ);
        if (state.answers[sc.id]) delete state.answers[sc.id][qi];
        if (state.revealed[sc.id]) delete state.revealed[sc.id][qi];
        saveState();
        renderSidebar();
        renderScenario();
      });
    });

    container.querySelectorAll("[data-bm]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = `${sc.id}:${btn.dataset.bm}`;
        if (state.bookmarks[key]) delete state.bookmarks[key];
        else state.bookmarks[key] = true;
        saveState();
        renderSidebar();
        renderScenario();
      });
    });

    container.querySelectorAll("[data-flag]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = `${sc.id}:${btn.dataset.flag}`;
        if (state.flags[key]) delete state.flags[key];
        else state.flags[key] = true;
        saveState();
        renderScenario();
      });
    });
  }

  function resetCurrentScenario() {
    if (!currentScenarioId) return;
    delete state.answers[currentScenarioId];
    delete state.revealed[currentScenarioId];
    delete state.examSubmitted[currentScenarioId];
    state.timers[currentScenarioId] = 0;
    const sc = scenarioById.get(currentScenarioId);
    if (sc) {
      sc.questions.forEach((_, idx) => delete state.flags[`${currentScenarioId}:${idx}`]);
    }
    currentQIdx = 0;
    saveState();
    $("#timer-display").textContent = "00:00";
    startTimer();
    renderSidebar();
    renderScenario();
    showToast("Scenario progress reset");
  }

  // View Router
  function showView(view) {
    currentView = view;
    if (view !== "scenario") stopTimer();
    $$(".view").forEach((v) => v.classList.remove("active"));
    if (view === "dashboard") {
      $("#view-dashboard").classList.add("active");
      renderDashboard();
    } else if (view === "bookmarks" || view === "incorrect") {
      $("#view-drill").classList.add("active");
      renderDrill(view);
    } else if (view === "scenario") {
      $("#view-scenario").classList.add("active");
      renderScenario();
    }
    renderSidebar();
  }

  // Pane resizer
  function initResizer() {
    const resizer = $("#pane-resizer");
    const leftPane = $("#pane-scenario");
    const split = $("#split-pane");
    let dragging = false;

    resizer.addEventListener("mousedown", (e) => {
      dragging = true;
      document.body.style.cursor = "col-resize";
      e.preventDefault();
    });
    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      const rect = split.getBoundingClientRect();
      const pct = Math.min(72, Math.max(25, ((e.clientX - rect.left) / rect.width) * 100));
      prefs.leftWidthPct = pct;
      leftPane.style.width = `${pct}%`;
    });
    window.addEventListener("mouseup", () => {
      if (dragging) {
        dragging = false;
        document.body.style.cursor = "";
        savePrefs();
      }
    });
  }

  // Bind global events
  function bindEvents() {
    $("#btn-sidebar-toggle").addEventListener("click", () => $("#sidebar").classList.toggle("collapsed"));
    $("#btn-home").addEventListener("click", () => {
      selectedChapter = "all";
      showView("dashboard");
    });

    $$(".nav-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (btn.dataset.view === "dashboard") selectedChapter = "all";
        showView(btn.dataset.view);
        if (window.innerWidth <= 960) $("#sidebar").classList.add("collapsed");
      });
    });

    $$(".pill").forEach((pill) => {
      pill.addEventListener("click", () => {
        selectedFilter = pill.dataset.filter;
        $$(".pill").forEach((p) => p.classList.toggle("active", p === pill));
        renderDashboard();
      });
    });

    const searchInput = $("#global-search");
    searchInput.addEventListener("input", () => {
      searchQuery = searchInput.value;
      $("#btn-clear-search").classList.toggle("hidden", !searchQuery);
      if (currentView !== "dashboard") showView("dashboard");
      else renderDashboard();
    });
    $("#btn-clear-search").addEventListener("click", () => {
      searchInput.value = "";
      searchQuery = "";
      $("#btn-clear-search").classList.add("hidden");
      renderDashboard();
    });
    $("#btn-reset-filters").addEventListener("click", () => {
      selectedChapter = "all";
      selectedFilter = "all";
      searchQuery = "";
      searchInput.value = "";
      $("#btn-clear-search").classList.add("hidden");
      $$(".pill").forEach((p) => p.classList.toggle("active", p.dataset.filter === "all"));
      renderSidebar();
      renderDashboard();
    });

    $("#btn-continue-last").addEventListener("click", () => {
      if (state.lastScenarioId) openScenario(state.lastScenarioId);
    });
    $("#btn-practice-weak").addEventListener("click", () => showView("incorrect"));

    $("#btn-theme").addEventListener("click", () => {
      prefs.theme = prefs.theme === "dark" ? "light" : "dark";
      savePrefs();
      applyPrefs();
    });
    $("#btn-font-dec").addEventListener("click", () => {
      prefs.proseSize = Math.max(12, prefs.proseSize - 1);
      savePrefs();
      applyPrefs();
    });
    $("#btn-font-inc").addEventListener("click", () => {
      prefs.proseSize = Math.min(22, prefs.proseSize + 1);
      savePrefs();
      applyPrefs();
    });

    $("#btn-scenario-back").addEventListener("click", () => showView("dashboard"));
    $("#btn-drill-back").addEventListener("click", () => showView("dashboard"));

    $$(".mode-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        prefs.mode = btn.dataset.mode;
        savePrefs();
        applyPrefs();
        renderScenario();
      });
    });

    $("#btn-sc-layout").addEventListener("click", () => {
      prefs.allQuestions = !prefs.allQuestions;
      savePrefs();
      applyPrefs();
      renderScenario();
    });

    $("#btn-sc-reset").addEventListener("click", () => {
      if (confirm("Reset your answers and timer for this scenario?")) resetCurrentScenario();
    });

    $("#btn-timer-toggle").addEventListener("click", toggleTimer);
    $("#btn-timer-reset").addEventListener("click", () => {
      if (!currentScenarioId) return;
      state.timers[currentScenarioId] = 0;
      $("#timer-display").textContent = "00:00";
      saveState();
    });

    $("#btn-sc-notes").addEventListener("click", () => {
      $("#sc-notes-drawer").classList.toggle("hidden");
    });
    $("#sc-notes-input").addEventListener("input", (e) => {
      if (!currentScenarioId) return;
      state.notes[currentScenarioId] = e.target.value;
      saveState();
    });

    $("#btn-q-prev").addEventListener("click", () => {
      if (currentQIdx > 0) { currentQIdx--; renderScenario(); }
    });
    $("#btn-q-next").addEventListener("click", () => {
      const sc = scenarioById.get(currentScenarioId);
      if (sc && currentQIdx < sc.questions.length - 1) { currentQIdx++; renderScenario(); }
    });
    $("#btn-exam-submit").addEventListener("click", () => {
      if (!currentScenarioId) return;
      state.examSubmitted[currentScenarioId] = true;
      stopTimer();
      saveState();
      renderScenario();
      showToast("Exam submitted! Explanations revealed.");
    });

    $("#btn-prev-scenario").addEventListener("click", () => {
      const pos = scenarios.findIndex((s) => String(s.id) === currentScenarioId);
      if (pos > 0) openScenario(scenarios[pos - 1].id);
    });
    $("#btn-next-scenario").addEventListener("click", () => {
      const pos = scenarios.findIndex((s) => String(s.id) === currentScenarioId);
      if (pos >= 0 && pos < scenarios.length - 1) openScenario(scenarios[pos + 1].id);
    });

    // Mobile tabs
    $("#split-pane").setAttribute("data-mobile-pane", "scenario");
    $$(".mobile-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        $$(".mobile-tab").forEach((t) => t.classList.toggle("active", t === tab));
        $("#split-pane").setAttribute("data-mobile-pane", tab.dataset.pane);
      });
    });

    // Export / Import / Reset All
    $("#btn-export-progress").addEventListener("click", () => {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `scpm-progress-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
      showToast("Progress exported");
    });
    $("#btn-import-progress").addEventListener("click", () => $("#import-file-input").click());
    $("#import-file-input").addEventListener("change", (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(reader.result);
          state = Object.assign(state, parsed);
          saveState();
          renderSidebar();
          if (currentView === "dashboard") renderDashboard();
          else if (currentView === "scenario") renderScenario();
          else renderDrill(currentView);
          showToast("Progress imported!");
        } catch {
          showToast("Invalid JSON file");
        }
      };
      reader.readAsText(file);
      e.target.value = "";
    });
    $("#btn-reset-all").addEventListener("click", () => {
      if (!confirm("Clear ALL saved progress, bookmarks, notes, and timers?")) return;
      state = { answers: {}, revealed: {}, bookmarks: {}, flags: {}, notes: {}, examSubmitted: {}, timers: {}, lastScenarioId: null };
      saveState();
      showView("dashboard");
      showToast("All progress cleared");
    });

    // Modal
    $("#btn-shortcuts").addEventListener("click", () => $("#modal-shortcuts").classList.remove("hidden"));
    $("#btn-close-shortcuts").addEventListener("click", () => $("#modal-shortcuts").classList.add("hidden"));
    $("#modal-shortcuts").addEventListener("click", (e) => {
      if (e.target === $("#modal-shortcuts")) $("#modal-shortcuts").classList.add("hidden");
    });

    // Keyboard shortcuts
    document.addEventListener("keydown", (e) => {
      const tag = (e.target.tagName || "").toLowerCase();
      if (e.key === "Escape") {
        $("#modal-shortcuts").classList.add("hidden");
        return;
      }
      if (tag === "input" || tag === "textarea") return;
      if (e.key === "/") {
        e.preventDefault();
        $("#global-search").focus();
        return;
      }
      if (e.key === "?") {
        $("#modal-shortcuts").classList.toggle("hidden");
        return;
      }
      if (currentView !== "scenario" || !currentScenarioId) return;
      const sc = scenarioById.get(currentScenarioId);
      if (!sc || sc.questions.length === 0) return;

      const k = e.key.toLowerCase();
      if (k === "arrowleft" && !prefs.allQuestions && currentQIdx > 0) {
        currentQIdx--; renderScenario();
      } else if (k === "arrowright" && !prefs.allQuestions && currentQIdx < sc.questions.length - 1) {
        currentQIdx++; renderScenario();
      } else if (k === "b") {
        const key = `${sc.id}:${currentQIdx}`;
        if (state.bookmarks[key]) delete state.bookmarks[key];
        else state.bookmarks[key] = true;
        saveState(); renderSidebar(); renderScenario();
        showToast(state.bookmarks[key] ? "Bookmarked" : "Bookmark removed");
      } else if (k === "f" && prefs.mode === "exam") {
        const key = `${sc.id}:${currentQIdx}`;
        if (state.flags[key]) delete state.flags[key];
        else state.flags[key] = true;
        saveState(); renderScenario();
      } else if (k === "r" && prefs.mode === "practice") {
        state.revealed[sc.id] = state.revealed[sc.id] || {};
        state.revealed[sc.id][currentQIdx] = true;
        saveState(); renderScenario();
      } else {
        const letterIdx = ["a", "b", "c", "d"].indexOf(k);
        const numIdx = ["1", "2", "3", "4"].indexOf(k);
        const optIdx = letterIdx !== -1 ? letterIdx : numIdx;
        if (optIdx !== -1) {
          const q = sc.questions[currentQIdx];
          if (q && q.options && optIdx < q.options.length && !(prefs.mode === "exam" && state.examSubmitted[sc.id])) {
            state.answers[sc.id] = state.answers[sc.id] || {};
            state.answers[sc.id][currentQIdx] = optIdx;
            if (prefs.mode === "practice") {
              state.revealed[sc.id] = state.revealed[sc.id] || {};
              state.revealed[sc.id][currentQIdx] = true;
            }
            saveState(); renderSidebar(); renderScenario();
          }
        }
      }
    });

    if (window.innerWidth <= 960) $("#sidebar").classList.add("collapsed");
  }

  // Init
  applyPrefs();
  initResizer();
  bindEvents();
  showView("dashboard");
})();
