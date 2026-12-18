(function () {
  "use strict";

  const $ = (selector) => document.querySelector(selector);

  const state = {
    loaded: false,
    overview: null,
    exercises: [],
    settings: null,
    calendar: { month: "", today: "", days: {} },
    calendarMonth: "",
    history: [],
    detail: null,
    customFormOpen: false,
    customFormType: "anaerobic",
    editingExerciseId: null
  };

  const els = {
    remind: $("#fitnessRemind"),
    exerciseCount: $("#fitnessExerciseCount"),
    todayState: $("#fitnessTodayState"),
    todayHint: $("#fitnessTodayHint"),
    today: $("#fitnessToday"),
    regenerate: $("#fitnessRegenerate"),
    custom: $("#fitnessCustom"),
    exercises: $("#fitnessExercises"),
    addExercise: $("#fitnessAddExercise"),
    calendarMonth: $("#fitnessCalendarMonth"),
    calendarGrid: $("#fitnessCalendarGrid"),
    calendarPrev: $("#fitnessCalendarPrev"),
    calendarNext: $("#fitnessCalendarNext"),
    history: $("#fitnessHistory"),
    historySummary: $("#fitnessHistorySummary"),
    settingsForm: $("#fitnessSettingsForm"),
    targetValue: $("#fitnessTargetValue"),
    targetMinus: $("#fitnessTargetMinus"),
    targetPlus: $("#fitnessTargetPlus"),
    remindDays: $("#fitnessRemindDays"),
    exerciseOverlay: $("#fitnessExerciseOverlay"),
    exerciseTitle: $("#fitnessExerciseTitle"),
    exerciseForm: $("#fitnessExerciseForm"),
    exerciseCancel: $("#fitnessExerciseCancel"),
    dayOverlay: $("#fitnessDayOverlay"),
    dayTitle: $("#fitnessDayTitle"),
    dayBody: $("#fitnessDayBody"),
    dayClose: $("#fitnessDayClose"),
    confirmOverlay: $("#fitnessConfirmOverlay"),
    confirmEyebrow: $("#fitnessConfirmEyebrow"),
    confirmTitle: $("#fitnessConfirmTitle"),
    confirmBody: $("#fitnessConfirmBody"),
    confirmCancel: $("#fitnessConfirmCancel"),
    confirmConfirm: $("#fitnessConfirmConfirm"),
    aerobicOverlay: $("#fitnessAerobicOverlay"),
    aerobicTitle: $("#fitnessAerobicTitle"),
    aerobicHint: $("#fitnessAerobicHint"),
    aerobicForm: $("#fitnessAerobicForm"),
    aerobicUncheck: $("#fitnessAerobicUncheck"),
    aerobicCancel: $("#fitnessAerobicCancel"),
    aerobicPace: $("#fitnessAerobicPace"),
    aerobicSpeed: $("#fitnessAerobicSpeed")
  };

  const STATUS_LABELS = { none: "未开始", planned: "已预约", active: "进行中", completed: "已完成" };
  const WEEKDAY_LABELS = ["日", "一", "二", "三", "四", "五", "六"];

  let closeExerciseOverlay = null;
  let closeDayOverlay = null;
  let closeConfirmOverlay = null;
  let closeAerobicOverlay = null;
  let currentAerobic = null;

  function formatMetric(value) {
    const number = Number(value);
    return Number.isFinite(number) ? String(number) : "0";
  }

  function paceParts(durationMin, distanceKm) {
    const duration = Number(durationMin);
    const distance = Number(distanceKm);
    if (!Number.isFinite(duration) || !Number.isFinite(distance) || duration <= 0 || distance <= 0) {
      return null;
    }
    const pace = duration / distance;
    const speed = distance / (duration / 60);
    let minutes = Math.floor(pace);
    let seconds = Math.round((pace - minutes) * 60);
    if (seconds >= 60) {
      minutes += 1;
      seconds = 0;
    }
    return { pace: `${minutes}'${String(seconds).padStart(2, "0")}"`, speed: speed.toFixed(1) };
  }

  function updateAerobicPacePreview() {
    const parts = paceParts(els.aerobicForm.elements.durationMin.value, els.aerobicForm.elements.distanceKm.value);
    els.aerobicPace.textContent = parts ? `${parts.pace} /km` : "—";
    els.aerobicSpeed.textContent = parts ? `${parts.speed} km/h` : "填写时间和距离后自动计算";
  }

  function escapeHtml(text) {
    return String(text ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  }

  async function api(path, options = {}) {
    const response = await fetch(path, {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
      ...options
    });
    const body = response.headers.get("content-type")?.includes("json") ? await response.json() : null;
    if (!response.ok) {
      const error = new Error(body?.error || `请求失败 (${response.status})`);
      error.status = response.status;
      throw error;
    }
    return body;
  }

  function toast(text) {
    const message = $("#message");
    if (!message) return;
    message.textContent = text;
    message.classList.add("show");
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => message.classList.remove("show"), 2500);
  }

  function todayKey() {
    return state.overview?.today?.date || "";
  }

  function dateFromKey(key) {
    const [year, month, day] = String(key || "").split("-").map(Number);
    if (!year || !month || !day) return null;
    return new Date(year, month - 1, day, 12);
  }

  function offsetKey(key, days) {
    const date = dateFromKey(key);
    if (!date) return "";
    date.setDate(date.getDate() + Number(days));
    const pad = (value) => String(value).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  function formatDayTitle(key) {
    const date = dateFromKey(key);
    if (!date) return String(key || "");
    return `${date.getFullYear()} 年 ${date.getMonth() + 1} 月 ${date.getDate()} 日 · ${WEEKDAY_LABELS[date.getDay()]}`;
  }

  function formatTimestamp(value) {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleString("zh-CN", {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false
    });
  }

  function weightText(item) {
    const value = Number(item.weightKg || 0).toFixed(1);
    const mode = item.weightMode === "single" ? "单边" : "全部";
    return `${value} kg(${mode})`;
  }

  function openOverlay(overlay) {
    overlay.classList.remove("hidden");
    overlay.setAttribute("aria-hidden", "false");
  }

  function closeOverlay(overlay) {
    overlay.classList.add("hidden");
    overlay.setAttribute("aria-hidden", "true");
  }

  function confirmAction({ eyebrow = "需要确认", title = "确认操作", body = "", confirmText = "确定", danger = false } = {}) {
    return new Promise((resolve) => {
      closeConfirmOverlay?.(false);
      const previousFocus = document.activeElement;
      const close = (confirmed) => {
        closeOverlay(els.confirmOverlay);
        document.removeEventListener("keydown", handleKeyDown);
        closeConfirmOverlay = null;
        previousFocus?.focus?.({ preventScroll: true });
        resolve(confirmed);
      };
      const handleKeyDown = (event) => {
        if (event.key === "Escape") close(false);
      };
      closeConfirmOverlay = close;
      els.confirmEyebrow.textContent = eyebrow;
      els.confirmTitle.textContent = title;
      els.confirmBody.textContent = body;
      els.confirmConfirm.textContent = confirmText;
      els.confirmConfirm.classList.toggle("danger", danger);
      openOverlay(els.confirmOverlay);
      document.addEventListener("keydown", handleKeyDown);
      els.confirmCancel.focus({ preventScroll: true });
    });
  }

  function renderRemind(overview) {
    if (!overview.shouldRemind) {
      els.remind.classList.add("hidden");
      els.remind.textContent = "";
      return;
    }
    els.remind.innerHTML = `<strong>你已经 ${overview.daysSinceLastCompleted} 天没练了</strong><span>该动一动了，开始今天的训练吧。</span>`;
    els.remind.classList.remove("hidden");
  }

  function renderSetBlocks(exercise, interactive) {
    return exercise.results.map((result) => `
      <button type="button" class="fitness-set${result.completed ? " done" : ""}"
        ${interactive ? "" : " disabled"}
        data-toggle-set="${exercise.exerciseId}"
        data-set-index="${result.setIndex}"
        aria-pressed="${result.completed}"
        aria-label="第 ${result.setIndex + 1} 组${result.completed ? "，已完成" : ""}">
        ${result.completed ? "✓" : result.setIndex + 1}
      </button>
    `).join("");
  }

  function aerobicText(item) {
    const source = item.aerobic ?? item;
    const duration = formatMetric(source.durationMin ?? source.defaultDurationMin);
    const distance = formatMetric(source.distanceKm ?? source.defaultDistanceKm);
    const incline = formatMetric(source.incline ?? source.defaultIncline);
    const parts = item.aerobic?.completed ? paceParts(source.durationMin, source.distanceKm) : null;
    const pace = parts ? ` · 配速 ${parts.pace}/km` : "";
    return `${duration} 分钟 · ${distance} km · 坡度 ${incline}%${pace}`;
  }

  function renderTodayExercise(item, interactive, editingId = interactive ? state.editingExerciseId : null) {
    if (item.type === "aerobic") {
      const done = Boolean(item.aerobic?.completed);
      const state = done ? "✓ 已完成" : "待打卡";
      const rowTools = interactive
        ? `<span class="fitness-today-tools">
            <button type="button" class="quiet fitness-tool" data-fitness-remove="${item.exerciseId}">移除</button>
          </span>`
        : "";
      return `
        <article class="fitness-today-exercise is-aerobic${done ? " done" : ""}">
          <header>
            <strong>${escapeHtml(item.name)}</strong>
            <span class="muted">有氧</span>
            <em class="fitness-set-count">${state}</em>
            ${rowTools}
          </header>
          <div class="fitness-aerobic-row">
            <button type="button" class="fitness-set fitness-aerobic-toggle${done ? " done" : ""}"
              ${interactive ? "" : " disabled"}
              data-aerobic-confirm="${item.exerciseId}"
              aria-pressed="${done}"
              aria-label="${done ? "已完成，点击修改或取消打卡" : "完成后点击打钩"}">
              ${done ? "✓" : "▷"}
            </button>
            <span class="muted fitness-aerobic-text">${aerobicText(item)}</span>
          </div>
        </article>
      `;
    }
    const doneCount = item.results.filter((result) => result.completed).length;
    if (interactive && editingId === item.exerciseId) {
      return `
        <article class="fitness-today-exercise is-editing">
          <form class="fitness-day-edit" data-fitness-edit-form="${item.exerciseId}">
            <strong>${escapeHtml(item.name)}</strong>
            <div class="fitness-day-edit-fields">
              <label>重量 kg<input name="weightKg" type="number" step="0.5" min="0" value="${formatMetric(item.weightKg)}"></label>
              <label>次数<input name="reps" type="number" min="1" value="${formatMetric(item.reps)}"></label>
              <label>组数<input name="sets" type="number" min="1" max="20" value="${formatMetric(item.sets)}"></label>
            </div>
            <div class="fitness-day-edit-actions">
              <button type="submit" class="primary">保存</button>
              <button type="button" class="quiet" data-fitness-edit-cancel>取消</button>
            </div>
            <p class="muted">改组数会保留已完成的打卡（多退少补）。</p>
          </form>
        </article>
      `;
    }
    const rowTools = interactive
      ? `<span class="fitness-today-tools">
          <button type="button" class="quiet fitness-tool" data-fitness-edit="${item.exerciseId}">编辑</button>
          <button type="button" class="quiet fitness-tool" data-fitness-remove="${item.exerciseId}">移除</button>
        </span>`
      : "";
    return `
      <article class="fitness-today-exercise">
        <header>
          <strong>${escapeHtml(item.name)}</strong>
          <span class="muted">${weightText(item)} × ${item.reps} 次 × ${item.sets} 组</span>
          <em class="fitness-set-count">${doneCount}/${item.sets}</em>
          ${rowTools}
        </header>
        <div class="fitness-sets">${renderSetBlocks(item, interactive)}</div>
      </article>
    `;
  }

  function syncTodayTools(day) {
    const active = day.status === "active";
    els.regenerate.classList.toggle("hidden", !active);
    els.custom.classList.toggle("hidden", !active);
    if (!active) {
      state.customFormOpen = false;
      state.editingExerciseId = null;
    }
  }

  function renderCustomForm({ open = false, type = "anaerobic", submitLabel = "添加到今天" } = {}) {
    if (!open) return "";
    const isAerobic = type === "aerobic";
    const fields = isAerobic
      ? `
        <div class="fitness-day-edit-fields">
          <label>时长 分钟<input name="defaultDurationMin" type="number" min="0" placeholder="30"></label>
          <label>距离 km<input name="defaultDistanceKm" type="number" step="0.1" min="0" placeholder="5"></label>
          <label>坡度 %<input name="defaultIncline" type="number" step="0.5" min="0" placeholder="0"></label>
        </div>`
      : `
        <div class="fitness-day-edit-fields">
          <label>重量 kg<input name="weightKg" type="number" step="0.5" min="0" placeholder="0"></label>
          <label>次数<input name="reps" type="number" min="1" placeholder="12"></label>
          <label>组数<input name="sets" type="number" min="1" max="20" placeholder="3"></label>
        </div>`;
    return `
      <form class="fitness-day-custom" data-fitness-custom-form>
        <div class="fitness-day-type">
          <button type="button" class="quiet fitness-tool${isAerobic ? "" : " is-active"}" data-fitness-custom-type="anaerobic">力量</button>
          <button type="button" class="quiet fitness-tool${isAerobic ? " is-active" : ""}" data-fitness-custom-type="aerobic">有氧</button>
        </div>
        <input name="name" maxlength="40" placeholder="项目名称，随意写（如：农夫行走 20 kg）" required>
        ${fields}
        <div class="fitness-day-edit-actions">
          <button type="submit" class="primary">${escapeHtml(submitLabel)}</button>
          <button type="button" class="quiet" data-fitness-custom-cancel>取消</button>
        </div>
        <p class="muted">会同时保存到「训练项目」库，不想再练可以在那里归档。</p>
      </form>
    `;
  }

  function renderToday(day) {
    syncTodayTools(day);
    const label = STATUS_LABELS[day.status] || "";
    els.todayState.textContent = label;
    els.todayState.className = `pill fitness-status-${day.status}`;
    if (day.status === "none" || day.status === "planned") {
      els.todayHint.textContent = day.status === "planned"
        ? "今天是预约训练日，准备好就开始吧。"
        : "点击开始训练，按你的权重目标随机抽取今天的项目。";
      els.today.innerHTML = `
        <button type="button" class="primary fitness-start" data-fitness-action="start">开始训练</button>
      `;
      return;
    }
    const percent = day.totalSets ? Math.round((day.completedSets / day.totalSets) * 100) : 0;
    const progress = `
      <div class="fitness-progress">
        <div class="fitness-progress-track" aria-hidden="true"><span style="width:${percent}%"></span></div>
        <span class="fitness-progress-label">已完成 ${day.completedSets} / ${day.totalSets} 组</span>
      </div>
    `;
    if (day.status === "active") {
      els.todayHint.textContent = "完成一组点一下打卡；「编辑」改重量/次数/组数，「移除」从今天去掉。";
      els.today.innerHTML = `
        ${progress}
        <div class="fitness-today-list">${day.exercises.map((item) => renderTodayExercise(item, true, state.editingExerciseId)).join("")}</div>
        ${renderCustomForm({ open: state.customFormOpen, type: state.customFormType, submitLabel: "添加到今天" })}
        <div class="fitness-today-actions">
          <button type="button" class="primary" data-fitness-action="finish">结束训练</button>
        </div>
      `;
      return;
    }
    els.todayHint.textContent = day.completedAt ? `训练结束于 ${formatTimestamp(day.completedAt)}` : "今天训练已结束。";
    els.today.innerHTML = `
      ${progress}
      <div class="fitness-today-list">${day.exercises.map((item) => renderTodayExercise(item, false)).join("")}</div>
      <div class="fitness-today-actions">
        <button type="button" class="quiet" data-fitness-action="reopen">撤回结束</button>
      </div>
    `;
  }

  function renderExercises(exercises) {
    els.exerciseCount.textContent = `${exercises.length} 个项目`;
    els.exerciseCount.classList.remove("hidden");
    if (!exercises.length) {
      els.exercises.innerHTML = `<p class="muted fitness-empty">还没有训练项目，点击「新增项目」创建第一个。</p>`;
      return;
    }
    els.exercises.innerHTML = exercises.map((item) => {
      const summary = item.type === "aerobic"
        ? `有氧 · 默认 ${formatMetric(item.defaultDurationMin)} 分钟 · ${formatMetric(item.defaultDistanceKm)} km · 坡度 ${formatMetric(item.defaultIncline)}%　权重 ${Number(item.priorityWeight).toFixed(1)}`
        : `${weightText(item)} × ${item.reps} 次 × ${item.sets} 组　权重 ${Number(item.priorityWeight).toFixed(1)}`;
      return `
      <article class="fitness-exercise-row">
        <div class="fitness-exercise-main">
          <strong>${escapeHtml(item.name)}</strong>
          <span class="muted">${summary}</span>
        </div>
        <div class="fitness-exercise-actions">
          <button type="button" class="link" data-edit-exercise="${item.id}">编辑</button>
          <button type="button" class="link fitness-danger-link" data-delete-exercise="${item.id}">删除</button>
        </div>
      </article>
    `; }).join("");
  }

  function renderCalendar() {
    const [year, month] = state.calendarMonth.split("-").map(Number);
    els.calendarMonth.textContent = `${year} 年 ${month} 月`;
    const firstDate = new Date(year, month - 1, 1);
    const daysInMonth = new Date(year, month, 0).getDate();
    const today = todayKey();
    const cells = [];
    for (let index = 0; index < firstDate.getDay(); index += 1) {
      cells.push(`<span class="fitness-calendar-cell empty" aria-hidden="true"></span>`);
    }
    for (let day = 1; day <= daysInMonth; day += 1) {
      const key = `${state.calendarMonth}-${String(day).padStart(2, "0")}`;
      const status = state.calendar.days[key];
      const classes = ["fitness-calendar-cell"];
      if (status) classes.push(`is-${status}`);
      if (key === today) classes.push("is-today");
      if (key > today) classes.push("is-future");
      else if (key < today && !status) classes.push("is-muted");
      const label = [`${month} 月 ${day} 日`, status ? STATUS_LABELS[status] : "", key === today ? "今天" : ""].filter(Boolean).join("，");
      cells.push(`
        <button type="button" class="${classes.join(" ")}" data-calendar-date="${key}" aria-label="${label}">
          <span>${day}</span>
        </button>
      `);
    }
    els.calendarGrid.innerHTML = cells.join("");
  }

  function renderHistory() {
    const completed = state.history.filter((item) => item.status === "completed").length;
    els.historySummary.textContent = `最近 30 天完成 ${completed} 次`;
    if (!state.history.length) {
      els.history.innerHTML = `<p class="muted fitness-empty">最近 30 天还没有训练记录。</p>`;
      return;
    }
    els.history.innerHTML = state.history.map((item) => `
      <button type="button" class="fitness-history-item is-${item.status}" data-history-date="${item.date}">
        <span class="fitness-history-date">${escapeHtml(formatDayTitle(item.date))}</span>
        <span class="fitness-history-status">${STATUS_LABELS[item.status] || item.status}</span>
        <span class="fitness-history-sets">${item.completedSets}/${item.totalSets} 组</span>
      </button>
    `).join("");
  }

  function renderSettings(settings) {
    els.targetValue.textContent = Number(settings.dailyWeightTarget).toFixed(1);
    els.remindDays.value = settings.remindAfterDays;
  }

  function renderAll() {
    if (!state.overview) return;
    renderRemind(state.overview);
    renderToday(state.overview.today);
    renderExercises(state.exercises);
    renderCalendar();
    renderHistory();
    renderSettings(state.settings);
  }

  function shiftTarget(delta) {
    const current = Number(els.targetValue.textContent) || 5;
    const next = Math.min(50, Math.max(0.5, Math.round((current + delta) * 2) / 2));
    els.targetValue.textContent = next.toFixed(1);
  }

  function setExerciseType(type) {
    const value = type === "aerobic" ? "aerobic" : "anaerobic";
    els.exerciseForm.elements.type.value = value;
    els.exerciseForm.querySelectorAll("[data-exercise-type]").forEach((button) => {
      button.classList.toggle("selected", button.dataset.exerciseType === value);
    });
    els.exerciseForm.querySelector(".fitness-anaerobic-fields").classList.toggle("hidden", value === "aerobic");
    els.exerciseForm.querySelector(".fitness-aerobic-fields").classList.toggle("hidden", value !== "aerobic");
  }

  function openExerciseEditor(exercise) {
    els.exerciseForm.elements.id.value = exercise?.id || "";
    els.exerciseForm.elements.name.value = exercise?.name || "";
    setExerciseType(exercise?.type || "anaerobic");
    els.exerciseForm.elements.sets.value = exercise?.sets ?? 3;
    els.exerciseForm.elements.reps.value = exercise?.reps ?? 12;
    els.exerciseForm.elements.weightKg.value = exercise?.weightKg ?? 0;
    els.exerciseForm.elements.weightMode.value = exercise?.weightMode || "total";
    els.exerciseForm.elements.defaultDurationMin.value = exercise?.defaultDurationMin ?? 30;
    els.exerciseForm.elements.defaultDistanceKm.value = exercise?.defaultDistanceKm ?? 5;
    els.exerciseForm.elements.defaultIncline.value = exercise?.defaultIncline ?? 0;
    setPriorityWeight(exercise?.priorityWeight ?? 1);
    els.exerciseTitle.textContent = exercise ? "编辑项目" : "新增项目";
    closeExerciseOverlay = (saved) => {
      closeExerciseOverlay = null;
      closeOverlay(els.exerciseOverlay);
      document.removeEventListener("keydown", handleKeyDown);
      if (saved) return;
      els.addExercise.focus({ preventScroll: true });
    };
    function handleKeyDown(event) {
      if (event.key === "Escape") closeExerciseOverlay?.(false);
    }
    document.addEventListener("keydown", handleKeyDown);
    openOverlay(els.exerciseOverlay);
    els.exerciseForm.elements.name.focus({ preventScroll: true });
  }

  function setPriorityWeight(value) {
    els.exerciseForm.elements.priorityWeight.value = String(value);
    els.exerciseForm.querySelectorAll("[data-priority-weight]").forEach((button) => {
      button.classList.toggle("selected", Number(button.dataset.priorityWeight) === Number(value));
    });
  }

  async function saveExercise(event) {
    event.preventDefault();
    const form = els.exerciseForm;
    const id = form.elements.id.value;
    const payload = {
      name: form.elements.name.value,
      type: form.elements.type.value,
      sets: Number(form.elements.sets.value),
      reps: Number(form.elements.reps.value),
      weightKg: form.elements.weightKg.value === "" ? 0 : Number(form.elements.weightKg.value),
      weightMode: form.elements.weightMode.value,
      defaultDurationMin: form.elements.defaultDurationMin.value === "" ? 0 : Number(form.elements.defaultDurationMin.value),
      defaultDistanceKm: form.elements.defaultDistanceKm.value === "" ? 0 : Number(form.elements.defaultDistanceKm.value),
      defaultIncline: form.elements.defaultIncline.value === "" ? 0 : Number(form.elements.defaultIncline.value),
      priorityWeight: Number(form.elements.priorityWeight.value)
    };
    try {
      if (id) await api(`/api/fitness/exercises/${id}`, { method: "PUT", body: JSON.stringify(payload) });
      else await api("/api/fitness/exercises", { method: "POST", body: JSON.stringify(payload) });
      closeExerciseOverlay?.(true);
      toast(id ? "项目已更新" : "项目已添加");
      await refresh();
    } catch (error) {
      toast(error.message);
    }
  }

  async function loadCalendar(month) {
    state.calendar = await api(`/api/fitness/calendar?month=${encodeURIComponent(month)}`);
    state.calendarMonth = state.calendar.month;
  }

  async function loadHistory() {
    const today = todayKey();
    if (!today) return;
    const from = offsetKey(today, -29);
    const result = await api(`/api/fitness/history?from=${from}&to=${today}`);
    state.history = result.items;
  }

  async function refresh() {
    const [overview, exercisesResult, settings] = await Promise.all([
      api("/api/fitness/overview"),
      api("/api/fitness/exercises"),
      api("/api/fitness/settings")
    ]);
    state.overview = overview;
    state.exercises = exercisesResult.exercises;
    state.settings = settings;
    state.loaded = true;
    if (!state.calendarMonth) state.calendarMonth = todayKey().slice(0, 7);
    await Promise.all([loadCalendar(state.calendarMonth), loadHistory()]);
    renderAll();
  }

  async function refreshTodayPart() {
    const [overview, exercisesResult] = await Promise.all([
      api("/api/fitness/overview"),
      api("/api/fitness/exercises")
    ]);
    state.overview = overview;
    state.exercises = exercisesResult.exercises;
    renderRemind(overview);
    renderToday(overview.today);
    renderExercises(state.exercises);
    await Promise.all([loadCalendar(state.calendarMonth), loadHistory()]);
    renderCalendar();
    renderHistory();
  }

  async function refreshAfterDayChange(date) {
    if (date === todayKey()) {
      await refreshTodayPart();
    } else {
      const exercisesResult = await api("/api/fitness/exercises");
      state.exercises = exercisesResult.exercises;
      renderExercises(state.exercises);
      await Promise.all([loadCalendar(state.calendarMonth), loadHistory()]);
      renderCalendar();
      renderHistory();
    }
    if (state.detail?.date === date) await reloadDetail();
  }

  async function handleTodayAction(action) {
    const date = todayKey();
    try {
      if (action === "start") {
        const day = await api(`/api/fitness/days/${date}/start`, { method: "POST" });
        if (day.targetShort) toast("当前目标权重小于最小项目权重，先安排最小的练起来");
        else toast("已生成今天的训练，加油！");
      } else if (action === "regenerate") {
        const confirmed = await confirmAction({
          eyebrow: "重新生成",
          title: "重新抽取今天的项目？",
          body: "当天的打卡结果会被清空，并按权重目标重新抽取项目。",
          confirmText: "重新生成"
        });
        if (!confirmed) return;
        const day = await api(`/api/fitness/days/${date}/regenerate`, { method: "POST" });
        if (day.targetShort) toast("当前目标权重小于最小项目权重");
        else toast("已重新生成今天的项目");
      } else if (action === "finish") {
        await api(`/api/fitness/days/${date}/finish`, { method: "POST" });
        toast("训练已结束，做得好！");
      } else if (action === "reopen") {
        await api(`/api/fitness/days/${date}/reopen`, { method: "POST" });
        toast("已撤回结束，继续训练");
      }
      await refreshTodayPart();
    } catch (error) {
      toast(error.message);
    }
  }

  async function handleToggleSet(exerciseId, setIndex, date = todayKey()) {
    try {
      await api(`/api/fitness/days/${date}/sets/${exerciseId}/${setIndex}/toggle`, { method: "POST" });
      await refreshAfterDayChange(date);
    } catch (error) {
      toast(error.message);
    }
  }

  async function handleAddCustomDayExercise(input, date = todayKey()) {
    try {
      await api(`/api/fitness/days/${date}/custom`, { method: "POST", body: JSON.stringify(input) });
      state.customFormOpen = false;
      if (state.detail) state.detail.customFormOpen = false;
      toast(date === todayKey() ? "已添加到今天的训练" : "已添加到当天训练");
      await refreshAfterDayChange(date);
    } catch (error) {
      toast(error.message);
    }
  }

  async function handleUpdateDayExercise(exerciseId, patch, date = todayKey()) {
    try {
      await api(`/api/fitness/days/${date}/exercises/${exerciseId}`, {
        method: "PATCH",
        body: JSON.stringify(patch)
      });
      state.editingExerciseId = null;
      if (state.detail) state.detail.editingExerciseId = null;
      toast("已更新");
      await refreshAfterDayChange(date);
    } catch (error) {
      toast(error.message);
    }
  }

  async function handleRemoveDayExercise(exerciseId, date = todayKey()) {
    const exercises = date === todayKey()
      ? state.overview?.today?.exercises || []
      : state.detail?.day?.exercises || [];
    const item = exercises.find((entry) => Number(entry.exerciseId) === Number(exerciseId));
    const dayWord = date === todayKey() ? "今天" : formatDayTitle(date);
    const confirmed = await confirmAction({
      eyebrow: "移除项目",
      title: `从${dayWord}移除「${item?.name || "该项目"}」？`,
      body: "只影响这一天；训练项目库里的条目保留，它当天的打卡记录会被清掉。",
      confirmText: "移除",
      danger: true
    });
    if (!confirmed) return;
    try {
      await api(`/api/fitness/days/${date}/exercises/${exerciseId}`, { method: "DELETE" });
      toast(`已从${dayWord}移除`);
      await refreshAfterDayChange(date);
    } catch (error) {
      toast(error.message);
    }
  }

  async function handleAddDayExercise(date, exerciseId) {
    try {
      await api(`/api/fitness/days/${date}/exercises`, {
        method: "POST",
        body: JSON.stringify({ exerciseId: Number(exerciseId) })
      });
      toast("已从项目库添加到当天训练");
      await refreshAfterDayChange(date);
    } catch (error) {
      toast(error.message);
    }
  }

  async function handleDetailAction(action) {
    const detail = state.detail;
    if (!detail) return;
    const date = detail.date;
    try {
      if (action === "finish") {
        await api(`/api/fitness/days/${date}/finish`, { method: "POST" });
        toast("训练已结束，做得好！");
      } else if (action === "reopen") {
        await api(`/api/fitness/days/${date}/reopen`, { method: "POST" });
        toast("已撤回结束，现在可以修改当天记录了");
      } else if (action === "backfill") {
        await api(`/api/fitness/days/${date}/backfill`, { method: "POST" });
        toast("已创建空白训练记录，添加项目开始补记");
      } else if (action === "start-today") {
        const day = await api(`/api/fitness/days/${date}/start`, { method: "POST" });
        if (day.targetShort) toast("当前目标权重小于最小项目权重，先安排最小的练起来");
        else toast("已生成今天的训练，加油！");
      } else if (action === "delete") {
        const confirmed = await confirmAction({
          eyebrow: "删除记录",
          title: `删除 ${formatDayTitle(date)} 的训练记录？`,
          body: "当天所有项目快照、打卡结果和有氧数据都会删除；训练项目库不受影响。",
          confirmText: "删除",
          danger: true
        });
        if (!confirmed) return;
        await api(`/api/fitness/days/${date}`, { method: "DELETE" });
        toast("当天训练记录已删除");
        closeDayOverlay?.();
        await refreshAfterDayChange(date);
        return;
      }
      await refreshAfterDayChange(date);
    } catch (error) {
      toast(error.message);
    }
  }

  async function handleDeleteExercise(id) {
    const exercise = state.exercises.find((item) => String(item.id) === String(id));
    const confirmed = await confirmAction({
      eyebrow: "删除项目",
      title: `删除「${exercise?.name || "训练项目"}」？`,
      body: "项目会被直接删除；已完成的训练历史保存的是当时的数据快照，不受影响。",
      confirmText: "删除",
      danger: true
    });
    if (!confirmed) return;
    try {
      await api(`/api/fitness/exercises/${id}`, { method: "DELETE" });
      toast("项目已删除");
      await refresh();
    } catch (error) {
      toast(error.message);
    }
  }

  async function handleCalendarClick(date) {
    const today = todayKey();
    try {
      if (date > today) {
        const status = state.calendar.days[date];
        if (status === "planned") {
          await api(`/api/fitness/days/${date}/plan`, { method: "DELETE" });
          toast("已取消预约");
        } else {
          await api(`/api/fitness/days/${date}/plan`, { method: "POST" });
          toast("已预约，当天点击「开始训练」即可");
        }
      } else {
        await showDayDetail(date);
        return;
      }
      await Promise.all([loadCalendar(state.calendarMonth), loadHistory()]);
      renderCalendar();
      renderHistory();
    } catch (error) {
      toast(error.message);
    }
  }

  function renderDetailBody() {
    const detail = state.detail;
    if (!detail) return;
    const day = detail.day;
    const date = detail.date;
    const today = todayKey();
    const statusLabel = STATUS_LABELS[day.status] || day.status;

    if (day.status === "none") {
      if (date < today) {
        els.dayBody.innerHTML = `
          <p class="fitness-detail-status">这一天没有训练记录。</p>
          <p class="muted">如果这天练了但忘记记录，可以补记后手动添加项目。</p>
          <div class="fitness-detail-actions">
            <button type="button" class="primary" data-detail-backfill>补记训练</button>
          </div>`;
      } else {
        els.dayBody.innerHTML = `
          <p class="fitness-detail-status">今天还没有训练记录。</p>
          <div class="fitness-detail-actions">
            <button type="button" class="primary" data-detail-start-today>开始训练</button>
          </div>`;
      }
      return;
    }

    if (day.status === "planned") {
      els.dayBody.innerHTML = `
        <p class="fitness-detail-status">${escapeHtml(statusLabel)}</p>
        <p class="muted">${date === today ? "请在「今日训练」卡片点击「开始训练」。" : "这天预约过但没有开始训练。"}</p>
        ${date < today ? `<div class="fitness-detail-actions"><button type="button" class="primary" data-detail-backfill>补记训练</button></div>` : ""}`;
      return;
    }

    const editable = day.status === "active";
    const percent = day.totalSets ? Math.round((day.completedSets / day.totalSets) * 100) : 0;
    const progress = `
      <div class="fitness-progress">
        <div class="fitness-progress-track" aria-hidden="true"><span style="width:${percent}%"></span></div>
        <span class="fitness-progress-label">已完成 ${day.completedSets} / ${day.totalSets} 组</span>
      </div>
    `;
    const exercisesHtml = day.exercises.length
      ? day.exercises.map((item) => renderTodayExercise(item, editable, detail.editingExerciseId)).join("")
      : `<p class="muted fitness-empty">还没有项目，从项目库或自定义添加吧。</p>`;

    if (!editable) {
      els.dayBody.innerHTML = `
        <p class="fitness-detail-status">${escapeHtml(statusLabel)} · 完成 ${day.completedSets}/${day.totalSets} 组${day.completedAt ? ` · 结束于 ${formatTimestamp(day.completedAt)}` : ""}</p>
        <div class="fitness-today-list">${exercisesHtml}</div>
        <p class="muted">需要修改记录时先点「撤回结束」，改完再重新结束。</p>
        <div class="fitness-detail-actions">
          <button type="button" class="quiet danger-button" data-detail-delete>删除当天记录</button>
          <button type="button" class="quiet" data-detail-reopen>撤回结束</button>
        </div>`;
      return;
    }

    const inDay = new Set(day.exercises.map((item) => Number(item.exerciseId)));
    const available = state.exercises.filter((item) => !inDay.has(Number(item.id)));
    const libraryAdd = available.length
      ? `<form class="fitness-day-library-add" data-fitness-library-add-form>
          <label>从项目库添加
            <select name="exerciseId">
              ${available.map((item) => `<option value="${item.id}">${escapeHtml(item.name)}（${item.type === "aerobic" ? "有氧" : `${escapeHtml(weightText(item))} × ${item.reps} × ${item.sets}组`}）</option>`).join("")}
            </select>
          </label>
          <button type="submit" class="quiet">添加</button>
        </form>`
      : `<p class="muted">项目库里的项目都已加入；需要新项目请用「新建自定义项目」。</p>`;

    els.dayBody.innerHTML = `
      <p class="fitness-detail-status">${escapeHtml(statusLabel)} · 完成 ${day.completedSets}/${day.totalSets} 组</p>
      ${progress}
      <div class="fitness-today-list">${exercisesHtml}</div>
      ${libraryAdd}
      <div class="fitness-detail-custom-toggle">
        <button type="button" class="quiet fitness-tool" data-fitness-detail-custom-toggle>新建自定义项目</button>
      </div>
      ${renderCustomForm({ open: detail.customFormOpen, type: detail.customFormType, submitLabel: "添加到当天" })}
      <div class="fitness-detail-actions">
        <button type="button" class="quiet danger-button" data-detail-delete>删除当天记录</button>
        <button type="button" class="primary" data-detail-finish>结束训练</button>
      </div>`;
  }

  async function reloadDetail() {
    if (!state.detail) return;
    const date = state.detail.date;
    const day = await api(`/api/fitness/days/${date}`);
    if (!state.detail || state.detail.date !== date) return;
    state.detail.day = day;
    renderDetailBody();
  }

  async function showDayDetail(date) {
    try {
      if (state.detail) closeDayOverlay?.();
      const day = await api(`/api/fitness/days/${date}`);
      state.detail = {
        date,
        day,
        editingExerciseId: null,
        customFormOpen: false,
        customFormType: "anaerobic"
      };
      els.dayTitle.textContent = formatDayTitle(date);
      renderDetailBody();
      closeDayOverlay = () => {
        closeDayOverlay = null;
        state.detail = null;
        closeOverlay(els.dayOverlay);
        document.removeEventListener("keydown", handleKeyDown);
      };
      function handleKeyDown(event) {
        if (event.key === "Escape") closeDayOverlay?.();
      }
      document.addEventListener("keydown", handleKeyDown);
      openOverlay(els.dayOverlay);
    } catch (error) {
      toast(error.message);
    }
  }

  function monthCursorShift(delta) {
    const [year, month] = state.calendarMonth.split("-").map(Number);
    const date = new Date(year, month - 1 + delta, 1);
    const pad = (value) => String(value).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}`;
  }

  function openAerobicConfirm(day, exerciseId) {
    const item = day.exercises.find((entry) => String(entry.exerciseId) === String(exerciseId));
    if (!item || item.type !== "aerobic") return;
    currentAerobic = { date: day.date, item };
    els.aerobicTitle.textContent = item.name;
    els.aerobicHint.textContent = item.aerobic?.completed
      ? "已打卡，下面是存入历史的实际数据，可以直接修改后重新保存。"
      : "确认本次有氧的实际数据，保存后会打钩并作为最终历史记录。";
    els.aerobicForm.elements.durationMin.value = formatMetric(item.aerobic?.durationMin ?? item.defaultDurationMin);
    els.aerobicForm.elements.distanceKm.value = formatMetric(item.aerobic?.distanceKm ?? item.defaultDistanceKm);
    els.aerobicForm.elements.incline.value = formatMetric(item.aerobic?.incline ?? item.defaultIncline);
    els.aerobicForm.elements.avgHeartRate.value = item.aerobic?.avgHeartRate ? String(item.aerobic.avgHeartRate) : "";
    els.aerobicForm.elements.note.value = item.aerobic?.note || "";
    els.aerobicUncheck.classList.toggle("hidden", !item.aerobic?.completed);
    updateAerobicPacePreview();
    closeAerobicOverlay = () => {
      closeAerobicOverlay = null;
      currentAerobic = null;
      closeOverlay(els.aerobicOverlay);
      document.removeEventListener("keydown", handleKeyDown);
    };
    function handleKeyDown(event) {
      if (event.key === "Escape") closeAerobicOverlay?.();
    }
    document.addEventListener("keydown", handleKeyDown);
    openOverlay(els.aerobicOverlay);
    els.aerobicForm.elements.durationMin.focus({ preventScroll: true });
  }

  async function saveAerobicResult({ completed }) {
    if (!currentAerobic) return;
    const date = currentAerobic.date;
    const exerciseId = currentAerobic.item.exerciseId;
    const form = els.aerobicForm;
    const payload = {
      completed,
      durationMin: form.elements.durationMin.value === "" ? 0 : Number(form.elements.durationMin.value),
      distanceKm: form.elements.distanceKm.value === "" ? 0 : Number(form.elements.distanceKm.value),
      incline: form.elements.incline.value === "" ? 0 : Number(form.elements.incline.value),
      avgHeartRate: form.elements.avgHeartRate.value === "" ? 0 : Number(form.elements.avgHeartRate.value),
      note: form.elements.note.value
    };
    try {
      await api(`/api/fitness/days/${date}/aerobic/${exerciseId}`, {
        method: "POST",
        body: JSON.stringify(payload)
      });
      closeAerobicOverlay?.();
      toast(completed ? "有氧打卡完成" : "已取消打卡");
      await refreshAfterDayChange(date);
    } catch (error) {
      toast(error.message);
    }
  }

  els.today.addEventListener("click", (event) => {
    const setButton = event.target.closest("[data-toggle-set]");
    if (setButton && !setButton.disabled) {
      handleToggleSet(setButton.dataset.toggleSet, Number(setButton.dataset.setIndex));
      return;
    }
    const aerobicButton = event.target.closest("[data-aerobic-confirm]");
    if (aerobicButton && !aerobicButton.disabled) {
      openAerobicConfirm(state.overview.today, aerobicButton.dataset.aerobicConfirm);
      return;
    }
    const action = event.target.closest("[data-fitness-action]");
    if (action) {
      handleTodayAction(action.dataset.fitnessAction);
      return;
    }
    const typeButton = event.target.closest("[data-fitness-custom-type]");
    if (typeButton) {
      state.customFormType = typeButton.dataset.fitnessCustomType;
      renderToday(state.overview.today);
      return;
    }
    const editButton = event.target.closest("[data-fitness-edit]");
    if (editButton) {
      state.editingExerciseId = Number(editButton.dataset.fitnessEdit);
      state.customFormOpen = false;
      renderToday(state.overview.today);
      return;
    }
    if (event.target.closest("[data-fitness-edit-cancel]")) {
      state.editingExerciseId = null;
      renderToday(state.overview.today);
      return;
    }
    if (event.target.closest("[data-fitness-custom-cancel]")) {
      state.customFormOpen = false;
      renderToday(state.overview.today);
      return;
    }
    const removeButton = event.target.closest("[data-fitness-remove]");
    if (removeButton) handleRemoveDayExercise(removeButton.dataset.fitnessRemove);
  });

  els.today.addEventListener("submit", (event) => {
    const editForm = event.target.closest("[data-fitness-edit-form]");
    if (editForm) {
      event.preventDefault();
      handleUpdateDayExercise(editForm.dataset.fitnessEditForm, {
        weightKg: editForm.elements.weightKg.value,
        reps: editForm.elements.reps.value,
        sets: editForm.elements.sets.value
      });
      return;
    }
    const customForm = event.target.closest("[data-fitness-custom-form]");
    if (customForm) {
      event.preventDefault();
      const form = customForm.elements;
      const payload = state.customFormType === "aerobic"
        ? {
            type: "aerobic",
            name: form.name.value,
            defaultDurationMin: form.defaultDurationMin.value,
            defaultDistanceKm: form.defaultDistanceKm.value,
            defaultIncline: form.defaultIncline.value
          }
        : {
            name: form.name.value,
            weightKg: form.weightKg.value,
            reps: form.reps.value,
            sets: form.sets.value
          };
      handleAddCustomDayExercise(payload);
    }
  });

  els.regenerate.addEventListener("click", () => handleTodayAction("regenerate"));
  els.custom.addEventListener("click", () => {
    state.customFormOpen = !state.customFormOpen;
    state.editingExerciseId = null;
    if (state.overview?.today) renderToday(state.overview.today);
  });

  els.exercises.addEventListener("click", (event) => {
    const editButton = event.target.closest("[data-edit-exercise]");
    if (editButton) {
      const exercise = state.exercises.find((item) => String(item.id) === editButton.dataset.editExercise);
      openExerciseEditor(exercise);
      return;
    }
    const deleteButton = event.target.closest("[data-delete-exercise]");
    if (deleteButton) handleDeleteExercise(deleteButton.dataset.deleteExercise);
  });

  els.addExercise.addEventListener("click", () => openExerciseEditor(null));
  els.exerciseForm.addEventListener("submit", saveExercise);
  els.exerciseCancel.addEventListener("click", () => closeExerciseOverlay?.(false));
  els.exerciseOverlay.addEventListener("click", (event) => {
    if (event.target === els.exerciseOverlay) closeExerciseOverlay?.(false);
  });
  els.exerciseForm.addEventListener("click", (event) => {
    const option = event.target.closest("[data-priority-weight]");
    if (option) setPriorityWeight(option.dataset.priorityWeight);
    const typeButton = event.target.closest("[data-exercise-type]");
    if (typeButton) setExerciseType(typeButton.dataset.exerciseType);
  });

  els.calendarGrid.addEventListener("click", (event) => {
    const cell = event.target.closest("[data-calendar-date]");
    if (cell) handleCalendarClick(cell.dataset.calendarDate);
  });
  els.calendarPrev.addEventListener("click", async () => {
    state.calendarMonth = monthCursorShift(-1);
    try {
      await loadCalendar(state.calendarMonth);
      renderCalendar();
    } catch (error) {
      toast(error.message);
    }
  });
  els.calendarNext.addEventListener("click", async () => {
    state.calendarMonth = monthCursorShift(1);
    try {
      await loadCalendar(state.calendarMonth);
      renderCalendar();
    } catch (error) {
      toast(error.message);
    }
  });

  els.history.addEventListener("click", (event) => {
    const item = event.target.closest("[data-history-date]");
    if (item) showDayDetail(item.dataset.historyDate);
  });

  els.dayClose.addEventListener("click", () => closeDayOverlay?.());
  els.dayOverlay.addEventListener("click", (event) => {
    if (event.target === els.dayOverlay) closeDayOverlay?.();
  });

  els.dayBody.addEventListener("click", (event) => {
    if (!state.detail) return;
    const date = state.detail.date;
    const setButton = event.target.closest("[data-toggle-set]");
    if (setButton && !setButton.disabled) {
      handleToggleSet(setButton.dataset.toggleSet, Number(setButton.dataset.setIndex), date);
      return;
    }
    const aerobicButton = event.target.closest("[data-aerobic-confirm]");
    if (aerobicButton && !aerobicButton.disabled) {
      openAerobicConfirm(state.detail.day, aerobicButton.dataset.aerobicConfirm);
      return;
    }
    const editButton = event.target.closest("[data-fitness-edit]");
    if (editButton) {
      state.detail.editingExerciseId = Number(editButton.dataset.fitnessEdit);
      state.detail.customFormOpen = false;
      renderDetailBody();
      return;
    }
    if (event.target.closest("[data-fitness-edit-cancel]")) {
      state.detail.editingExerciseId = null;
      renderDetailBody();
      return;
    }
    if (event.target.closest("[data-fitness-detail-custom-toggle]")) {
      state.detail.customFormOpen = !state.detail.customFormOpen;
      state.detail.editingExerciseId = null;
      renderDetailBody();
      return;
    }
    const typeButton = event.target.closest("[data-fitness-custom-type]");
    if (typeButton) {
      state.detail.customFormType = typeButton.dataset.fitnessCustomType;
      renderDetailBody();
      return;
    }
    if (event.target.closest("[data-fitness-custom-cancel]")) {
      state.detail.customFormOpen = false;
      renderDetailBody();
      return;
    }
    const removeButton = event.target.closest("[data-fitness-remove]");
    if (removeButton) {
      handleRemoveDayExercise(removeButton.dataset.fitnessRemove, date);
      return;
    }
    if (event.target.closest("[data-detail-finish]")) {
      handleDetailAction("finish");
      return;
    }
    if (event.target.closest("[data-detail-reopen]")) {
      handleDetailAction("reopen");
      return;
    }
    if (event.target.closest("[data-detail-delete]")) {
      handleDetailAction("delete");
      return;
    }
    if (event.target.closest("[data-detail-backfill]")) {
      handleDetailAction("backfill");
      return;
    }
    if (event.target.closest("[data-detail-start-today]")) {
      handleDetailAction("start-today");
    }
  });

  els.dayBody.addEventListener("submit", (event) => {
    if (!state.detail) return;
    const date = state.detail.date;
    const editForm = event.target.closest("[data-fitness-edit-form]");
    if (editForm) {
      event.preventDefault();
      handleUpdateDayExercise(editForm.dataset.fitnessEditForm, {
        weightKg: editForm.elements.weightKg.value,
        reps: editForm.elements.reps.value,
        sets: editForm.elements.sets.value
      }, date);
      return;
    }
    const customForm = event.target.closest("[data-fitness-custom-form]");
    if (customForm) {
      event.preventDefault();
      const form = customForm.elements;
      const payload = state.detail.customFormType === "aerobic"
        ? {
            type: "aerobic",
            name: form.name.value,
            defaultDurationMin: form.defaultDurationMin.value,
            defaultDistanceKm: form.defaultDistanceKm.value,
            defaultIncline: form.defaultIncline.value
          }
        : {
            name: form.name.value,
            weightKg: form.weightKg.value,
            reps: form.reps.value,
            sets: form.sets.value
          };
      handleAddCustomDayExercise(payload, date);
      return;
    }
    const libraryForm = event.target.closest("[data-fitness-library-add-form]");
    if (libraryForm) {
      event.preventDefault();
      handleAddDayExercise(date, libraryForm.elements.exerciseId.value);
    }
  });

  els.targetMinus.addEventListener("click", () => shiftTarget(-0.5));
  els.targetPlus.addEventListener("click", () => shiftTarget(0.5));
  els.settingsForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      state.settings = await api("/api/fitness/settings", {
        method: "PUT",
        body: JSON.stringify({
          dailyWeightTarget: Number(els.targetValue.textContent),
          remindAfterDays: Number(els.remindDays.value)
        })
      });
      renderSettings(state.settings);
      toast("设置已保存");
      await refreshTodayPart();
    } catch (error) {
      toast(error.message);
    }
  });

  els.confirmCancel.addEventListener("click", () => closeConfirmOverlay?.(false));
  els.confirmConfirm.addEventListener("click", () => closeConfirmOverlay?.(true));
  els.confirmOverlay.addEventListener("click", (event) => {
    if (event.target === els.confirmOverlay) closeConfirmOverlay?.(false);
  });

  els.aerobicForm.addEventListener("submit", (event) => {
    event.preventDefault();
    saveAerobicResult({ completed: true });
  });
  els.aerobicForm.elements.durationMin.addEventListener("input", updateAerobicPacePreview);
  els.aerobicForm.elements.distanceKm.addEventListener("input", updateAerobicPacePreview);
  els.aerobicUncheck.addEventListener("click", () => saveAerobicResult({ completed: false }));
  els.aerobicCancel.addEventListener("click", () => closeAerobicOverlay?.());
  els.aerobicOverlay.addEventListener("click", (event) => {
    if (event.target === els.aerobicOverlay) closeAerobicOverlay?.();
  });

  window.FitnessUI = { refresh };

  if (document.querySelector('[data-view-panel="fitness"]')?.classList.contains("active")) {
    refresh().catch(() => {});
  }
})();
