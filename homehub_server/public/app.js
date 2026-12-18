"use strict";

const $ = (selector) => document.querySelector(selector);
const { renderMarkdown } = window.XianZhiMarkdown;
const voiceControllers = new WeakMap();
let activeVoiceController = null;
let voiceRecordingOverlayOwner = null;

function scrubSensitiveAuthQuery() {
  const url = new URL(window.location.href);
  const hadSensitiveAuthQuery = url.searchParams.has("login") || url.searchParams.has("password");
  if (!hadSensitiveAuthQuery) return;
  url.searchParams.delete("login");
  url.searchParams.delete("password");
  window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
}

scrubSensitiveAuthQuery();
const state = { user: null, household: null, householdInvite: null, pendingInviteCode: new URL(window.location.href).searchParams.get("invite") || "", foods: [], activities: [], activitiesHasMore: false, devices: [], users: [], tokens: [], conversations: [], aiSettings: null, systemAiSettings: null, activeConversationId: null, agentConfigured: false, agentMode: "unconfigured", agentQuota: null, voiceConfigured: null, canManageUsers: false, isSuperAdmin: false, registrationInvites: [], today: "", editingId: null, view: "overview", foodList: { filter: "all", location: "", query: "", sort: "urgency", managing: false, expandedId: null, selectedIds: new Set() }, electricity: null, electricityAccountId: null, electricityLoginId: null, electricityBusy: false, pushSettings: null, pushBusy: false };
const QUICK_CONVERSATION_REUSE_MS = 60 * 60 * 1000;
const MAX_VOICE_RECORDING_MS = 60 * 1000;
const VOICE_LONG_PRESS_MS = 280;
const VOICE_CANCEL_DISTANCE_PX = 72;
const DISPLAY_REFRESH_MS = 30 * 1000;
const views = new Set(["overview", "activities", "foods", "menu", "devices", "display", "agent", "users", "fitness", "door-sign"]);
const loginPanel = $("#loginPanel");
const workspace = $("#workspace");
const message = $("#message");
const foodForm = $("#foodForm");
const foodEditor = {
  overlay: $("#foodEditorOverlay"),
  panel: $(".food-editor"),
  title: $("#foodEditorTitle"),
  hint: $("#foodEditorHint"),
  close: $("#foodEditorClose"),
  cancel: $("#foodEditorCancel"),
  save: $("#saveFood")
};
const batchFoodDate = {
  overlay: $("#batchFoodDateOverlay"),
  input: $("#batchFoodDateInput"),
  cancel: $("#batchFoodDateCancel"),
  save: $("#batchFoodDateSave")
};
const CATEGORY_OPTIONS = [
  ["水果", "🍓"], ["蔬菜", "🥬"], ["肉类", "🥩"], ["海鲜", "🐟"],
  ["乳品", "🥛"], ["蛋类", "🥚"], ["饮料", "🥤"], ["豆制品", "🫘"],
  ["熟食", "🍱"], ["调味品", "🧂"], ["冷冻", "❄️"], ["甜点", "🍰"],
  ["零食", "🍪"], ["药品", "💊"], ["保健品", "🧴"], ["美妆个护", "🧴"],
  ["日用品", "🧻"], ["宠物用品", "🐾"], ["其他", "📦"]
];
const loginForm = $("#loginForm");
const registerForm = $("#registerForm");
const screenFrame = $("#screenFrame");
const screenPreview = $("#screenPreview");
const voiceRecordingOverlay = $("#voiceRecordingOverlay");
const voiceRecordingTitle = $("#voiceRecordingTitle");
const voiceRecordingHint = $("#voiceRecordingHint");
const voiceRecordingWave = $("#voiceRecordingWave");
const dialog = {
  overlay: $("#dialogOverlay"),
  eyebrow: $("#dialogEyebrow"),
  title: $("#dialogTitle"),
  body: $("#dialogBody"),
  cancel: $("#dialogCancel"),
  confirm: $("#dialogConfirm")
};
let closeActiveDialog = null;
let foodEditorPreviousFocus = null;
let foodEditorBaseline = "";
let expiryMode = "direct";
let activeCalendarTarget = null;
let calendarCursor = new Date();
let displayClockTimer = null;
let displayRefreshTimer = null;
let displayWakeLock = null;

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options
  });
  const body = response.headers.get("content-type")?.includes("json") ? await response.json() : null;
  if (!response.ok) {
    const error = new Error(body?.error || `请求失败 (${response.status})`);
    error.code = body?.code || "";
    error.status = response.status;
    throw error;
  }
  return body;
}

async function apiStream(path, options = {}, onEvent = () => {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options
  });
  if (!response.ok) {
    const body = response.headers.get("content-type")?.includes("json") ? await response.json() : null;
    const error = new Error(body?.error || `请求失败 (${response.status})`);
    error.code = body?.code || "";
    error.status = response.status;
    throw error;
  }
  if (!response.body) throw new Error("当前浏览器不支持流式响应");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const handleEvent = (event) => {
    if (event.type === "error") {
      const error = new Error(event.error || "Agent 请求失败");
      error.code = event.code || "";
      error.status = event.status || 500;
      throw error;
    }
    onEvent(event);
  };
  while (true) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      handleEvent(JSON.parse(line));
    }
    if (done) break;
  }
  if (buffer.trim()) handleEvent(JSON.parse(buffer));
}

function toast(text) {
  message.textContent = text;
  message.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => message.classList.remove("show"), 2500);
}

function voiceSupported() {
  return window.isSecureContext === true && Boolean(navigator.mediaDevices?.getUserMedia);
}

function mcpUrl() {
  return new URL("/mcp", window.location.origin).href;
}

function agentSetupPrompt(token) {
  return `请帮我安装“小P家事板”MCP：名称设为 homehub，服务地址是 ${mcpUrl()}，Bearer Token 是 ${token}。请按当前 Agent 客户端支持的方式完成配置，将令牌作为 HOMEHUB_MCP_TOKEN 环境变量安全保存，不要把令牌写进项目文件、提交到 Git 或在回复中重复展示；配置后验证 MCP 是否能连接，并告诉我是否需要重启客户端。`;
}

function setAuthMode(mode) {
  const register = mode === "register";
  loginForm.classList.toggle("hidden", register);
  registerForm.classList.toggle("hidden", !register);
  $("#authTitle").textContent = register ? "邀请码注册" : "登录小P家事板";
  $("#authHint").textContent = register
    ? "需要管理员发放的邀请码；系统还没有账号时可直接注册为管理员"
    : "进入你的本地家庭工作台";
  document.querySelectorAll("[data-auth-mode]").forEach((button) => {
    button.classList.toggle("active", button.dataset.authMode === mode);
  });
}

function confirmDialog({
  eyebrow = "需要确认",
  title = "确认操作",
  body = "",
  cancelText = "取消",
  confirmText = "确定",
  tone = "default",
  needsPassword = false
}) {
  return new Promise((resolve) => {
    closeActiveDialog?.(false);
    const previousFocus = document.activeElement;
    const passwordField = $("#dialogPasswordField");
    const passwordInput = $("#dialogPasswordInput");
    passwordField.classList.toggle("hidden", !needsPassword);
    passwordInput.value = "";
    passwordInput.setAttribute("aria-invalid", "false");

    const close = (confirmed) => {
      dialog.overlay.classList.add("hidden");
      dialog.overlay.setAttribute("aria-hidden", "true");
      passwordField.classList.add("hidden");
      passwordInput.value = "";
      dialog.cancel.removeEventListener("click", handleCancel);
      dialog.confirm.removeEventListener("click", handleConfirm);
      dialog.overlay.removeEventListener("click", handleOverlayClick);
      passwordInput.removeEventListener("keydown", handlePasswordKeyDown);
      document.removeEventListener("keydown", handleKeyDown);
      closeActiveDialog = null;
      previousFocus?.focus?.({ preventScroll: true });
      resolve(confirmed);
    };

    const handleCancel = () => close(false);
    const handleConfirm = () => {
      if (!needsPassword) {
        close(true);
        return;
      }
      const password = passwordInput.value;
      if (!password) {
        passwordInput.setAttribute("aria-invalid", "true");
        passwordInput.focus({ preventScroll: true });
        return;
      }
      // 危险操作返回输入的密码,由调用方提交给服务端校验
      close(password);
    };
    const handlePasswordKeyDown = (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        handleConfirm();
      }
    };
    const handleOverlayClick = (event) => {
      if (event.target === dialog.overlay) close(false);
    };
    const handleKeyDown = (event) => {
      if (event.key === "Escape") {
        close(false);
        return;
      }
      if (event.key === "Tab") {
        const focusable = needsPassword
          ? [passwordInput, dialog.cancel, dialog.confirm]
          : [dialog.cancel, dialog.confirm];
        const currentIndex = focusable.indexOf(document.activeElement);
        const offset = event.shiftKey ? -1 : 1;
        const nextIndex = currentIndex === -1
          ? 0
          : (currentIndex + offset + focusable.length) % focusable.length;
        event.preventDefault();
        focusable[nextIndex].focus({ preventScroll: true });
      }
    };

    closeActiveDialog = close;
    dialog.eyebrow.textContent = eyebrow;
    dialog.title.textContent = title;
    dialog.body.textContent = body;
    dialog.cancel.textContent = cancelText;
    dialog.confirm.textContent = confirmText;
    dialog.confirm.classList.toggle("danger", tone === "danger");
    dialog.overlay.classList.remove("hidden");
    dialog.overlay.setAttribute("aria-hidden", "false");
    dialog.cancel.addEventListener("click", handleCancel);
    dialog.confirm.addEventListener("click", handleConfirm);
    passwordInput.addEventListener("keydown", handlePasswordKeyDown);
    dialog.overlay.addEventListener("click", handleOverlayClick);
    document.addEventListener("keydown", handleKeyDown);
    if (needsPassword) passwordInput.focus({ preventScroll: true });
    else dialog.cancel.focus({ preventScroll: true });
  });
}

function setView(view, options = {}) {
  const requested = views.has(view) ? view : "overview";
  const target = requested === "door-sign" && !state.isSuperAdmin ? "overview" : requested;
  const previousView = state.view;
  state.view = target;
  document.body.classList.toggle("agent-view-active", target === "agent");
  document.body.classList.toggle("presentation-view-active", target === "display");
  $("#quickAgentForm").classList.toggle("hidden", !state.user || target === "agent");
  if (target === "agent") {
    closeQuickAgent();
    voiceControllers.get($("#quickAgentForm"))?.abort();
  }
  document.querySelectorAll("[data-view-panel]").forEach((panel) => {
    panel.classList.toggle("active", panel.dataset.viewPanel === target);
  });
  document.querySelectorAll("#mainNav [data-view-target]").forEach((button) => {
    const navTarget = target === "activities" ? "overview" : target;
    const active = button.dataset.viewTarget === navTarget;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
  if (options.updateHash !== false) history.replaceState(null, "", `${location.pathname}${location.search}#${target}`);
  if (target === "devices") refreshPreview();
  if (target === "display") startPresentation();
  else if (previousView === "display") stopPresentation();
  if (target === "agent") loadAgent().catch((error) => toast(error.message));
  if (target === "fitness") window.FitnessUI?.refresh().catch((error) => toast(error.message));
  if (target === "door-sign") window.DoorSignUI?.refresh().catch((error) => toast(error.message));
  if (target === "overview" || target === "activities") loadActivities().catch((error) => toast(error.message));
  if (target === "overview" || target === "users") loadElectricity().catch(() => {});
  if (target === "users") loadPushSettings().catch(() => {});
  if (target === "menu") window.MenuUI?.refresh().catch((error) => toast(error.message));
  if (options.scroll !== false) window.scrollTo({ top: 0, behavior: target === "display" ? "auto" : "smooth" });
}

function dateKeyFromDate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function dateFromKey(key) {
  const [year, month, day] = String(key || "").split("-").map(Number);
  if (!year || !month || !day) return null;
  const date = new Date(year, month - 1, day, 12);
  return Number.isNaN(date.getTime()) ? null : date;
}

function currentDateKey() {
  return state.today || dateKeyFromDate(new Date());
}

function offsetDateKey(key, days) {
  const date = dateFromKey(key);
  if (!date) return "";
  date.setDate(date.getDate() + Number(days));
  return dateKeyFromDate(date);
}

function formatFoodDate(key) {
  const date = dateFromKey(key);
  if (!date) return "";
  return date.toLocaleDateString("zh-CN", { year: "numeric", month: "long", day: "numeric" });
}

function renderCategoryPicker() {
  $("#categoryPicker").innerHTML = CATEGORY_OPTIONS.map(([name, icon]) => `
    <button class="category-option" type="button" role="option" aria-selected="false" data-category="${name}">
      <span aria-hidden="true">${icon}</span><span>${name}</span>
    </button>
  `).join("");
}

function setCategory(value) {
  const category = String(value || "");
  const option = CATEGORY_OPTIONS.find(([name]) => name === category);
  foodForm.elements.category.value = category;
  $("#selectedCategoryIcon").textContent = option?.[1] || (category ? "📦" : "＋");
  $("#selectedCategoryText").textContent = category || "请选择分类";
  document.querySelectorAll("[data-category]").forEach((button) => {
    const selected = button.dataset.category === category;
    button.classList.toggle("selected", selected);
    button.setAttribute("aria-selected", String(selected));
  });
  if (category) clearFieldError("category");
}

function closeCategoryPicker() {
  $("#categoryPicker").classList.add("hidden");
  $("#categoryTrigger").setAttribute("aria-expanded", "false");
}

function toggleCategoryPicker() {
  const picker = $("#categoryPicker");
  const opening = picker.classList.contains("hidden");
  closeCalendar();
  picker.classList.toggle("hidden", !opening);
  $("#categoryTrigger").setAttribute("aria-expanded", String(opening));
}

function clearFieldError(name) {
  const error = document.querySelector(`[data-error-for="${name}"]`);
  if (!error) return;
  error.textContent = "";
  error.closest(".field-group")?.classList.remove("invalid");
  if (name === "expiresOn") error.closest(".expiry-panel")?.classList.remove("invalid");
}

function clearFoodFormErrors() {
  document.querySelectorAll("#foodForm .field-error").forEach((error) => {
    error.textContent = "";
  });
  document.querySelectorAll("#foodForm .invalid").forEach((field) => field.classList.remove("invalid"));
}

function setFieldError(name, text) {
  const error = document.querySelector(`[data-error-for="${name}"]`);
  if (!error) return;
  error.textContent = text;
  error.closest(".field-group")?.classList.add("invalid");
  if (name === "expiresOn") error.closest(".expiry-panel")?.classList.add("invalid");
}

function updateDatePresets() {
  const selected = foodForm.elements.expiresOn.value;
  document.querySelectorAll("[data-date-offset]").forEach((button) => {
    button.classList.toggle("selected", selected === offsetDateKey(currentDateKey(), Number(button.dataset.dateOffset)));
  });
}

function updateShelfLifePresets() {
  const selected = foodForm.elements.shelfLifeDays.value;
  document.querySelectorAll("[data-shelf-life]").forEach((button) => {
    button.classList.toggle("selected", selected === button.dataset.shelfLife);
  });
}

function updateCalculatedExpiry() {
  const output = $("#calculatedExpiry");
  const startDate = foodForm.elements.startDate.value;
  const daysText = foodForm.elements.shelfLifeDays.value;
  const days = Number(daysText);
  if (startDate && daysText !== "" && Number.isInteger(days) && days >= 0 && days <= 36500) {
    const expiry = offsetDateKey(startDate, days);
    output.textContent = `预计到期：${formatFoodDate(expiry)}`;
    output.classList.add("ready");
  } else {
    output.textContent = "填写起始日期和有效天数后显示预计到期日";
    output.classList.remove("ready");
  }
}

function setDateValue(name, value) {
  foodForm.elements[name].value = value || "";
  const label = document.querySelector(`[data-date-label="${name}"]`);
  if (label) label.textContent = value ? formatFoodDate(value) : name === "expiresOn" ? "选择其他日期" : "选择日期";
  clearFieldError(name);
  if (name === "expiresOn") updateDatePresets();
  if (name === "startDate") updateCalculatedExpiry();
}

function setExpiryMode(mode, { initialize = false } = {}) {
  expiryMode = mode === "calculated" ? "calculated" : "direct";
  document.querySelectorAll("[data-expiry-mode]").forEach((button) => {
    const active = button.dataset.expiryMode === expiryMode;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  });
  document.querySelectorAll("[data-expiry-panel]").forEach((panel) => {
    panel.classList.toggle("hidden", panel.dataset.expiryPanel !== expiryMode);
  });
  if (expiryMode === "calculated" && !initialize && !foodForm.elements.startDate.value) {
    setDateValue("startDate", currentDateKey());
  }
  closeCalendar();
  clearFieldError("expiresOn");
  clearFieldError("startDate");
  clearFieldError("shelfLifeDays");
  updateCalculatedExpiry();
}

function closeCalendar() {
  activeCalendarTarget = null;
  $("#foodCalendar").classList.add("hidden");
  document.querySelectorAll("[data-date-target]").forEach((button) => button.setAttribute("aria-expanded", "false"));
}

function renderCalendar() {
  const year = calendarCursor.getFullYear();
  const month = calendarCursor.getMonth();
  const firstDay = new Date(year, month, 1, 12).getDay();
  const daysInMonth = new Date(year, month + 1, 0, 12).getDate();
  const selected = activeCalendarTarget ? foodForm.elements[activeCalendarTarget].value : "";
  const today = currentDateKey();
  $("#calendarMonth").textContent = `${year} 年 ${month + 1} 月`;
  const cells = Array.from({ length: firstDay }, () => `<span class="calendar-spacer"></span>`);
  for (let day = 1; day <= daysInMonth; day += 1) {
    const key = dateKeyFromDate(new Date(year, month, day, 12));
    const classes = ["calendar-day", key === today ? "today" : "", key === selected ? "selected" : ""].filter(Boolean).join(" ");
    cells.push(`<button class="${classes}" type="button" data-calendar-date="${key}" aria-label="${formatFoodDate(key)}">${day}</button>`);
  }
  $("#calendarGrid").innerHTML = cells.join("");
}

function openCalendar(target) {
  closeCategoryPicker();
  activeCalendarTarget = target;
  const selectedDate = dateFromKey(foodForm.elements[target].value || currentDateKey());
  calendarCursor = new Date(selectedDate.getFullYear(), selectedDate.getMonth(), 1, 12);
  $("#foodCalendar").classList.remove("hidden");
  document.querySelectorAll("[data-date-target]").forEach((button) => {
    button.setAttribute("aria-expanded", String(button.dataset.dateTarget === target));
  });
  renderCalendar();
}

function foodEditorStateKey() {
  return JSON.stringify({
    id: foodForm.elements.id.value,
    name: foodForm.elements.name.value,
    category: foodForm.elements.category.value,
    quantityText: foodForm.elements.quantityText.value,
    location: foodForm.elements.location.value,
    expiryMode,
    expiresOn: foodForm.elements.expiresOn.value,
    startDate: foodForm.elements.startDate.value,
    shelfLifeDays: foodForm.elements.shelfLifeDays.value
  });
}

function finishFoodEditorClose() {
  foodEditor.overlay.classList.add("hidden");
  foodEditor.overlay.setAttribute("aria-hidden", "true");
  document.body.classList.remove("modal-open");
  document.removeEventListener("keydown", handleFoodEditorKeyDown);
  closeCategoryPicker();
  closeCalendar();
  state.editingId = null;
  foodEditorPreviousFocus?.focus?.({ preventScroll: true });
  foodEditorPreviousFocus = null;
}

async function requestFoodEditorClose({ force = false } = {}) {
  if (!force && foodEditorStateKey() !== foodEditorBaseline) {
    const discard = await confirmDialog({
      eyebrow: "尚未保存",
      title: "要放弃这次修改吗？",
      body: "关闭后，本次填写的内容不会保存。",
      confirmText: "放弃修改",
      tone: "danger"
    });
    if (!discard) return;
  }
  finishFoodEditorClose();
}

function handleFoodEditorKeyDown(event) {
  if (foodEditor.overlay.classList.contains("hidden") || !dialog.overlay.classList.contains("hidden")) return;
  if (event.key === "Escape") {
    if (!$("#categoryPicker").classList.contains("hidden")) closeCategoryPicker();
    else if (!$("#foodCalendar").classList.contains("hidden")) closeCalendar();
    else requestFoodEditorClose();
    return;
  }
  if (event.key !== "Tab") return;
  const focusable = [...foodEditor.panel.querySelectorAll("button:not([disabled]), input:not([disabled])")]
    .filter((element) => element.offsetParent !== null && element.type !== "hidden");
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function openFoodEditor(item = null, trigger = document.activeElement) {
  closeActiveDialog?.(false);
  foodForm.reset();
  clearFoodFormErrors();
  closeCategoryPicker();
  closeCalendar();
  state.editingId = item?.id ?? null;
  foodForm.elements.id.value = item?.id ?? "";
  foodForm.elements.name.value = item?.name || "";
  foodForm.elements.quantityText.value = item?.quantityText || "";
  foodForm.elements.location.value = item?.location || "";
  setCategory(item?.category || "");
  setDateValue("expiresOn", item?.expiresOn || "");
  setDateValue("startDate", item?.startDate || "");
  foodForm.elements.shelfLifeDays.value = item?.shelfLifeDays ?? "";
  updateShelfLifePresets();
  setExpiryMode(item?.startDate && item?.shelfLifeDays !== null ? "calculated" : "direct", { initialize: true });
  foodEditor.title.textContent = item ? "编辑物品" : "添加物品";
  foodEditor.hint.textContent = item ? "修改后会同步更新概览和墨水屏内容。" : "填写物品名称、分类和到期信息即可。";
  foodEditor.save.textContent = item ? "保存修改" : "添加物品";
  foodEditorPreviousFocus = trigger;
  foodEditor.overlay.classList.remove("hidden");
  foodEditor.overlay.setAttribute("aria-hidden", "false");
  document.body.classList.add("modal-open");
  document.addEventListener("keydown", handleFoodEditorKeyDown);
  foodEditorBaseline = foodEditorStateKey();
  window.requestAnimationFrame(() => foodForm.elements.name.focus({ preventScroll: true }));
}

function validateFoodForm() {
  clearFoodFormErrors();
  const focusTargets = [];
  if (!foodForm.elements.name.value.trim()) {
    setFieldError("name", "请输入物品名称");
    focusTargets.push(foodForm.elements.name);
  }
  if (!foodForm.elements.category.value) {
    setFieldError("category", "请选择物品分类");
    focusTargets.push($("#categoryTrigger"));
  }
  if (expiryMode === "direct") {
    if (!foodForm.elements.expiresOn.value) {
      setFieldError("expiresOn", "请选择到期日期");
      focusTargets.push(document.querySelector('[data-date-target="expiresOn"]'));
    }
  } else {
    if (!foodForm.elements.startDate.value) {
      setFieldError("startDate", "请选择起始日期");
      focusTargets.push(document.querySelector('[data-date-target="startDate"]'));
    }
    const value = foodForm.elements.shelfLifeDays.value;
    const days = Number(value);
    if (value === "") {
      setFieldError("shelfLifeDays", "请输入有效天数");
      focusTargets.push(foodForm.elements.shelfLifeDays);
    } else if (!Number.isInteger(days) || days < 0 || days > 36500) {
      setFieldError("shelfLifeDays", "请输入 0 至 36500 之间的整数");
      focusTargets.push(foodForm.elements.shelfLifeDays);
    }
  }
  focusTargets[0]?.focus?.({ preventScroll: false });
  return focusTargets.length === 0;
}

async function initialize() {
  const result = await api("/api/auth/me");
  if (result.user) await enterWorkspace(result.user);
}

async function enterWorkspace(user) {
  state.user = user;
  loginPanel.classList.add("hidden");
  workspace.classList.remove("hidden");
  $("#mainNav").classList.remove("hidden");
  $("#sessionActions").classList.remove("hidden");
  $("#accountName").textContent = displayName(user);
  $("#welcomeUser").textContent = displayName(user);
  await loadHousehold();
  await Promise.all([loadFoods(), loadActivities(), loadDevices(), loadUsers(), loadTokens(), loadAiSettings(), loadVoiceSettings(), loadConversations(), loadElectricity(), loadPushSettings()]);
  const initialView = location.hash.slice(1);
  setView(initialView || "overview", { updateHash: false, scroll: false });
  await handlePendingHouseholdInvite();
}

function householdRoleText(role) {
  return role === "owner" ? "家庭创建者" : "家庭成员";
}

function renderHouseholdMember(member) {
  const canRemove = state.household?.permissions.manageMembers && member.householdRole === "member";
  return `<article class="household-member">
    <strong>${escapeHtml(member.displayName)}</strong>
    <small>${escapeHtml(member.email || member.login)}</small>
    <span class="role-pill ${member.householdRole === "owner" ? "admin" : "member"}">${escapeHtml(householdRoleText(member.householdRole))}</span>
    ${canRemove ? `<button type="button" data-remove-household-member="${member.id}">移除</button>` : ""}
  </article>`;
}

async function loadHousehold() {
  const result = await api("/api/household");
  state.household = result;
  $("#householdName").textContent = result.household.name;
  $("#householdRole").textContent = householdRoleText(result.currentRole);
  $("#householdRole").className = `role-pill ${result.currentRole === "owner" ? "admin" : "member"}`;
  $("#householdHint").textContent = result.currentRole === "owner"
    ? "你可以邀请家人、管理成员和配对设备，所有成员共同维护物品。"
    : "你和家人共同维护物品；成员邀请和设备配对由家庭创建者管理。";
  $("#householdMembers").innerHTML = result.members.map(renderHouseholdMember).join("");
  $("#createHouseholdInvite").classList.toggle("hidden", !result.permissions.manageMembers);
  $("#leaveHousehold").classList.toggle("hidden", !result.permissions.leaveHousehold);
  $("#generatePairingCode").classList.toggle("hidden", !result.permissions.manageDevices);
  $("#devicePairingHint").textContent = result.permissions.manageDevices
    ? "先生成一次性配对码，再在 ESP32 配网页填写该码。配对成功后设备会关联到当前家庭。"
    : "设备由家庭创建者管理；你仍可查看设备状态和共享的屏幕画面。";
  if (state.devices.length) {
    // loadDevices() may finish before the permissions above are known; re-render so
    // the smart schedule form shows up for owners.
    $("#devices").innerHTML = state.devices.map(renderDevice).join("");
  }
}

async function handlePendingHouseholdInvite() {
  const code = state.pendingInviteCode;
  if (!code) return;
  try {
    const invite = await api(`/api/household/invites/inspect?code=${encodeURIComponent(code)}`);
    const confirmed = await confirmDialog({
      eyebrow: "家庭邀请",
      title: `加入“${invite.household.name}”？`,
      body: `${invite.inviter.displayName} 邀请你共同管理家庭物品和屏幕内容。加入后，你当前的空家庭会被替换。`,
      confirmText: "加入家庭"
    });
    if (!confirmed) return;
    await api("/api/household/invites/accept", { method: "POST", body: JSON.stringify({ code }) });
    state.pendingInviteCode = "";
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete("invite");
    history.replaceState(null, "", `${cleanUrl.pathname}${cleanUrl.search}${cleanUrl.hash}`);
    await Promise.all([loadHousehold(), loadFoods(), loadActivities(), loadDevices(), loadUsers()]);
    toast("已加入家庭");
  } catch (error) {
    toast(error.code === "household_not_empty" ? "当前家庭已有物品或设备，暂时无法加入其他家庭" : error.message);
  }
}

const ACTIVITY_GLYPHS = {
  food_created: "+",
  food_updated: "↻",
  food_deleted: "−",
  household_invite_created: "✦",
  household_member_joined: "人",
  household_member_removed: "×",
  household_member_left: "←",
  device_paired: "▣",
  electricity_settings_updated: "电",
  electricity_settings_cleared: "×",
  menu_dish_created: "菜",
  menu_dish_updated: "↻",
  menu_dish_archived: "−",
  menu_order_added: "+",
  menu_order_removed: "−",
  menu_meal_title_updated: "✎",
  menu_chef_duty_set: "厨",
  menu_chef_duty_cancelled: "×"
};

function activityActor(activity) {
  return activity.actor?.displayName || "系统";
}

function activitySource(activity) {
  const labels = { agent: "物品助手", mcp: "MCP", web: "网页" };
  return labels[activity.metadata?.source] || "";
}

function relativeActivityTime(value) {
  const timestamp = new Date(value).getTime();
  const elapsed = Date.now() - timestamp;
  if (!Number.isFinite(timestamp) || elapsed < 0) return formatTime(value);
  if (elapsed < 60 * 1000) return "刚刚";
  if (elapsed < 60 * 60 * 1000) return `${Math.floor(elapsed / (60 * 1000))} 分钟前`;
  if (elapsed < 24 * 60 * 60 * 1000) return `${Math.floor(elapsed / (60 * 60 * 1000))} 小时前`;
  if (elapsed < 7 * 24 * 60 * 60 * 1000) return `${Math.floor(elapsed / (24 * 60 * 60 * 1000))} 天前`;
  return new Date(value).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}

function activityDayKey(value) {
  return dateKeyFromDate(new Date(value));
}

function activityDayLabel(value) {
  const date = new Date(value);
  const today = new Date();
  const todayKey = dateKeyFromDate(today);
  const yesterdayKey = dateKeyFromDate(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1, 12));
  const key = activityDayKey(value);
  if (key === todayKey) return "今天";
  if (key === yesterdayKey) return "昨天";
  return date.toLocaleDateString("zh-CN", { month: "long", day: "numeric", weekday: "short" });
}

function activityIcon(activity) {
  return `<span class="activity-type-icon ${escapeHtml(activity.type)}" aria-hidden="true">${escapeHtml(ACTIVITY_GLYPHS[activity.type] || "·")}</span>`;
}

function renderOverviewActivities() {
  const items = state.activities.slice(0, 3);
  $("#overviewActivities").innerHTML = items.length ? items.map((activity) => `
    <article class="activity-summary-item">
      ${activityIcon(activity)}
      <div class="activity-summary-copy">
        <strong>${escapeHtml(activityActor(activity))} ${escapeHtml(activity.title)}</strong>
        <span>${escapeHtml(activity.detail || relativeActivityTime(activity.createdAt))}${activity.detail ? ` · ${escapeHtml(relativeActivityTime(activity.createdAt))}` : ""}</span>
      </div>
    </article>
  `).join("") : `<p class="activity-summary-empty">还没有家庭动态。添加或修改物品后，最近操作会显示在这里。</p>`;
}

function renderActivityFeed() {
  $("#activityCount").textContent = `${state.activities.length}${state.activitiesHasMore ? "+" : ""} 条动态`;
  if (!state.activities.length) {
    $("#activityFeed").innerHTML = `<div class="activity-empty"><div>
      <span class="activity-heading-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9Zm-8 11a2 2 0 0 0 4 0h-4Z"/></svg></span>
      <strong>还没有家庭动态</strong>
      <p>从现在开始，家庭成员对物品、成员和设备的操作会按时间记录在这里。</p>
    </div></div>`;
    return;
  }
  const groups = [];
  state.activities.forEach((activity) => {
    const key = activityDayKey(activity.createdAt);
    let group = groups.at(-1);
    if (!group || group.key !== key) {
      group = { key, label: activityDayLabel(activity.createdAt), items: [] };
      groups.push(group);
    }
    group.items.push(activity);
  });
  const feed = groups.map((group) => `<section class="activity-day" aria-label="${escapeHtml(group.label)}">
    <h2 class="activity-day-title">${escapeHtml(group.label)}</h2>
    ${group.items.map((activity) => {
      const source = activitySource(activity);
      return `<article class="activity-item">
        ${activityIcon(activity)}
        <div class="activity-item-copy">
          <div class="activity-item-meta"><strong>${escapeHtml(activityActor(activity))}</strong>${source ? `<span>通过${escapeHtml(source)}</span>` : ""}</div>
          <h3>${escapeHtml(activity.title)}</h3>
          ${activity.detail ? `<p>${escapeHtml(activity.detail)}</p>` : ""}
        </div>
        <time datetime="${escapeHtml(activity.createdAt)}" title="${escapeHtml(formatTime(activity.createdAt))}">${escapeHtml(relativeActivityTime(activity.createdAt))}</time>
      </article>`;
    }).join("")}
  </section>`).join("");
  $("#activityFeed").innerHTML = `${feed}${state.activitiesHasMore ? `<div class="activity-load-more"><button class="quiet" type="button" data-load-activities>加载更早动态</button></div>` : ""}`;
}

async function loadActivities({ append = false } = {}) {
  const beforeId = append ? state.activities.at(-1)?.id : null;
  const query = new URLSearchParams({ limit: "30" });
  if (beforeId) query.set("beforeId", String(beforeId));
  const result = await api(`/api/activities?${query}`);
  state.activities = append ? [...state.activities, ...result.items] : result.items;
  state.activitiesHasMore = result.hasMore;
  renderOverviewActivities();
  renderActivityFeed();
  if (state.view === "display") renderPresentation();
}

async function loadFoods() {
  const result = await api("/api/foods");
  state.foods = result.items;
  state.today = result.today;
  const currentIds = new Set(result.items.map((item) => item.id));
  state.foodList.selectedIds = new Set([...state.foodList.selectedIds].filter((id) => currentIds.has(id)));
  if (!currentIds.has(state.foodList.expandedId)) state.foodList.expandedId = null;
  updateLocationChoices();
  $("#foodCount").textContent = `${result.items.length} 项物品`;
  $("#todayText").textContent = `今天 ${result.today} · 按到期紧急度排序`;
  renderMetrics();
  renderFoodList();
  $("#overviewFoods").innerHTML = result.items.length
    ? result.items.slice(0, 4).map(renderPriorityFood).join("")
    : `<p class="muted">添加物品后，这里会优先展示即将到期的内容。</p>`;
  if (state.view === "display") renderPresentation();
}

function updateLocationChoices() {
  const locations = [...new Set(state.foods.map((item) => item.location).filter(Boolean))]
    .sort((left, right) => left.localeCompare(right, "zh-CN"));
  $("#foodLocationSuggestions").innerHTML = locations.map((location) => `<option value="${escapeHtml(location)}"></option>`).join("");
  const selected = locations.includes(state.foodList.location) ? state.foodList.location : "";
  state.foodList.location = selected;
  $("#foodLocationFilter").innerHTML = `<option value="">全部地点</option>${locations.map((location) => `<option value="${escapeHtml(location)}">${escapeHtml(location)}</option>`).join("")}`;
  $("#foodLocationFilter").value = selected;
}

function renderMetrics() {
  const expired = state.foods.filter((food) => food.status === "expired").length;
  const expiring = state.foods.filter((food) => food.status === "expiring").length;
  $("#totalCount").textContent = state.foods.length;
  $("#expiredCount").textContent = expired;
  $("#expiringCount").textContent = expiring;
}

function categoryGlyph(category) {
  return CATEGORY_OPTIONS.find(([label]) => label === category)?.[1] || "📦";
}

function renderPresentationClock() {
  const now = new Date();
  $("#displayTime").textContent = now.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  $("#displayDate").textContent = now.toLocaleDateString("zh-CN", { month: "long", day: "numeric", weekday: "long" });
}

function renderPresentation() {
  const total = state.foods.length;
  const expired = state.foods.filter((food) => food.status === "expired").length;
  const expiring = state.foods.filter((food) => food.status === "expiring").length;
  const fresh = total - expired - expiring;
  const urgent = expired + expiring;
  const freshness = total ? Math.round((fresh / total) * 100) : 100;
  const headline = expired
    ? `有 ${expired} 项物品需要尽快处理`
    : expiring
      ? `有 ${expiring} 项物品即将到期`
      : total
        ? "今天的物品状态很好"
        : "从添加第一项物品开始";
  const summary = urgent
    ? "优先查看下面的提醒，及时使用、补充或处理临期物品。"
    : total
      ? "当前没有临期提醒，可以按计划使用。"
      : "记录物品后，这里会自动整理到期顺序、地点和分类构成。";

  $("#displayHouseholdName").textContent = state.household?.household?.name || "家庭物品";
  $("#displayHeadline").textContent = headline;
  $("#displaySummary").textContent = summary;
  $("#displayTotalCount").textContent = total;
  $("#displayExpiredCount").textContent = expired;
  $("#displayExpiringCount").textContent = expiring;
  $("#displayFreshnessText").textContent = total ? `${freshness}% 状态良好` : "等待记录";
  $("#displayFreshnessBar").style.width = `${freshness}%`;
  $("#displayUpdatedAt").textContent = `${new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })} 更新`;

  $("#displayFoods").innerHTML = state.foods.length
    ? state.foods.slice(0, 6).map((item) => `<article class="ambient-food ${item.status}">
        <span class="ambient-food-glyph" aria-hidden="true">${categoryGlyph(item.category)}</span>
        <span class="ambient-food-copy"><strong>${escapeHtml(item.name)}</strong><span>${[item.category, item.location, item.quantityText].filter(Boolean).map(escapeHtml).join(" · ")}</span></span>
        <span class="ambient-food-actions">
          <span class="ambient-food-status">${escapeHtml(compactStatusText(item))}</span>
          ${item.status === "expired" || item.status === "expiring" ? `<button type="button" class="ambient-food-handle" data-display-handle="${item.id}">快速处理</button>` : ""}
        </span>
      </article>`).join("")
    : `<div class="ambient-food-empty">家里还没有记录<br>添加物品后会按紧急程度展示</div>`;

  const categories = new Map();
  state.foods.forEach((item) => categories.set(item.category, (categories.get(item.category) || 0) + 1));
  $("#displayCategories").innerHTML = categories.size
    ? [...categories.entries()]
      .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0], "zh-CN"))
      .slice(0, 7)
      .map(([category, count]) => `<span class="ambient-category"><span aria-hidden="true">${categoryGlyph(category)}</span>${escapeHtml(category)} <strong>${count}</strong></span>`)
      .join("")
    : `<span class="ambient-category">暂无物品分类</span>`;

  const next = state.foods[0];
  $("#displayNextFood").textContent = next?.name || "暂无物品";
  $("#displayNextFoodMeta").textContent = next
    ? `${[next.category, next.location, next.quantityText].filter(Boolean).join(" · ")} · ${statusText(next)}`
    : "添加物品后会在这里显示提醒。";

  const activities = state.activities.slice(0, 3);
  $("#displayActivityCount").textContent = `${state.activities.length}${state.activitiesHasMore ? "+" : ""} 条`;
  $("#displayActivities").innerHTML = activities.length
    ? activities.map((activity) => `<article class="ambient-activity">
        <span class="ambient-activity-icon ${escapeHtml(activity.type)}" aria-hidden="true">${escapeHtml(ACTIVITY_GLYPHS[activity.type] || "·")}</span>
        <span class="ambient-activity-copy">
          <strong>${escapeHtml(activityActor(activity))} ${escapeHtml(activity.title)}</strong>
          <small>${escapeHtml(activity.detail || "家庭信息已更新")}</small>
        </span>
        <time datetime="${escapeHtml(activity.createdAt)}">${escapeHtml(relativeActivityTime(activity.createdAt))}</time>
      </article>`).join("")
    : `<div class="ambient-activity-empty">还没有家庭动态</div>`;
}

function updateWakeStatus(text, active = false) {
  $("#displayWakeStatus").textContent = text;
  $("#displayWakeStatus").classList.toggle("active", active);
}

function syncFullscreenButton() {
  const button = $("#displayFullscreen");
  const supported = typeof document.documentElement.requestFullscreen === "function";
  button.classList.toggle("hidden", !supported);
  button.textContent = document.fullscreenElement ? "退出全屏" : "进入全屏";
}

async function requestDisplayWakeLock() {
  if (!("wakeLock" in navigator)) {
    updateWakeStatus("浏览器未提供常亮");
    return;
  }
  if (displayWakeLock && !displayWakeLock.released) return;
  try {
    displayWakeLock = await navigator.wakeLock.request("screen");
    updateWakeStatus("屏幕已保持常亮", true);
    displayWakeLock.addEventListener("release", () => {
      displayWakeLock = null;
      if (state.view === "display") updateWakeStatus("常亮已暂停");
    }, { once: true });
  } catch {
    updateWakeStatus("请在系统中保持常亮");
  }
}

function startPresentation() {
  renderPresentationClock();
  renderPresentation();
  syncFullscreenButton();
  window.clearInterval(displayClockTimer);
  window.clearInterval(displayRefreshTimer);
  displayClockTimer = window.setInterval(renderPresentationClock, 30000);
  displayRefreshTimer = window.setInterval(refreshPresentationFoods, DISPLAY_REFRESH_MS);
  refreshPresentationFoods();
  requestDisplayWakeLock();
}

async function refreshPresentationFoods() {
  if (state.view !== "display" || !state.user) return;
  try {
    await Promise.all([loadFoods(), loadActivities()]);
    renderPresentation();
  } catch {
    updateWakeStatus("数据刷新失败");
  }
}

function stopPresentation() {
  window.clearInterval(displayClockTimer);
  window.clearInterval(displayRefreshTimer);
  displayClockTimer = null;
  displayRefreshTimer = null;
  if (displayWakeLock && !displayWakeLock.released) displayWakeLock.release().catch(() => {});
  displayWakeLock = null;
}

function statusText(item) {
  if (item.status === "expired") return `已过期 ${Math.abs(item.daysRemaining)} 天`;
  if (item.daysRemaining === 0) return "今天到期";
  return `${item.daysRemaining} 天`;
}

function renderPriorityFood(item) {
  return `<article class="priority-food">
    <strong>${escapeHtml(item.name)}</strong>
    <small>${[item.category, item.location, `到期 ${item.expiresOn}`].filter(Boolean).map(escapeHtml).join(" · ")}</small>
    <span class="tag ${item.status}">${escapeHtml(statusText(item))}</span>
  </article>`;
}

const FOOD_LIST_GROUPS = [
  { status: "expired", label: "已过期" },
  { status: "expiring", label: "即将到期" },
  { status: "normal", label: "状态正常" }
];
const FOOD_LIST_MENU_LABELS = {
  status: { all: "全部状态", expired: "已过期", expiring: "即将到期", normal: "状态正常" },
  sort: { urgency: "紧急优先", name: "名称排序" }
};

function closeFoodListMenus({ restoreFocus = false } = {}) {
  let openTrigger = null;
  document.querySelectorAll(".food-list-menu").forEach((menu) => {
    const trigger = menu.querySelector(".food-filter-trigger");
    const popup = menu.querySelector(".food-filter-menu");
    if (trigger.getAttribute("aria-expanded") === "true") openTrigger = trigger;
    trigger.setAttribute("aria-expanded", "false");
    popup.classList.add("hidden");
  });
  if (restoreFocus && openTrigger) openTrigger.focus({ preventScroll: true });
}

function syncFoodListMenu(type, value) {
  const menu = $(`[data-food-menu="${type}"]`);
  menu.querySelector("[data-food-menu-label]").textContent = FOOD_LIST_MENU_LABELS[type][value];
  menu.querySelectorAll("[data-food-list-value]").forEach((option) => {
    option.setAttribute("aria-selected", String(option.dataset.foodListValue === value));
  });
}

function toggleFoodListMenu(type) {
  const menu = $(`[data-food-menu="${type}"]`);
  const trigger = menu.querySelector(".food-filter-trigger");
  const popup = menu.querySelector(".food-filter-menu");
  const shouldOpen = trigger.getAttribute("aria-expanded") !== "true";
  closeFoodListMenus();
  if (!shouldOpen || trigger.disabled) return;
  trigger.setAttribute("aria-expanded", "true");
  popup.classList.remove("hidden");
  window.requestAnimationFrame(() => popup.querySelector('[aria-selected="true"]')?.focus({ preventScroll: true }));
}

function compactStatusText(item) {
  if (item.status === "expired") return `过期 ${Math.abs(item.daysRemaining)} 天`;
  if (item.daysRemaining === 0) return "今天";
  return `${item.daysRemaining} 天`;
}

function compactFoodDate(dateKey) {
  const parts = String(dateKey || "").split("-");
  return parts.length === 3 ? `${parts[1]}-${parts[2]}` : String(dateKey || "");
}

function visibleFoodItems() {
  let filtered = state.foodList.filter === "all"
    ? [...state.foods]
    : state.foods.filter((item) => item.status === state.foodList.filter);
  if (state.foodList.location) filtered = filtered.filter((item) => item.location === state.foodList.location);
  const query = state.foodList.query.trim().toLocaleLowerCase();
  if (query) {
    filtered = filtered.filter((item) => [item.name, item.category, item.location, item.quantityText]
      .some((value) => String(value || "").toLocaleLowerCase().includes(query)));
  }
  if (state.foodList.sort === "name") {
    filtered.sort((left, right) => left.name.localeCompare(right.name, "zh-CN"));
  }
  return filtered;
}

function renderFood(item) {
  const expanded = !state.foodList.managing && state.foodList.expandedId === item.id;
  const selected = state.foodList.selectedIds.has(item.id);
  const summary = `<span class="food-row-summary">
    <span class="food-row-primary"><strong>${escapeHtml(item.name)}</strong>${item.quantityText ? `<span>${escapeHtml(item.quantityText)}</span>` : ""}</span>
    <span class="food-row-meta">${[item.category, item.location, `到期 ${compactFoodDate(item.expiresOn)}`].filter(Boolean).map(escapeHtml).join(" · ")}</span>
  </span>`;
  if (state.foodList.managing) {
    return `<article class="food-list-row ${item.status} ${selected ? "selected" : ""}">
      <label class="food-row-select">
        <input type="checkbox" data-food-select="${item.id}" ${selected ? "checked" : ""}>
        <span class="sr-only">选择${escapeHtml(item.name)}</span>
      </label>
      ${summary}
      <span class="food-urgency ${item.status}">${escapeHtml(compactStatusText(item))}</span>
    </article>`;
  }
  return `<article class="food-list-row ${item.status} ${expanded ? "expanded" : ""}">
    <button class="food-row-toggle" type="button" data-food-expand="${item.id}" aria-expanded="${expanded}"${expanded ? ` aria-controls="food-details-${item.id}"` : ""}>
      ${summary}
      <span class="food-urgency ${item.status}">${escapeHtml(compactStatusText(item))}</span>
      <span class="food-row-chevron" aria-hidden="true">${expanded ? "⌃" : "⌄"}</span>
    </button>
    ${expanded ? `<div id="food-details-${item.id}" class="food-row-details">
      <dl>
        <div><dt>分类</dt><dd>${escapeHtml(item.category)}</dd></div>
        <div><dt>地点</dt><dd>${escapeHtml(item.location || "未填写")}</dd></div>
        <div><dt>到期日</dt><dd>${escapeHtml(item.expiresOn)}</dd></div>
        <div><dt>数量</dt><dd>${escapeHtml(item.quantityText || "未填写")}</dd></div>
      </dl>
      <div class="food-detail-actions">
        <button type="button" data-edit="${item.id}">编辑</button>
        <button type="button" class="delete" data-delete="${item.id}">删除</button>
      </div>
    </div>` : ""}
  </article>`;
}

function renderFoodGroup(group, items) {
  if (!items.length) return "";
  const labelId = `food-group-${group.status}`;
  return `<section class="food-group" aria-labelledby="${labelId}">
    <div class="food-group-label" id="${labelId}"><span>${group.label}</span><strong>${items.length}</strong></div>
    <div class="food-group-rows">${items.map(renderFood).join("")}</div>
  </section>`;
}

function renderFoodList() {
  const items = visibleFoodItems();
  $("#foodListSummary").textContent = state.foodList.filter === "all"
    ? `共 ${items.length} 项 · 按状态分组`
    : `筛选结果 ${items.length} 项`;
  $("#foodManageToggle").textContent = state.foodList.managing ? "完成" : "管理";
  $("#foodManageToggle").setAttribute("aria-pressed", String(state.foodList.managing));
  $("#foodStatusFilter").disabled = state.foodList.managing;
  $("#foodSortOrder").disabled = state.foodList.managing;
  $("#foodSearch").disabled = state.foodList.managing;
  $("#foodLocationFilter").disabled = state.foodList.managing;
  syncFoodListMenu("status", state.foodList.filter);
  syncFoodListMenu("sort", state.foodList.sort);
  if (state.foodList.managing) closeFoodListMenus();
  $("#foods").classList.toggle("managing", state.foodList.managing);
  $("#foods").innerHTML = items.length
    ? FOOD_LIST_GROUPS.map((group) => renderFoodGroup(group, items.filter((item) => item.status === group.status))).join("")
    : `<div class="food-list-empty">${state.foods.length ? "没有符合筛选条件的物品。" : "尚未添加物品。"}</div>`;

  const selectedCount = state.foodList.selectedIds.size;
  $("#foodBatchBar").classList.toggle("hidden", !state.foodList.managing);
  $("#foodBatchCount").textContent = `已选 ${selectedCount} 项`;
  $("#foodBatchDate").disabled = selectedCount === 0;
  $("#foodBatchDelete").disabled = selectedCount === 0;
}

function setFoodManagement(managing) {
  state.foodList.managing = managing;
  state.foodList.expandedId = null;
  if (!managing) state.foodList.selectedIds.clear();
  renderFoodList();
}

function selectedFoodIds() {
  return [...state.foodList.selectedIds];
}

function openBatchFoodDate() {
  batchFoodDate.input.value = state.today || currentDateKey();
  batchFoodDate.overlay.classList.remove("hidden");
  batchFoodDate.overlay.setAttribute("aria-hidden", "false");
  document.body.classList.add("modal-open");
  batchFoodDate.input.focus();
}

function closeBatchFoodDate() {
  batchFoodDate.overlay.classList.add("hidden");
  batchFoodDate.overlay.setAttribute("aria-hidden", "true");
  document.body.classList.remove("modal-open");
  $("#foodBatchDate").focus({ preventScroll: true });
}

async function deleteSelectedFoods() {
  const ids = selectedFoodIds();
  if (!ids.length) return;
  const confirmed = await confirmDialog({
    eyebrow: "批量删除",
    title: `确定删除所选 ${ids.length} 项物品吗？`,
    body: "删除后，这些物品会从家庭记录中移除，墨水屏下次刷新时同步更新。",
    confirmText: "删除",
    tone: "danger"
  });
  if (!confirmed) return;
  await api("/api/foods/batch", { method: "POST", body: JSON.stringify({ operation: "delete", ids }) });
  state.foodList.selectedIds.clear();
  await Promise.all([loadFoods(), loadActivities()]);
  toast(`已删除 ${ids.length} 项物品`);
}

async function updateSelectedFoodExpiry() {
  const ids = selectedFoodIds();
  const expiresOn = batchFoodDate.input.value;
  if (!ids.length || !expiresOn) return;
  batchFoodDate.save.disabled = true;
  try {
    await api("/api/foods/batch", { method: "POST", body: JSON.stringify({ operation: "update_expiry", ids, expiresOn }) });
    closeBatchFoodDate();
    state.foodList.selectedIds.clear();
    await Promise.all([loadFoods(), loadActivities()]);
    toast(`已更新 ${ids.length} 项物品的到期日`);
  } catch (error) {
    toast(error.message);
  } finally {
    batchFoodDate.save.disabled = false;
  }
}

async function loadDevices() {
  const result = await api("/api/devices");
  state.devices = result.devices;
  $("#devices").innerHTML = result.devices.length
    ? result.devices.map(renderDevice).join("")
    : `<p class="muted">尚未绑定屏幕设备。</p>`;
  const recent = result.devices.find((device) => device.lastSeenAt) || result.devices[0];
  $("#overviewDevice").innerHTML = recent
    ? `<strong>${escapeHtml(recent.serial)}</strong><span>${recent.lastSeenAt ? `最近同步 ${escapeHtml(formatTime(recent.lastSeenAt))}` : "已绑定，等待首次同步"}</span>`
    : `<strong>暂无已绑定设备</strong><span>${state.household?.permissions.manageDevices ? "前往设备页面生成配对码" : "请联系家庭创建者配对设备"}</span>`;
}

const SCHEDULE_INTERVAL_OPTIONS = [300, 600, 900, 1200, 1800, 3600, 7200];

function scheduleIntervalLabel(seconds) {
  if (!seconds) return "不刷新";
  return seconds % 3600 === 0 ? `${seconds / 3600} 小时` : `${seconds / 60} 分钟`;
}

function minutesToTimeText(minutes) {
  const safe = Math.max(0, Math.min(1439, Number(minutes) || 0));
  return `${String(Math.floor(safe / 60)).padStart(2, "0")}:${String(safe % 60).padStart(2, "0")}`;
}

function timeTextToMinutes(value) {
  const [hour, minute] = String(value || "").split(":").map(Number);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return 0;
  return Math.max(0, Math.min(1439, hour * 60 + minute));
}

function scheduleSegmentMinutes(startMinutes, endMinutes) {
  const span = (endMinutes - startMinutes + 1440) % 1440;
  return span === 0 ? 1440 : span;
}

function scheduleIntervalOptionsHtml(selectedSeconds, segmentLengthMinutes) {
  const options = [`<option value="0"${selectedSeconds ? "" : " selected"}>不刷新</option>`];
  for (const seconds of SCHEDULE_INTERVAL_OPTIONS) {
    const blocked = seconds / 60 > segmentLengthMinutes;
    options.push(`<option value="${seconds}"${seconds === selectedSeconds ? " selected" : ""}${blocked ? " disabled" : ""}>${scheduleIntervalLabel(seconds)}</option>`);
  }
  return options.join("");
}

function syncScheduleIntervalSelect(select, segmentLengthMinutes, forcedDisabled) {
  if (!select) return;
  const previous = Number(select.value);
  select.innerHTML = scheduleIntervalOptionsHtml(previous, segmentLengthMinutes);
  select.disabled = Boolean(forcedDisabled);
  const current = select.options[select.selectedIndex];
  if (!current || current.disabled) {
    const usable = [...select.options].filter((option) => !option.disabled);
    if (usable.length) usable[usable.length - 1].selected = true;
  }
}

function syncDeviceScheduleForm(form) {
  const busySegment = scheduleSegmentMinutes(
    timeTextToMinutes(form.elements.busyStart.value),
    timeTextToMinutes(form.elements.busyEnd.value)
  );
  const idleSegment = 1440 - busySegment;
  syncScheduleIntervalSelect(form.elements.busyInterval, busySegment, false);
  syncScheduleIntervalSelect(form.elements.idleInterval, idleSegment, idleSegment < 5);
}

function renderDevice(device) {
  const schedule = device.smartSchedule || {};
  const busyStartMinute = Number(schedule.busyStartMinute ?? 420);
  const busyEndMinute = Number(schedule.busyEndMinute ?? 1380);
  const busySegment = scheduleSegmentMinutes(busyStartMinute, busyEndMinute);
  const idleSegment = 1440 - busySegment;
  const head = `<div>
    <strong>${escapeHtml(device.serial)}</strong>
    <span>${escapeHtml(device.panelProfile)} · ${device.lastSeenAt ? `最近同步 ${escapeHtml(formatTime(device.lastSeenAt))}` : "等待首次同步"}</span>
  </div>
  <div class="device-summary">
    检查间隔 <b>${escapeHtml(device.checkIntervalMinutes ?? 30)} 分钟</b>（智能调度关闭时生效）
    · 智能调度 <b>${schedule.enabled ? "已开启" : "已关闭"}</b>
  </div>`;
  if (!state.household?.permissions?.manageDevices) {
    return `<article class="device">${head}</article>`;
  }
  const isDemo = device.serial === "local-demo-screen";
  const removeButton = isDemo
    ? ""
    : `<button class="link device-remove" type="button" data-device-remove="${device.id}">删除设备</button>`;
  return `<article class="device">
    ${head}
    ${isDemo ? `<p class="muted">这是服务端内置的演示设备，仅供本地调试，重启服务后会自动出现。</p>` : ""}
    <form class="device-interval" data-device-interval-form="${device.id}">
      <label>检查间隔（分钟）· 智能调度关闭时生效
        <input type="number" name="checkInterval" min="5" max="1440" step="1" value="${escapeHtml(device.checkIntervalMinutes ?? 30)}">
      </label>
      <button type="submit" class="quiet">保存间隔</button>
    </form>
    <div class="device-actions">
      <button class="link" type="button" data-device-schedule="${device.id}">${schedule.enabled ? "修改" : "设置"}智能调度</button>
      ${removeButton}
    </div>
    <form class="device-schedule hidden" data-device-schedule-form="${device.id}">
      <label class="device-check"><input type="checkbox" name="enabled"${schedule.enabled ? " checked" : ""}> 启用智能调度</label>
      <p class="muted">开启后服务端会在每次回复里给出下一次唤醒时间，与检查间隔互斥；关闭则按上面的检查间隔运行。</p>
      <label>繁忙时段</label>
      <div class="device-range">
        <input type="time" name="busyStart" value="${minutesToTimeText(busyStartMinute)}">
        <span>至</span>
        <input type="time" name="busyEnd" value="${minutesToTimeText(busyEndMinute)}">
      </div>
      <p class="muted">繁忙时段之外都算空闲时段；结束时间早于开始时间表示跨零点。</p>
      <label>繁忙时段刷新间隔
        <select name="busyInterval">${scheduleIntervalOptionsHtml(Number(schedule.busyIntervalSeconds ?? 1800), busySegment)}</select>
      </label>
      <label>空闲时段刷新间隔
        <select name="idleInterval"${idleSegment < 5 ? " disabled" : ""}>${scheduleIntervalOptionsHtml(Number(schedule.idleIntervalSeconds ?? 0), idleSegment)}</select>
      </label>
      <p class="muted">时段装不下的选项会禁用。选「不刷新」时设备只在该时段结束时醒来。</p>
      <button type="submit">保存智能调度</button>
    </form>
  </article>`;
}

async function saveDeviceSchedule(form) {
  if (!form.elements.busyStart.value || !form.elements.busyEnd.value) {
    toast("请填写繁忙时段的起止时间");
    return;
  }
  const payload = {
    enabled: form.elements.enabled.checked,
    busyStartMinute: timeTextToMinutes(form.elements.busyStart.value),
    busyEndMinute: timeTextToMinutes(form.elements.busyEnd.value),
    busyIntervalSeconds: Number(form.elements.busyInterval.value),
    idleIntervalSeconds: Number(form.elements.idleInterval.value)
  };
  try {
    const result = await api(`/api/devices/${form.dataset.deviceScheduleForm}/schedule`, {
      method: "PATCH",
      body: JSON.stringify(payload)
    });
    state.devices = state.devices.map((device) => (device.id === result.device.id ? result.device : device));
    $("#devices").innerHTML = state.devices.map(renderDevice).join("");
    toast("智能调度已保存");
  } catch (error) {
    toast(error.message || "保存失败");
  }
}

async function saveDeviceInterval(form) {
  if (form.elements.checkInterval.value === "") {
    toast("请填写检查间隔（分钟）");
    return;
  }
  try {
    const result = await api(`/api/devices/${form.dataset.deviceIntervalForm}/schedule`, {
      method: "PATCH",
      body: JSON.stringify({ checkIntervalMinutes: Number(form.elements.checkInterval.value) })
    });
    state.devices = state.devices.map((device) => (device.id === result.device.id ? result.device : device));
    $("#devices").innerHTML = state.devices.map(renderDevice).join("");
    toast("检查间隔已保存，设备下次唤醒时同步");
  } catch (error) {
    toast(error.message || "保存失败");
  }
}

async function loadUsers() {
  const result = await api("/api/users");
  state.user = result.currentUser;
  state.users = result.users;
  state.canManageUsers = result.canManageUsers;
  state.isSuperAdmin = Boolean(result.isSuperAdmin);
  const navDoorSign = $("#navDoorSign");
  if (navDoorSign) navDoorSign.classList.toggle("hidden", !state.isSuperAdmin);
  if (!state.isSuperAdmin && state.view === "door-sign") setView("overview");
  $("#userLayout").classList.toggle("is-admin", result.canManageUsers);
  $("#userCount").classList.toggle("hidden", !result.canManageUsers);
  $("#registeredUsersCard").classList.toggle("hidden", !result.canManageUsers);
  $("#userCount").textContent = result.canManageUsers ? `${result.users.length} 位用户` : "";
  $("#userScope").textContent = result.canManageUsers ? "管理员可查看全部账号" : "仅显示当前账号";
  $("#accountRole").textContent = roleText(result.currentUser.role);
  $("#accountRole").className = `role-pill ${result.currentUser.role === "admin" ? "admin" : "member"}`;
  $("#accountPanel").innerHTML = renderAccount(result.currentUser);
  $("#displayNameForm").elements.displayName.value = displayName(result.currentUser);
  $("#users").innerHTML = result.users.length
    ? result.users.map(renderUser).join("")
    : `<p class="muted">暂无用户。</p>`;
  await loadRegistrationInvites();
}

function formatElectricityNumber(value, digits = 1) {
  if (value === null || value === undefined || value === "") return "—";
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  const text = number.toFixed(digits);
  return digits === 1 ? text.replace(/\.0$/, "") : text;
}

function electricityStatusLabel(electricity) {
  switch (electricity?.status) {
    case "ok": return electricity.fetchedAt ? `更新于 ${formatTime(electricity.fetchedAt)}` : "已更新";
    case "sms_required": return "待短信验证";
    case "challenge": return "待安全校验";
    case "auth_error": return "登录已失效";
    case "error": return "更新失败";
    case "idle": return "等待首次更新";
    default: return "未配置";
  }
}

function electricityMonthDay(value) {
  const match = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return match ? `${match[2]}-${match[3]}` : String(value || "");
}

function electricityAccountName(account) {
  const name = String(account?.name || "").trim();
  if (!name || name.includes(":") || name.length > 24) {
    const suffix = String(account?.numberSuffix || "").trim();
    return suffix ? `用电户号 ****${suffix}` : "用电户号";
  }
  return name;
}

function electricityAccountAddress(account) {
  const address = String(account?.address || "").trim();
  if (!address || address.includes(":") || address.length > 80) return "";
  return address;
}

function electricityKpi(label, value, unit, hint, cost) {
  const digits = unit === "元" ? 2 : 1;
  const costNumber = cost === null || cost === undefined ? null : Number(cost);
  const costText = Number.isFinite(costNumber)
    ? `<em class="electricity-kpi-cost">（¥${formatElectricityNumber(costNumber, 2)}）</em>`
    : "";
  return `<div class="electricity-kpi"><span>${escapeHtml(label)}</span><strong>${escapeHtml(formatElectricityNumber(value, digits))}<small>${escapeHtml(unit)}</small>${costText}</strong><small>${escapeHtml(hint || "")}</small></div>`;
}

async function loadElectricity() {
  if (state.electricityBusy) return;
  try {
    const result = await api("/api/electricity");
    state.electricity = result;
    const accounts = result.data?.accounts || [];
    if (!accounts.some((account) => account.id === state.electricityAccountId)) {
      state.electricityAccountId = accounts[0]?.id || null;
    }
  } catch (error) {
    state.electricity = { configured: false, canManage: false, status: "error", data: null, error: error.message };
  }
  renderElectricityOverview();
  renderElectricitySettings();
}

function renderElectricityOverview() {
  const node = $("#electricitySummary");
  if (!node) return;
  const electricity = state.electricity;
  const accounts = electricity?.data?.accounts || [];
  if (!electricity?.configured || !accounts.length) {
    node.classList.add("hidden");
    node.innerHTML = "";
    return;
  }
  const account = accounts.find((item) => item.id === state.electricityAccountId) || accounts[0];
  state.electricityAccountId = account.id;
  const settings = electricity.settings || {};
  const accountSelect = accounts.length > 1
    ? `<select class="electricity-account-select" data-electricity-account aria-label="选择用电户号">${accounts.map((item) => `<option value="${escapeHtml(item.id)}"${item.id === account.id ? " selected" : ""}>${escapeHtml(electricityAccountName(item))}</option>`).join("")}</select>`
    : "";
  const daily = Array.isArray(account.daily)
    ? account.daily
      .filter((item) => !account.latestDate || String(item.day || "") <= String(account.latestDate))
      .slice(-30)
    : [];
  const maxUsage = daily.reduce((max, item) => Math.max(max, Number(item.usage) || 0), 0);
  const days = daily.map((item) => {
    const usage = Number(item.usage);
    const valid = Number.isFinite(usage) && usage > 0;
    const height = valid ? Math.max(4, Math.round((usage / Math.max(1, maxUsage)) * 100)) : 2;
    const cost = item.estimatedCost;
    const costText =
      cost === null || cost === undefined || !Number.isFinite(Number(cost))
        ? "—"
        : `¥${Number(cost).toFixed(2)}`;
    const usageText = Number.isFinite(usage) ? formatElectricityNumber(usage) : "—";
    return `<div class="electricity-day"><span class="electricity-day-usage">${escapeHtml(usageText)}</span><span class="electricity-day-cost">${escapeHtml(costText)}</span><div class="electricity-day-plot"><span class="electricity-bar${valid ? "" : " empty"}" style="height:${height}%"></span></div><span class="electricity-day-date">${escapeHtml(electricityMonthDay(item.day))}</span></div>`;
  }).join("");
  const totalUsage = daily.reduce((sum, item) => sum + (Number(item.usage) || 0), 0);
  const averageUsage = daily.length ? totalUsage / daily.length : 0;
  const estimatedCost = Number(account.estimated30dCost);
  const costSummary = Number.isFinite(estimatedCost) && account.estimated30dCost !== null
    ? ` · 预估 ¥${estimatedCost.toFixed(2)}`
    : "";
  const summary = daily.length
    ? `合计 ${formatElectricityNumber(totalUsage)} 度 · 日均 ${formatElectricityNumber(averageUsage)} 度${costSummary}`
    : "";
  const balanceValue = account.balance ?? account.amountDue;
  const balanceLabel = account.balance !== null && account.balance !== undefined
    ? "账户余额"
    : account.amountDue !== null && account.amountDue !== undefined ? "应交金额" : "账户余额";
  const balanceHint = account.accountType === "prepaid"
    ? "预付费账户"
    : account.accountType === "postpaid" ? "后付费账户" : "以官方账单为准";
  const monthBill = account.latestMonth;
  const alerts = [];
  if (electricity.status === "sms_required") alerts.push("国家电网要求新设备短信验证，请到用户页完成验证。");
  if (electricity.status === "challenge") alerts.push("国家电网要求安全校验，请先在官方 App 完成登录验证。");
  if (electricity.status === "error" || electricity.status === "auth_error") alerts.push(electricity.error || "取数失败，请稍后刷新。");
  node.innerHTML = `
    <div class="tile-head">
      <div><p class="eyebrow">家庭用电</p><h2>网上国网</h2></div>
      <div class="electricity-head-actions">
        ${accountSelect}
        <span class="electricity-updated">${escapeHtml(electricityStatusLabel(electricity))}</span>
        <button class="link" type="button" data-electricity-refresh>刷新</button>
        <button class="link" type="button" data-view-target="users" data-electricity-section="settings">配置</button>
      </div>
    </div>
    <div class="electricity-kpis">
      ${electricityKpi("昨日用电", account.latestUsage, "度", account.latestDate ? electricityMonthDay(account.latestDate) : "等待上游发布", account.latest?.estimatedCost ?? account.latestCost)}
      ${electricityKpi("本月用电", account.currentMonthUsage, "度", monthBill ? `上月 ${formatElectricityNumber(monthBill.usage)} 度${monthBill.charge !== null && monthBill.charge !== undefined ? `（¥${formatElectricityNumber(monthBill.charge, 2)}）` : ""}` : "按日累计", account.estimatedMonthCost)}
      ${electricityKpi("本年用电", account.currentYearUsage, "度", account.currentYearCharge !== null && account.currentYearCharge !== undefined ? `本年电费 ¥${formatElectricityNumber(account.currentYearCharge, 2)}` : "本年累计")}
      ${electricityKpi(balanceLabel, balanceValue, "元", balanceHint)}
    </div>
    <div class="electricity-chart">
      <div class="electricity-chart-head"><span>近 30 天日用电</span><span>${daily.length ? `最高 ${formatElectricityNumber(maxUsage)} 度` : "暂无数据"}</span></div>
      ${daily.length ? `<div class="electricity-days-scroll"><div class="electricity-days">${days}</div></div><p class="electricity-chart-summary">${escapeHtml(summary)}</p>` : `<p class="electricity-empty">暂无可用的日用电数据。</p>`}
    </div>
    <p class="electricity-empty">${escapeHtml(electricityAccountName(account))}${electricityAccountAddress(account) ? ` · ${escapeHtml(electricityAccountAddress(account))}` : ""}</p>
    ${alerts.map((text) => `<p class="electricity-error">${escapeHtml(text)}</p>`).join("")}
  `;
  node.classList.remove("hidden");
}

function electricityDefaultPricing() {
  return {
    mode: "none",
    flatPrice: 0.55,
    tou: { peak: 0.55, flat: 0.55, valley: 0.55 },
    tiers: [
      { limit: 180, single: 0.55, peak: 0.55, flat: 0.55, valley: 0.55 },
      { limit: 350, single: 0.55, peak: 0.55, flat: 0.55, valley: 0.55 },
      { limit: null, single: 0.55, peak: 0.55, flat: 0.55, valley: 0.55 }
    ],
    annual: { tier1: 2160, tier2: 4200 }
  };
}

function setElectricityTierFields(form, prefix, tier) {
  const single = tier?.single ?? tier?.price ?? 0.55;
  form.elements[`${prefix}SinglePrice`].value = single;
  form.elements[`${prefix}PeakPrice`].value = tier?.peak ?? single;
  form.elements[`${prefix}FlatPrice`].value = tier?.flat ?? single;
  form.elements[`${prefix}ValleyPrice`].value = tier?.valley ?? single;
}

function setElectricityPricingForm(form, pricing) {
  const value = pricing || electricityDefaultPricing();
  const tou = value.tou || {};
  const tiers = Array.isArray(value.tiers) ? value.tiers : [];
  form.elements.pricingMode.value = value.mode || "none";
  form.elements.flatPrice.value = value.flatPrice ?? 0.55;
  form.elements.touPeakPrice.value = tou.peak ?? value.flatPrice ?? 0.55;
  form.elements.touFlatPrice.value = tou.flat ?? value.flatPrice ?? 0.55;
  form.elements.touValleyPrice.value = tou.valley ?? value.flatPrice ?? 0.55;
  form.elements.tier1Limit.value = tiers[0]?.limit ?? 180;
  form.elements.tier2Limit.value = tiers[1]?.limit ?? 350;
  form.elements.annualLimit1.value = value.annual?.tier1 ?? (tiers[0]?.limit ?? 180) * 12;
  form.elements.annualLimit2.value = value.annual?.tier2 ?? (tiers[1]?.limit ?? 350) * 12;
  setElectricityTierFields(form, "tier1", tiers[0]);
  setElectricityTierFields(form, "tier2", tiers[1]);
  setElectricityTierFields(form, "tier3", tiers[2]);
  updateElectricityPricingVisibility();
}

function updateElectricityPricingVisibility() {
  const form = $("#electricitySettingsForm");
  if (!form?.elements.pricingMode) return;
  const mode = form.elements.pricingMode.value || "none";
  form.querySelectorAll("[data-pricing-group]").forEach((element) => {
    element.classList.toggle("hidden", element.dataset.pricingGroup !== mode);
  });
}

function renderElectricitySettings() {
  const card = $("#electricitySettingsCard");
  if (!card) return;
  const electricity = state.electricity;
  const settings = electricity?.settings || null;
  const canManage = Boolean(electricity?.canManage);
  const form = $("#electricitySettingsForm");
  const verifyForm = $("#electricityVerifyForm");
  const errorNode = $("#electricitySettingsError");
  const stateNode = $("#electricitySettingsState");
  const formFocused = form.contains(document.activeElement);
  card.classList.remove("hidden");
  form.querySelectorAll("input, select, button").forEach((element) => {
    element.disabled = !canManage;
  });
  stateNode.className = "muted";
  if (!settings) {
    stateNode.textContent = "未配置";
    $("#electricitySettingsHint").textContent = canManage
      ? "绑定网上国网账号后，概览页会显示昨日、本月和本年用电量。密码只加密保存在本机。"
      : "家庭用电由家庭创建者配置；你仍可在概览页查看共享数据。";
    if (!formFocused) {
      form.elements.phone.value = "";
      form.elements.password.value = "";
      form.elements.months.value = "2";
      setElectricityPricingForm(form, null);
    } else {
      updateElectricityPricingVisibility();
    }
    form.elements.phone.placeholder = "网上国网登录手机号";
    form.elements.password.placeholder = "首次配置必填";
    $("#clearElectricitySettings").disabled = true;
    $("#refreshElectricity").disabled = true;
    verifyForm.classList.add("hidden");
    errorNode.classList.add("hidden");
    return;
  }
  stateNode.textContent = electricityStatusLabel(electricity);
  if (electricity.status === "sms_required") stateNode.className = "electricity-settings-state-sms";
  $("#electricitySettingsHint").textContent = canManage
    ? "已绑定账号；密码不会回显。修改手机号或密码后点击“保存并连接”。"
    : "家庭用电由家庭创建者配置；你仍可在概览页查看共享数据。";
  if (!formFocused) {
    form.elements.phone.value = "";
    form.elements.password.value = "";
    form.elements.months.value = String(settings.months || 2);
    setElectricityPricingForm(form, settings.pricing);
  } else {
    updateElectricityPricingVisibility();
  }
  form.elements.phone.placeholder = `已绑定 ${settings.phoneHint}（留空保留）`;
  form.elements.password.placeholder = "留空保留原密码";
  $("#clearElectricitySettings").disabled = !canManage;
  $("#refreshElectricity").disabled = !canManage;
  const needsVerify = electricity.status === "sms_required";
  verifyForm.classList.toggle("hidden", !needsVerify || !canManage);
  if (needsVerify) {
    $("#electricityVerifyHint").textContent = state.electricityLoginId
      ? `国家电网已向 ${settings.phoneHint} 发送短信验证码，请输入 6 位验证码。`
      : `需要短信验证。请重新点击“保存并连接”，把验证码发送到 ${settings.phoneHint}。`;
  }
  if (electricity.error && ["error", "auth_error", "challenge"].includes(electricity.status)) {
    errorNode.textContent = electricity.error;
    errorNode.classList.remove("hidden");
  } else {
    errorNode.classList.add("hidden");
  }
}

async function refreshElectricity() {
  if (state.electricityBusy) return;
  state.electricityBusy = true;
  try {
    const result = await api("/api/electricity/refresh", { method: "POST", body: "{}" });
    state.electricity = result;
    state.electricityLoginId = result.loginId || null;
    const accounts = result.data?.accounts || [];
    if (!accounts.some((account) => account.id === state.electricityAccountId)) {
      state.electricityAccountId = accounts[0]?.id || null;
    }
    renderElectricityOverview();
    renderElectricitySettings();
    toast(result.status === "sms_required"
      ? "已发送短信验证码，请到用户页完成验证"
      : result.status === "ok" ? "用电数据已刷新" : (result.error || "刷新失败"));
  } catch (error) {
    toast(error.message);
  } finally {
    state.electricityBusy = false;
  }
}

async function loadPushSettings() {
  try {
    state.pushSettings = await api("/api/push/settings");
  } catch (error) {
    state.pushSettings = { configured: false, pushUrl: "", tokenHint: "", error: error.message };
  }
  renderPushSettings();
}

function renderPushSettings() {
  const card = $("#pushSettingsCard");
  if (!card) return;
  const settings = state.pushSettings;
  const configured = Boolean(settings?.configured);
  const form = $("#pushSettingsForm");
  const stateNode = $("#pushSettingsState");
  const formFocused = form.contains(document.activeElement);
  stateNode.className = "muted";
  stateNode.textContent = configured ? "已配置" : "未配置";
  $("#pushSettingsHint").textContent = configured
    ? `已绑定 MagicPush（令牌 ${settings.tokenHint || "已保存"}）；修改地址或令牌后点击“保存配置”。`
    : "绑定 NAS 上 MagicPush 的推送接口后，家庭消息可以推送到你的邮箱或微信。推送令牌只加密保存在本机。";
  if (!formFocused) form.elements.pushUrl.value = configured ? settings.pushUrl : "";
  form.elements.pushToken.value = "";
  form.elements.pushToken.placeholder = configured
    ? `已绑定 ${settings.tokenHint || "推送令牌"}（留空保留）`
    : "首次配置必填；留空则保留原令牌";
  $("#clearPushSettings").disabled = !configured;
  $("#testPushSettings").disabled = !configured;
}

function showPushTestResult(ok, message, detail) {
  const node = $("#pushTestResult");
  if (!node) return;
  node.classList.remove("hidden", "push-test-ok", "push-test-fail");
  node.classList.add(ok ? "push-test-ok" : "push-test-fail");
  const counts = detail && Number.isInteger(detail.successCount)
    ? `（成功 ${detail.successCount} / 失败 ${detail.failedCount ?? 0}）`
    : "";
  node.textContent = `${ok ? "✅" : "⚠️"} ${message}${counts}`;
}

function hidePushTestResult() {
  $("#pushTestResult")?.classList.add("hidden");
}

async function saveDisplayName(event) {
  event.preventDefault();
  const form = event.target;
  const button = form.querySelector("button");
  button.disabled = true;
  try {
    const updated = await api("/api/users/me", {
      method: "PATCH",
      body: JSON.stringify({ displayName: form.elements.displayName.value })
    });
    state.user = updated;
    $("#accountName").textContent = displayName(updated);
    $("#welcomeUser").textContent = displayName(updated);
    $("#accountPanel").innerHTML = renderAccount(updated);
    form.elements.displayName.value = displayName(updated);
    toast("显示名已更新");
    await loadActivities().catch(() => {});
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
}

async function loadRegistrationInvites() {
  const card = $("#registrationInvitesCard");
  if (!card || !state.canManageUsers) {
    if (card) card.classList.add("hidden");
    state.registrationInvites = [];
    return;
  }
  try {
    const result = await api("/api/registration-invites");
    state.registrationInvites = result.invites;
    renderRegistrationInvites();
    card.classList.remove("hidden");
  } catch (error) {
    card.classList.add("hidden");
  }
}

const REGISTRATION_INVITE_KIND_LABELS = { member: "成员", admin: "管理员" };

function renderRegistrationInvites() {
  const list = $("#registrationInvites");
  if (!list) return;
  const invites = state.registrationInvites || [];
  if (!invites.length) {
    list.innerHTML = `<p class="muted">还没有有效的邀请码，点击上方按钮生成。</p>`;
    return;
  }
  list.innerHTML = invites.map((invite) => {
    const status = invite.used
      ? `已被 ${escapeHtml(invite.usedBy || "新用户")} 使用`
      : `${escapeHtml(formatDate(invite.expiresAt))} 前有效`;
    return `
      <article class="registration-invite-row">
        <div class="registration-invite-main">
          <span class="role-pill ${invite.kind === "admin" ? "admin" : "member"}">${REGISTRATION_INVITE_KIND_LABELS[invite.kind] || invite.kind}邀请码</span>
          <small class="muted">${invite.note ? `${escapeHtml(invite.note)} · ` : ""}${status}${invite.used ? ` · ${escapeHtml(formatTime(invite.usedAt))}` : ""}</small>
        </div>
        ${invite.used ? "" : `<button type="button" class="delete" data-revoke-registration-invite="${invite.id}">撤销</button>`}
      </article>
    `;
  }).join("");
}

async function generateRegistrationInvite(kind) {
  const button = kind === "admin" ? $("#generateAdminInvite") : $("#generateMemberInvite");
  button.disabled = true;
  try {
    const invite = await api("/api/registration-invites", {
      method: "POST",
      body: JSON.stringify({ kind })
    });
    $("#newRegistrationInvite").classList.remove("hidden");
    $("#newRegistrationInviteCode").textContent = invite.code;
    $("#newRegistrationInviteMeta").textContent = `${kind === "admin" ? "管理员" : "成员"}邀请码 · ${formatDate(invite.expiresAt)} 前有效`;
    $("#copyRegistrationInvite").dataset.copyCode = invite.code;
    await loadRegistrationInvites();
    toast("邀请码已生成，请立即复制");
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
}

async function loadTokens() {
  const result = await api("/api/access-tokens");
  state.tokens = result.tokens;
  $("#accessTokens").innerHTML = result.tokens.length ? result.tokens.map((token) => `
    <article class="token-row">
      <div><strong>${escapeHtml(token.name)}</strong><code>${escapeHtml(token.prefix)}…</code></div>
      <small>${token.revokedAt ? "已撤销" : `有效期至 ${escapeHtml(formatDate(token.expiresAt))}`}${token.lastUsedAt ? ` · 最近使用 ${escapeHtml(formatTime(token.lastUsedAt))}` : ""}</small>
      ${token.revokedAt ? "" : `<button class="delete" type="button" data-revoke-token="${token.id}">撤销</button>`}
    </article>
  `).join("") : `<p class="muted">尚未创建 MCP 访问令牌。</p>`;
}

async function loadAiSettings() {
  const result = await api("/api/agent/settings");
  state.aiSettings = result;
  const form = $("#aiSettingsForm");
  $("#aiSettingsHint").textContent = result.configured
    ? "当前优先使用你的个人配置，不消耗系统输入额度；API Key 不会再次回显。"
    : result.systemConfigured
      ? "当前使用管理员提供的系统 Agent；填写个人配置后会自动优先使用你的 API Key。"
      : "系统 Agent 尚未配置，你可以填写自己的 API Key 后立即使用。";
  $("#aiSettingsState").textContent = result.configured
    ? `个人配置 ${result.apiKeyHint}`
    : result.systemConfigured ? "使用系统配置" : "未配置";
  form.elements.openaiApiKey.value = "";
  form.elements.openaiApiKey.placeholder = result.configured
    ? `${result.apiKeyHint}（留空保留）`
    : "首次配置必填";
  form.elements.openaiModel.value = result.openaiModel || "";
  form.elements.openaiBaseUrl.value = result.openaiBaseUrl || "https://api.openai.com/v1";
  $("#clearAiSettings").disabled = !result.configured;

  const systemCard = $("#systemAiSettingsCard");
  const systemForm = $("#systemAiSettingsForm");
  systemCard.classList.toggle("hidden", !state.user?.isAdmin);
  if (!state.user?.isAdmin) {
    state.systemAiSettings = { configured: result.systemConfigured };
    return;
  }

  const system = await api("/api/admin/agent/settings");
  state.systemAiSettings = system;
  $("#systemAiSettingsState").textContent = system.configured ? `已配置 ${system.apiKeyHint}` : "未配置";
  $("#systemAiSettingsHint").textContent = "这套配置供未设置个人 API Key 的注册用户使用，API Key 不会再次回显。";
  systemForm.elements.openaiApiKey.value = "";
  systemForm.elements.openaiApiKey.placeholder = system.configured
    ? `${system.apiKeyHint}（留空保留）`
    : "首次配置必填";
  systemForm.elements.openaiModel.value = system.openaiModel || "";
  systemForm.elements.openaiBaseUrl.value = system.openaiBaseUrl || "https://api.openai.com/v1";
  $("#clearSystemAiSettings").disabled = !system.configured;
}

async function loadVoiceSettings() {
  const result = await api("/api/agent/voice-settings");
  state.voiceConfigured = result.configured;
  if (!result.configured) {
    [$("#agentForm"), $("#quickAgentForm")].forEach((form) => voiceControllers.get(form)?.switchMode("text"));
  }
  [$("#agentForm"), $("#quickAgentForm")].forEach(updateVoiceButtonAvailability);
}

async function loadConversations() {
  const result = await api("/api/agent/conversations");
  state.agentConfigured = result.configured;
  state.agentMode = result.mode;
  state.agentQuota = result.quota;
  state.conversations = result.conversations;
  const available = isAgentAvailable();
  const agentStatusText = result.mode === "personal"
    ? "个人 Agent 已连接 · 不消耗系统额度"
    : result.mode === "system"
      ? result.quota.remaining > 0 ? `系统 Agent 已连接 · 剩余 ${result.quota.remaining} 次` : "系统输入额度已用完"
      : "Agent 未配置";
  $("#agentStatus").textContent = agentStatusText;
  $("#agentStatus").title = agentStatusText;
  $("#quickAgentAvailability").textContent = result.mode === "system" && result.quota.remaining <= 0
    ? "系统输入额度已用完，可填写个人 API Key 或联系管理员增加额度。"
    : result.mode === "unconfigured"
      ? "Agent 未配置，请填写个人 API Key 或联系管理员配置系统 Agent。"
      : "";
  setAgentFormAvailability($("#agentForm"), available);
  setAgentFormAvailability($("#quickAgentForm"), available);
  document.querySelectorAll("[data-quick-agent-prompt]").forEach((button) => {
    button.disabled = !available;
  });
  if (!result.conversations.some((conversation) => conversation.id === state.activeConversationId)) {
    state.activeConversationId = result.conversations[0]?.id || null;
  }
  renderConversations();
  if (state.activeConversationId) {
    await loadAgentMessages();
  } else {
    $("#agentMessages").innerHTML = `<div class="agent-empty"><strong>开始一段新对话</strong><span>点击“新对话”，或直接在下方输入你想做的事。</span></div>`;
  }
}

function renderConversations() {
  const activeConversation = state.conversations.find((conversation) => conversation.id === state.activeConversationId);
  $("#activeConversationTitle").textContent = activeConversation?.title || "新对话";
  $("#conversations").innerHTML = state.conversations.length ? state.conversations.map((conversation) => `
    <div class="conversation-row ${conversation.id === state.activeConversationId ? "active" : ""}">
      <button type="button" class="conversation-item ${conversation.id === state.activeConversationId ? "active" : ""}" data-conversation="${escapeHtml(conversation.id)}">
        <strong>${escapeHtml(conversation.title)}</strong><small>${escapeHtml(formatTime(conversation.updatedAt))}</small>
      </button>
      <button type="button" class="conversation-delete" data-delete-conversation="${escapeHtml(conversation.id)}" aria-label="删除对话：${escapeHtml(conversation.title)}">
        <span aria-hidden="true">×</span>
      </button>
    </div>
  `).join("") : `<p class="muted">点击“新对话”开始。</p>`;
}

function setConversationListOpen(open) {
  const expanded = window.matchMedia("(max-width: 640px)").matches && open;
  $("#conversationPanel").classList.toggle("mobile-open", expanded);
  $("#conversationToggle").setAttribute("aria-expanded", String(expanded));
}

function renderPendingDetail(detail) {
  const actionLabels = { create: "新增", update: "修改", delete: "删除" };
  const metadata = [detail.category, detail.location, detail.quantityText, detail.expiresOn ? `到期 ${detail.expiresOn}` : ""].filter(Boolean);
  return `<li><strong>${escapeHtml(actionLabels[detail.operation] || "变更")}「${escapeHtml(detail.name || "物品")}」</strong>
    ${metadata.length ? `<span>${metadata.map(escapeHtml).join(" · ")}</span>` : ""}
  </li>`;
}

function renderAgentEvent(event, seenPendingIds = new Set()) {
  if (event.pendingAction) {
    const pending = event.pendingAction;
    const pendingKey = pending.resolution ? pending.id : JSON.stringify(pending.actions || pending.summary);
    if (seenPendingIds.has(pendingKey)) return "";
    seenPendingIds.add(pendingKey);
    if (pending.resolution) {
      return `<div class="agent-result ${pending.resolution === "cancelled" ? "cancelled" : ""}">${pending.resolution === "confirmed" ? "操作已确认执行" : "操作已取消"}</div>`;
    }
    const details = pending.details || [];
    const onlyDeletes = details.length > 0 && details.every((detail) => detail.operation === "delete");
    const confirmationTitle = onlyDeletes ? `确认删除以下 ${details.length} 项物品？` : "确认执行以下变更？";
    return `<article class="pending-action" data-pending-card="${escapeHtml(pending.id)}">
      <strong>${escapeHtml(confirmationTitle)}</strong><span>${escapeHtml(pending.summary)}</span>
      ${details.length ? `<ul class="pending-details">${details.map(renderPendingDetail).join("")}</ul>` : ""}
      <small>确认后才会执行 · 有效期至 ${escapeHtml(formatTime(pending.expiresAt))}</small>
      <div><button type="button" class="quiet" data-agent-cancel="${escapeHtml(pending.id)}">取消</button><button type="button" class="primary" data-agent-confirm="${escapeHtml(pending.id)}">确认执行</button></div>
    </article>`;
  }
  if (event.executed) return `<div class="agent-result">已完成 ${event.executed.length} 项变更</div>`;
  return "";
}

function renderAgentReasoning(reasoning) {
  if (!reasoning) return "";
  return `<details class="agent-reasoning">
    <summary>
      <svg class="agent-reasoning-bulb" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18h6m-5 3h4M8.6 14.8A6.5 6.5 0 1 1 15.4 14.8c-.9.7-1.4 1.6-1.4 2.2h-4c0-.6-.5-1.5-1.4-2.2Z"/></svg>
      <span class="agent-reasoning-label">思考完成</span>
      <svg class="agent-reasoning-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>
    </summary>
    <div>${escapeHtml(reasoning).replaceAll("\n", "<br>")}</div>
  </details>`;
}

function renderAgentMessage(message, seenPendingIds = new Set()) {
  const events = message.metadata?.events || [];
  const content = message.content
    ? `<div class="agent-message-body ${message.role === "assistant" ? "agent-markdown" : "agent-plain"}">${message.role === "assistant" ? renderMarkdown(message.content) : escapeHtml(message.content).replaceAll("\n", "<br>")}</div>`
    : "";
  return `<article class="agent-message ${message.role}">
    ${message.role === "assistant" ? renderAgentReasoning(message.metadata?.reasoning) : ""}
    ${content}
    ${events.map((event) => renderAgentEvent(event, seenPendingIds)).join("")}
  </article>`;
}

function createStreamingAgentMessage(container) {
  const article = document.createElement("article");
  article.className = "agent-message assistant streaming";
  article.innerHTML = `<details class="agent-reasoning is-thinking hidden">
    <summary>
      <svg class="agent-reasoning-bulb" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18h6m-5 3h4M8.6 14.8A6.5 6.5 0 1 1 15.4 14.8c-.9.7-1.4 1.6-1.4 2.2h-4c0-.6-.5-1.5-1.4-2.2Z"/></svg>
      <span class="agent-reasoning-label">正在思考…</span>
      <svg class="agent-reasoning-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>
    </summary>
    <div></div>
  </details>
  <div class="agent-stream-status">正在思考…</div>
  <div class="agent-message-body agent-markdown hidden"></div>
  <div class="agent-stream-events"></div>`;
  container.append(article);
  const reasoning = article.querySelector(".agent-reasoning");
  const reasoningContent = reasoning.querySelector("div");
  const status = article.querySelector(".agent-stream-status");
  const content = article.querySelector(".agent-message-body");
  const events = article.querySelector(".agent-stream-events");
  let text = "";
  let reasoningText = "";

  function scroll() {
    container.scrollTop = container.scrollHeight;
  }

  return {
    article,
    handle(event) {
      if (event.type === "reasoning_delta") {
        reasoningText += event.delta || "";
        reasoning.classList.remove("hidden");
        reasoningContent.textContent = reasoningText;
      } else if (event.type === "text_delta") {
        text += event.delta || "";
        content.classList.remove("hidden");
        content.innerHTML = renderMarkdown(text);
        status.classList.add("hidden");
      } else if (event.type === "status") {
        status.textContent = event.label || "正在处理…";
        status.classList.remove("hidden");
      } else if (event.type === "tool_start") {
        status.textContent = `正在调用工具 · ${event.label || "处理物品"}`;
        status.classList.remove("hidden");
      } else if (event.type === "tool_end") {
        status.textContent = event.status === "error"
          ? `工具调用失败 · ${event.label || "处理物品"}`
          : event.status === "waiting_confirmation"
            ? `等待确认 · ${event.label || "处理物品"}`
            : `工具调用完成 · ${event.label || "处理物品"}`;
      } else if (event.type === "agent_event") {
        const markup = renderAgentEvent(event.event);
        if (markup) events.insertAdjacentHTML("beforeend", markup);
        if (event.event?.pendingAction) status.classList.add("hidden");
      } else if (event.type === "done" && event.result?.message) {
        article.outerHTML = renderAgentMessage(event.result.message);
      }
      scroll();
    }
  };
}

async function streamAgentMessage(container, content) {
  const streaming = createStreamingAgentMessage(container);
  let result = null;
  await apiStream("/api/agent/messages/stream", {
    method: "POST",
    body: JSON.stringify({ conversationId: state.activeConversationId, content })
  }, (event) => {
    if (event.type === "done") result = event.result;
    streaming.handle(event);
  });
  if (!result) throw new Error("Agent 流式响应意外中断");
  return result;
}

async function loadAgentMessages() {
  if (!state.activeConversationId) return;
  const result = await api(`/api/agent/conversations/${encodeURIComponent(state.activeConversationId)}/messages`);
  const seenPendingIds = new Set();
  $("#agentMessages").innerHTML = result.messages.length
    ? result.messages.map((message) => renderAgentMessage(message, seenPendingIds)).join("")
    : `<div class="agent-empty"><strong>直接说出你想做的事</strong><span>例如：“帮我添加一盒牛奶，7 月 20 日到期。”</span></div>`;
  $("#agentMessages").scrollTop = $("#agentMessages").scrollHeight;
}

async function loadAgent() {
  await loadConversations();
}

async function createConversation() {
  const conversation = await api("/api/agent/conversations", { method: "POST", body: JSON.stringify({ title: "新对话" }) });
  state.activeConversationId = conversation.id;
  await loadConversations();
  return conversation;
}

async function ensureQuickConversation() {
  const latest = state.conversations[0];
  const updatedAt = Date.parse(latest?.updatedAt || "");
  if (latest && Number.isFinite(updatedAt) && Date.now() - updatedAt <= QUICK_CONVERSATION_REUSE_MS) {
    state.activeConversationId = latest.id;
    return latest;
  }
  return createConversation();
}

function quickAgentEmptyMarkup() {
  return `<div class="agent-empty"><strong>按住右下角说话</strong><span>也可以在下方输入文字继续对话。</span></div>`;
}

async function loadQuickAgentMessages() {
  const container = $("#quickAgentMessages");
  if (!state.activeConversationId) {
    container.innerHTML = quickAgentEmptyMarkup();
    return;
  }
  const result = await api(`/api/agent/conversations/${encodeURIComponent(state.activeConversationId)}/messages`);
  const seenPendingIds = new Set();
  container.innerHTML = result.messages.length
    ? result.messages.map((message) => renderAgentMessage(message, seenPendingIds)).join("")
    : quickAgentEmptyMarkup();
  container.scrollTop = container.scrollHeight;
}

function openQuickAgent({ focus = true, loadMessages = true } = {}) {
  if (!state.user || state.view === "agent") return;
  $("#quickAgentDialog").classList.remove("hidden");
  if (loadMessages) loadQuickAgentMessages().catch((error) => toast(error.message));
  if (focus) {
    const textarea = $("#quickAgentForm").elements.content;
    if (!textarea.disabled) textarea.focus({ preventScroll: true });
  }
}

function closeQuickAgent() {
  $("#quickAgentDialog").classList.add("hidden");
}

function displayName(user) {
  return user?.displayName || user?.login || "用户";
}

function roleText(role) {
  return role === "admin" ? "管理员" : "成员";
}

function isAgentAvailable() {
  return state.agentMode === "personal" || (state.agentMode === "system" && Number(state.agentQuota?.remaining || 0) > 0);
}

function renderAccount(user) {
  return `
    <div class="account-line"><span>显示名</span><strong>${escapeHtml(displayName(user))}</strong></div>
    <div class="account-line"><span>账号</span><strong>${escapeHtml(user.login)}</strong></div>
    <div class="account-line"><span>Agent 输入额度</span><strong>${escapeHtml(user.agentQuota?.remaining ?? 0)} / ${escapeHtml(user.agentQuota?.limit ?? 0)} 次</strong></div>
    <div class="account-line"><span>注册时间</span><strong>${escapeHtml(formatDate(user.createdAt))}</strong></div>
  `;
}

function renderUser(user) {
  const isSelf = Number(user.id) === Number(state.user?.id);
  const isAdminTarget = user.role === "admin";
  const canDelete = state.canManageUsers
    && !isSelf
    && (!isAdminTarget || state.isSuperAdmin);
  return `<article class="user-card">
    <strong>${escapeHtml(displayName(user))}</strong>
    <small>${escapeHtml(user.login)}</small>
    <span class="role-pill ${user.role === "admin" ? "admin" : "member"}">${escapeHtml(roleText(user.role))}</span>
    ${user.isSuperAdmin ? `<span class="role-pill super-admin" title="最早创建的管理员，可以删除其他管理员">超级管理员</span>` : ""}
    ${isSelf ? `<span class="muted user-self-badge">当前账号</span>` : ""}
    <div class="user-meta">
      <span>${escapeHtml(user.foodCount ?? 0)} 项物品</span>
      <span>${escapeHtml(user.deviceCount ?? 0)} 台设备</span>
      <span>Agent 剩余 ${escapeHtml(user.agentQuota?.remaining ?? 0)} / ${escapeHtml(user.agentQuota?.limit ?? 0)} 次</span>
      <span>${escapeHtml(formatDate(user.createdAt))}</span>
    </div>
    ${state.canManageUsers ? `<form class="quota-form" data-user-quota="${user.id}">
      <label>总额度 <input name="limit" type="number" min="0" max="1000000" step="1" value="${escapeHtml(user.agentQuota?.limit ?? 100)}" required></label>
      <span>已用 ${escapeHtml(user.agentQuota?.used ?? 0)} 次</span>
      <button class="quiet" type="submit">保存额度</button>
    </form>` : ""}
    ${canDelete ? `<button type="button" class="delete" data-delete-user="${user.id}">删除账号</button>` : ""}
  </article>`;
}

function formatTime(value) {
  return new Date(value).toLocaleString("zh-CN", { hour12: false });
}

function formatDate(value) {
  if (!value) return "未知";
  return new Date(value).toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });
}

function renderPairingCode(result) {
  $("#pairingCodeText").textContent = result.code;
  $("#pairingCodeExpires").textContent = `有效期至 ${formatTime(result.expiresAt)}`;
  $("#pairingCodePanel").classList.remove("hidden");
}

const PREVIEW_PANEL_METADATA = {
  gdem075f52: { width: 800, height: 480, colorMode: "four-color", landscapeRows: 8, portraitRows: 9, frameBytes: "96 KB" },
  gdem075f53: { width: 800, height: 480, colorMode: "four-color", landscapeRows: 8, portraitRows: 9, frameBytes: "96 KB" },
  gdem0397f81: { width: 800, height: 480, colorMode: "four-color", landscapeRows: 8, portraitRows: 9, frameBytes: "96 KB" },
  gdey042z98: { width: 400, height: 300, colorMode: "tri-color", landscapeRows: 5, portraitRows: 7, frameBytes: "30 KB" },
  gdey075z08: { width: 800, height: 480, colorMode: "tri-color", landscapeRows: 8, portraitRows: 9, frameBytes: "96 KB" }
};

function previewPanelMetadata(panel) {
  return PREVIEW_PANEL_METADATA[panel] || PREVIEW_PANEL_METADATA.gdem075f52;
}

function refreshPreview() {
  const panel = $("#previewPanel").value;
  const orientation = $("#previewOrientation").value;
  const meta = previewPanelMetadata(panel);
  const isTriColor = meta.colorMode === "tri-color";
  const rowLimit = orientation === "portrait" ? meta.portraitRows : meta.landscapeRows;
  screenFrame.classList.toggle("portrait", orientation === "portrait");
  screenFrame.classList.toggle("landscape", orientation === "landscape");
  updatePreviewScale();
  window.requestAnimationFrame(updatePreviewScale);
  $("#previewEyebrow").textContent = isTriColor ? "三色电子纸" : "四色电子纸";
  $("#previewRowLimit").textContent = `${rowLimit} 项`;
  $("#previewRowLabel").textContent = `${orientation === "portrait" ? "竖屏" : "横屏"}展示上限`;
  $("#previewFrameBytes").textContent = meta.frameBytes;
  $("#previewFrameLabel").textContent = isTriColor ? "三色双平面协议" : "四色原生帧协议";
  $("#previewDescription").textContent = isTriColor
    ? "已过期和三天内到期都使用红色；临期项目同时保留粗体和下划线，便于区分。内容改变后，设备下次唤醒时刷新画面。"
    : "红色表示已过期，黄色表示三天内到期。内容改变后，设备下次唤醒时刷新画面。";
  screenPreview.src = `/api/display/preview?panel=${encodeURIComponent(panel)}&orientation=${encodeURIComponent(orientation)}&t=${Date.now()}`;
}

function updatePreviewScale() {
  const panel = $("#previewPanel").value;
  const orientation = $("#previewOrientation").value;
  const meta = previewPanelMetadata(panel);
  const panelSize = { width: meta.width, height: meta.height };
  const native = orientation === "portrait"
    ? { width: panelSize.height, height: panelSize.width }
    : panelSize;
  const container = screenFrame.parentElement;
  if (!container || container.clientWidth < 50) {
    window.requestAnimationFrame(updatePreviewScale);
    return;
  }
  const containerStyle = getComputedStyle(container);
  const screenStyle = getComputedStyle(screenFrame);
  const containerPaddingX = parseFloat(containerStyle.paddingLeft) + parseFloat(containerStyle.paddingRight);
  const screenPaddingX = parseFloat(screenStyle.paddingLeft) + parseFloat(screenStyle.paddingRight);
  const availableWidth = Math.max(1, container.clientWidth - containerPaddingX - screenPaddingX);
  const scale = Math.min(1, availableWidth / native.width);
  screenFrame.style.setProperty("--screen-native-width", `${native.width}px`);
  screenFrame.style.setProperty("--screen-native-height", `${native.height}px`);
  screenFrame.style.setProperty("--screen-scaled-width", `${Math.round(native.width * scale)}px`);
  screenFrame.style.setProperty("--screen-scaled-height", `${Math.round(native.height * scale)}px`);
  screenFrame.style.setProperty("--screen-scale", scale.toFixed(4));
}

function editFood(id, trigger) {
  const item = state.foods.find((food) => food.id === id);
  if (!item) return;
  openFoodEditor(item, trigger);
}

function formPayload(form) {
  const data = new FormData(form);
  return {
    name: data.get("name"),
    category: data.get("category"),
    quantityText: data.get("quantityText"),
    location: data.get("location"),
    expiresOn: expiryMode === "direct" ? data.get("expiresOn") || null : null,
    startDate: expiryMode === "calculated" ? data.get("startDate") || null : null,
    shelfLifeDays: expiryMode === "calculated" ? data.get("shelfLifeDays") || null : null
  };
}

document.addEventListener("click", (event) => {
  const loadMoreActivities = event.target.closest("[data-load-activities]");
  if (loadMoreActivities) {
    loadMoreActivities.disabled = true;
    loadActivities({ append: true }).catch((error) => {
      loadMoreActivities.disabled = false;
      toast(error.message);
    });
    return;
  }
  const fullscreen = event.target.closest("#displayFullscreen");
  if (fullscreen) {
    if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    else document.documentElement.requestFullscreen?.().catch(() => toast("当前浏览器无法进入全屏"));
    return;
  }
  const newFood = event.target.closest("[data-new-food]");
  if (newFood) {
    openFoodEditor(null, newFood);
    return;
  }
  const link = event.target.closest("[data-view-target]");
  if (!link) return;
  if (link.dataset.displayExit !== undefined && document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
  setView(link.dataset.viewTarget);
  if (link.dataset.deviceSection === "preview") {
    window.requestAnimationFrame(() => $("#devicePreviewSection").scrollIntoView({ behavior: "smooth", block: "start" }));
  }
  if (link.dataset.electricitySection === "settings") {
    window.requestAnimationFrame(() => $("#electricitySettingsCard").scrollIntoView({ behavior: "smooth", block: "start" }));
  }
});

document.addEventListener("fullscreenchange", () => {
  syncFullscreenButton();
});

document.addEventListener("visibilitychange", () => {
  if (state.view === "display" && document.visibilityState === "visible") requestDisplayWakeLock();
});

window.addEventListener("hashchange", () => {
  if (state.user) setView(location.hash.slice(1), { updateHash: false });
});

document.querySelectorAll("[data-auth-mode]").forEach((button) => {
  button.addEventListener("click", () => setAuthMode(button.dataset.authMode));
});

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const data = new FormData(event.target);
    const user = await api("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ login: data.get("login"), password: data.get("password") })
    });
    await enterWorkspace(user);
  } catch (error) {
    toast(error.message);
  }
});

registerForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const data = new FormData(event.target);
    const user = await api("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({
        username: data.get("username"),
        inviteCode: data.get("inviteCode"),
        displayName: data.get("displayName"),
        password: data.get("password")
      })
    });
    event.target.reset();
    await enterWorkspace(user);
    toast("账号已创建");
  } catch (error) {
    toast(error.message);
  }
});

$("#logout").addEventListener("click", async () => {
  await api("/api/auth/logout", { method: "POST", body: "{}" });
  location.hash = "";
  location.reload();
});

foodForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!validateFoodForm()) return;
  const editing = Boolean(state.editingId);
  foodEditor.save.disabled = true;
  try {
    const url = state.editingId ? `/api/foods/${state.editingId}` : "/api/foods";
    await api(url, { method: state.editingId ? "PATCH" : "POST", body: JSON.stringify(formPayload(foodForm)) });
    await Promise.all([loadFoods(), loadActivities()]);
    await requestFoodEditorClose({ force: true });
    toast(editing ? "物品信息已更新" : "物品已添加");
  } catch (error) {
    toast(`保存失败：${error.message}`);
  } finally {
    foodEditor.save.disabled = false;
  }
});

foodEditor.close.addEventListener("click", () => requestFoodEditorClose());
foodEditor.cancel.addEventListener("click", () => requestFoodEditorClose());
foodEditor.overlay.addEventListener("click", (event) => {
  if (event.target === foodEditor.overlay) requestFoodEditorClose();
});
$("#categoryTrigger").addEventListener("click", toggleCategoryPicker);
$("#categoryPicker").addEventListener("click", (event) => {
  const option = event.target.closest("[data-category]");
  if (!option) return;
  setCategory(option.dataset.category);
  closeCategoryPicker();
  $("#categoryTrigger").focus({ preventScroll: true });
});
document.querySelectorAll("[data-expiry-mode]").forEach((button) => {
  button.addEventListener("click", () => setExpiryMode(button.dataset.expiryMode));
});
document.querySelectorAll("[data-date-offset]").forEach((button) => {
  button.addEventListener("click", () => {
    setDateValue("expiresOn", offsetDateKey(currentDateKey(), Number(button.dataset.dateOffset)));
    closeCalendar();
  });
});
document.querySelectorAll("[data-shelf-life]").forEach((button) => {
  button.addEventListener("click", () => {
    foodForm.elements.shelfLifeDays.value = button.dataset.shelfLife;
    clearFieldError("shelfLifeDays");
    updateShelfLifePresets();
    updateCalculatedExpiry();
  });
});
document.querySelectorAll("[data-date-target]").forEach((button) => {
  button.addEventListener("click", () => {
    if (activeCalendarTarget === button.dataset.dateTarget && !$("#foodCalendar").classList.contains("hidden")) closeCalendar();
    else openCalendar(button.dataset.dateTarget);
  });
});
$("#calendarPrevious").addEventListener("click", () => {
  calendarCursor = new Date(calendarCursor.getFullYear(), calendarCursor.getMonth() - 1, 1, 12);
  renderCalendar();
});
$("#calendarNext").addEventListener("click", () => {
  calendarCursor = new Date(calendarCursor.getFullYear(), calendarCursor.getMonth() + 1, 1, 12);
  renderCalendar();
});
$("#calendarGrid").addEventListener("click", (event) => {
  const day = event.target.closest("[data-calendar-date]");
  if (!day || !activeCalendarTarget) return;
  setDateValue(activeCalendarTarget, day.dataset.calendarDate);
  closeCalendar();
});
foodForm.elements.name.addEventListener("input", () => clearFieldError("name"));
foodForm.elements.shelfLifeDays.addEventListener("input", () => {
  clearFieldError("shelfLifeDays");
  updateShelfLifePresets();
  updateCalculatedExpiry();
});
$("#refreshPreview").addEventListener("click", refreshPreview);
$("#previewOrientation").addEventListener("change", refreshPreview);
$("#previewPanel").addEventListener("change", refreshPreview);
window.addEventListener("resize", () => {
  if (state.view === "devices") updatePreviewScale();
});
if ("ResizeObserver" in window) {
  new ResizeObserver(() => {
    if (state.view === "devices") updatePreviewScale();
  }).observe(screenFrame);
}

$("#foods").addEventListener("click", async (event) => {
  const expand = event.target.closest("[data-food-expand]");
  if (expand) {
    const id = Number(expand.dataset.foodExpand);
    state.foodList.expandedId = state.foodList.expandedId === id ? null : id;
    renderFoodList();
    return;
  }
  const edit = event.target.closest("[data-edit]");
  if (edit) {
    editFood(Number(edit.dataset.edit), edit);
    return;
  }
  const remove = event.target.closest("[data-delete]");
  if (remove) {
    const item = state.foods.find((food) => food.id === Number(remove.dataset.delete));
    const confirmed = await confirmDialog({
      eyebrow: "删除物品",
      title: "确定删除该物品吗？",
      body: item
        ? `${item.name} 将从家庭记录中移除，墨水屏下次刷新时也会同步更新。`
        : "删除后将无法在列表中继续显示。",
      confirmText: "删除",
      tone: "danger"
    });
    if (!confirmed) return;
    try {
      await api(`/api/foods/${remove.dataset.delete}`, { method: "DELETE" });
      await Promise.all([loadFoods(), loadActivities()]);
      toast("物品已删除");
    } catch (error) {
      toast(error.message);
    }
  }
});

$("#displayFoods").addEventListener("click", async (event) => {
  const handle = event.target.closest("[data-display-handle]");
  if (!handle) return;

  const item = state.foods.find((food) => food.id === Number(handle.dataset.displayHandle));
  const confirmed = await confirmDialog({
    eyebrow: "快速处理",
    title: item ? `确认已处理“${item.name}”？` : "确认已处理该物品？",
    body: "确认后将从当前记录移除，墨水屏下次刷新时也会同步更新。",
    confirmText: "确认处理",
    tone: "danger"
  });
  if (!confirmed) return;

  try {
    await api(`/api/foods/${handle.dataset.displayHandle}`, { method: "DELETE" });
    await Promise.all([loadFoods(), loadActivities()]);
    toast(item ? `${item.name} 已处理` : "物品已处理");
  } catch (error) {
    toast(error.message);
  }
});

$("#foods").addEventListener("change", (event) => {
  const checkbox = event.target.closest("[data-food-select]");
  if (!checkbox) return;
  const id = Number(checkbox.dataset.foodSelect);
  if (checkbox.checked) state.foodList.selectedIds.add(id);
  else state.foodList.selectedIds.delete(id);
  renderFoodList();
});

document.querySelectorAll(".food-filter-trigger").forEach((trigger) => {
  trigger.addEventListener("click", (event) => {
    event.stopPropagation();
    toggleFoodListMenu(trigger.closest("[data-food-menu]").dataset.foodMenu);
  });
});

$("#foodSearch").addEventListener("input", (event) => {
  state.foodList.query = event.target.value;
  state.foodList.expandedId = null;
  renderFoodList();
});

$("#foodLocationFilter").addEventListener("change", (event) => {
  state.foodList.location = event.target.value;
  state.foodList.expandedId = null;
  renderFoodList();
});

$(".food-list-tools").addEventListener("click", (event) => {
  const option = event.target.closest("[data-food-list-value]");
  if (!option) return;
  event.stopPropagation();
  const type = option.dataset.foodListType;
  if (type === "status") state.foodList.filter = option.dataset.foodListValue;
  if (type === "sort") state.foodList.sort = option.dataset.foodListValue;
  state.foodList.expandedId = null;
  closeFoodListMenus();
  renderFoodList();
  $(`[data-food-menu="${type}"] .food-filter-trigger`).focus({ preventScroll: true });
});

$(".food-list-tools").addEventListener("keydown", (event) => {
  const option = event.target.closest("[data-food-list-value]");
  if (event.key === "Escape") {
    closeFoodListMenus({ restoreFocus: true });
    return;
  }
  if (!option || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  const options = [...option.closest(".food-filter-menu").querySelectorAll("[data-food-list-value]")];
  const index = options.indexOf(option);
  const target = event.key === "Home" ? options[0]
    : event.key === "End" ? options.at(-1)
      : options[(index + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length];
  target.focus({ preventScroll: true });
});

document.addEventListener("click", (event) => {
  if (!event.target.closest(".food-list-menu")) closeFoodListMenus();
});

$("#foodManageToggle").addEventListener("click", () => setFoodManagement(!state.foodList.managing));
$("#foodBatchDate").addEventListener("click", openBatchFoodDate);
$("#foodBatchDelete").addEventListener("click", async () => {
  try {
    await deleteSelectedFoods();
  } catch (error) {
    toast(error.message);
  }
});
batchFoodDate.cancel.addEventListener("click", closeBatchFoodDate);
batchFoodDate.save.addEventListener("click", updateSelectedFoodExpiry);
batchFoodDate.overlay.addEventListener("click", (event) => {
  if (event.target === batchFoodDate.overlay) closeBatchFoodDate();
});

$("#generatePairingCode").addEventListener("click", async () => {
  try {
    const result = await api("/api/devices/pairing-codes", { method: "POST", body: "{}" });
    renderPairingCode(result);
    toast("配对码已生成");
  } catch (error) {
    toast(error.message);
  }
});

$("#devices").addEventListener("click", async (event) => {
  const remove = event.target.closest("[data-device-remove]");
  if (remove) {
    const target = state.devices.find((device) => device.id === Number(remove.dataset.deviceRemove));
    if (!target) return;
    const password = await confirmDialog({
      title: `删除 ${target.serial}？`,
      body: "设备会立即失去访问权限；之后在设备配网页填新的配对码即可重新加入。这是危险操作，请输入当前账号密码确认。",
      confirmText: "删除",
      tone: "danger",
      needsPassword: true
    });
    if (!password) return;
    try {
      await api(`/api/devices/${target.id}`, {
        method: "DELETE",
        body: JSON.stringify({ password })
      });
      toast("设备已删除");
      await loadDevices();
    } catch (error) {
      toast(error.message || "删除失败");
    }
    return;
  }
  const toggle = event.target.closest("[data-device-schedule]");
  if (!toggle) return;
  const form = document.querySelector(`[data-device-schedule-form="${toggle.dataset.deviceSchedule}"]`);
  if (!form) return;
  form.classList.toggle("hidden");
  if (!form.classList.contains("hidden")) syncDeviceScheduleForm(form);
});

$("#devices").addEventListener("change", (event) => {
  const form = event.target.closest("[data-device-schedule-form]");
  if (!form) return;
  if (event.target.name === "busyStart" || event.target.name === "busyEnd") {
    syncDeviceScheduleForm(form);
  }
});

$("#devices").addEventListener("submit", (event) => {
  const scheduleForm = event.target.closest("[data-device-schedule-form]");
  if (scheduleForm) {
    event.preventDefault();
    saveDeviceSchedule(scheduleForm);
    return;
  }
  const intervalForm = event.target.closest("[data-device-interval-form]");
  if (intervalForm) {
    event.preventDefault();
    saveDeviceInterval(intervalForm);
  }
});

$("#createHouseholdInvite").addEventListener("click", async () => {
  try {
    const result = await api("/api/household/invites", { method: "POST", body: "{}" });
    state.householdInvite = result;
    $("#householdInviteCode").textContent = result.code;
    $("#householdInviteExpires").textContent = `有效期至 ${formatTime(result.expiresAt)}，使用一次后失效`;
    $("#householdInvitePanel").classList.remove("hidden");
    toast("家庭邀请已生成");
  } catch (error) {
    toast(error.message);
  }
});

$("#copyHouseholdInvite").addEventListener("click", async () => {
  if (!state.householdInvite?.inviteUrl) return;
  try {
    await navigator.clipboard.writeText(state.householdInvite.inviteUrl);
    toast("邀请链接已复制");
  } catch {
    toast(`复制失败，请分享邀请码 ${state.householdInvite.code}`);
  }
});

$("#generateMemberInvite").addEventListener("click", () => generateRegistrationInvite("member"));
$("#generateAdminInvite").addEventListener("click", () => generateRegistrationInvite("admin"));
$("#copyRegistrationInvite").addEventListener("click", async () => {
  const code = $("#copyRegistrationInvite").dataset.copyCode;
  if (!code) return;
  try {
    await navigator.clipboard.writeText(code);
    toast("邀请码已复制");
  } catch {
    toast(`复制失败，请手动复制 ${code}`);
  }
});

$("#registrationInvites").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-revoke-registration-invite]");
  if (!button) return;
  const confirmed = await confirmDialog({
    eyebrow: "注册邀请码",
    title: "撤销这个注册邀请码？",
    body: "撤销后该邀请码立即失效，无法再用于注册。",
    confirmText: "撤销",
    tone: "danger"
  });
  if (!confirmed) return;
  try {
    await api(`/api/registration-invites/${button.dataset.revokeRegistrationInvite}`, { method: "DELETE" });
    toast("邀请码已撤销");
    await loadRegistrationInvites();
  } catch (error) {
    toast(error.message);
  }
});

$("#householdMembers").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-remove-household-member]");
  if (!button) return;
  const member = state.household?.members.find((item) => item.id === Number(button.dataset.removeHouseholdMember));
  const confirmed = await confirmDialog({
    eyebrow: "家庭成员",
    title: `移除“${member?.displayName || "该成员"}”？`,
    body: "移除后，对方将立即失去这个家庭的物品、设备和屏幕访问权限，并获得一个新的空家庭。",
    confirmText: "移除",
    tone: "danger"
  });
  if (!confirmed) return;
  try {
    await api(`/api/household/members/${button.dataset.removeHouseholdMember}`, { method: "DELETE" });
    await Promise.all([loadHousehold(), loadActivities()]);
    toast("家庭成员已移除");
  } catch (error) {
    toast(error.message);
  }
});

$("#leaveHousehold").addEventListener("click", async () => {
  const confirmed = await confirmDialog({
    eyebrow: "退出家庭",
    title: `退出“${state.household?.household.name || "当前家庭"}”？`,
    body: "退出后你将无法访问当前家庭的物品、设备和屏幕内容，系统会为你创建一个新的空家庭。",
    confirmText: "退出",
    tone: "danger"
  });
  if (!confirmed) return;
  try {
    await api("/api/household/leave", { method: "POST", body: "{}" });
    state.householdInvite = null;
    $("#householdInvitePanel").classList.add("hidden");
    await Promise.all([loadHousehold(), loadFoods(), loadActivities(), loadDevices(), loadUsers()]);
    toast("已退出家庭");
  } catch (error) {
    toast(error.message);
  }
});

$("#tokenForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.target.querySelector("button");
  button.disabled = true;
  try {
    const data = new FormData(event.target);
    const result = await api("/api/access-tokens", { method: "POST", body: JSON.stringify({ name: data.get("name") }) });
    $("#newTokenValue").textContent = result.token;
    $("#agentSetupPrompt").textContent = agentSetupPrompt(result.token);
    $("#newTokenPanel").classList.remove("hidden");
    event.target.reset();
    await loadTokens();
    toast("访问令牌已生成");
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
});

$("#aiSettingsForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.target.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const data = new FormData(event.target);
    await api("/api/agent/settings", {
      method: "PUT",
      body: JSON.stringify({
        openaiApiKey: data.get("openaiApiKey"),
        openaiModel: data.get("openaiModel"),
        openaiBaseUrl: data.get("openaiBaseUrl")
      })
    });
    await Promise.all([loadAiSettings(), loadConversations()]);
    toast("个人模型配置已保存");
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
});

$("#useDeepSeekPreset").addEventListener("click", () => {
  const form = $("#aiSettingsForm");
  form.elements.openaiModel.value = "deepseek-v4-flash";
  form.elements.openaiBaseUrl.value = "https://api.deepseek.com";
  form.elements.openaiApiKey.focus();
  toast("已填入 DeepSeek 参数，请粘贴 API Key");
});

$("#clearAiSettings").addEventListener("click", async () => {
  const confirmed = await confirmDialog({
    title: "改用系统 Agent？",
    body: "你的个人 API Key 和模型配置会被清除；历史对话不会删除。之后将使用系统 Agent 和个人系统额度。",
    confirmText: "改用系统配置"
  });
  if (!confirmed) return;
  try {
    await api("/api/agent/settings", { method: "DELETE" });
    await Promise.all([loadAiSettings(), loadConversations()]);
    toast("已改用系统 Agent");
  } catch (error) {
    toast(error.message);
  }
});

$("#systemAiSettingsForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.target.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const data = new FormData(event.target);
    await api("/api/admin/agent/settings", {
      method: "PUT",
      body: JSON.stringify({
        openaiApiKey: data.get("openaiApiKey"),
        openaiModel: data.get("openaiModel"),
        openaiBaseUrl: data.get("openaiBaseUrl")
      })
    });
    await Promise.all([loadAiSettings(), loadConversations()]);
    toast("系统 Agent 配置已保存");
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
});

$("#clearSystemAiSettings").addEventListener("click", async () => {
  const confirmed = await confirmDialog({
    title: "清除系统 Agent？",
    body: "清除后，未设置个人 API Key 的用户将无法使用 Agent；个人配置和历史对话不会删除。",
    confirmText: "清除系统配置",
    tone: "danger"
  });
  if (!confirmed) return;
  try {
    await api("/api/admin/agent/settings", { method: "DELETE" });
    await Promise.all([loadAiSettings(), loadConversations()]);
    toast("系统 Agent 配置已清除");
  } catch (error) {
    toast(error.message);
  }
});

$("#electricitySettingsForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.target.querySelector('button[type="submit"]');
  button.disabled = true;
  state.electricityBusy = true;
  try {
    const data = new FormData(event.target);
    const result = await api("/api/electricity/settings", {
      method: "PUT",
      body: JSON.stringify({
        phone: data.get("phone"),
        password: data.get("password"),
        months: Number(data.get("months")),
        pricing: {
          mode: data.get("pricingMode"),
          flatPrice: data.get("flatPrice"),
          tou: {
            peak: data.get("touPeakPrice"),
            flat: data.get("touFlatPrice"),
            valley: data.get("touValleyPrice")
          },
          annual: {
            tier1: data.get("annualLimit1"),
            tier2: data.get("annualLimit2")
          },
          tiers: [
            {
              limit: data.get("tier1Limit"),
              single: data.get("tier1SinglePrice"),
              peak: data.get("tier1PeakPrice"),
              flat: data.get("tier1FlatPrice"),
              valley: data.get("tier1ValleyPrice")
            },
            {
              limit: data.get("tier2Limit"),
              single: data.get("tier2SinglePrice"),
              peak: data.get("tier2PeakPrice"),
              flat: data.get("tier2FlatPrice"),
              valley: data.get("tier2ValleyPrice")
            },
            {
              limit: null,
              single: data.get("tier3SinglePrice"),
              peak: data.get("tier3PeakPrice"),
              flat: data.get("tier3FlatPrice"),
              valley: data.get("tier3ValleyPrice")
            }
          ]
        }
      })
    });
    state.electricity = result;
    state.electricityLoginId = result.loginId || null;
    const accounts = result.data?.accounts || [];
    if (!accounts.some((account) => account.id === state.electricityAccountId)) {
      state.electricityAccountId = accounts[0]?.id || null;
    }
    event.target.elements.password.value = "";
    renderElectricityOverview();
    renderElectricitySettings();
    toast(result.status === "sms_required"
      ? "已保存配置并发送短信验证码"
      : result.status === "ok" ? "家庭用电已连接" : (result.error || "配置已保存，但取数失败"));
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
    state.electricityBusy = false;
  }
});

$("#electricityVerifyForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.target.querySelector('button[type="submit"]');
  const code = event.target.elements.code.value.trim();
  if (!/^\d{6}$/.test(code)) {
    toast("请输入 6 位短信验证码");
    return;
  }
  if (!state.electricityLoginId) {
    toast("请先点击“保存并连接”重新发送验证码");
    return;
  }
  button.disabled = true;
  state.electricityBusy = true;
  try {
    const result = await api("/api/electricity/verify", {
      method: "POST",
      body: JSON.stringify({ loginId: state.electricityLoginId, code })
    });
    state.electricity = result;
    state.electricityLoginId = null;
    const accounts = result.data?.accounts || [];
    if (!accounts.some((account) => account.id === state.electricityAccountId)) {
      state.electricityAccountId = accounts[0]?.id || null;
    }
    event.target.reset();
    renderElectricityOverview();
    renderElectricitySettings();
    toast(result.status === "ok" ? "验证成功，已更新用电数据" : (result.error || "验证完成"));
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
    state.electricityBusy = false;
  }
});

$("#electricitySettingsForm").addEventListener("change", (event) => {
  if (event.target.name === "pricingMode") updateElectricityPricingVisibility();
});

$("#electricitySettingsForm").addEventListener("input", (event) => {
  const form = event.target.form;
  if (!form) return;
  if (event.target.name === "annualLimit1") {
    const annual = Number(event.target.value);
    if (Number.isFinite(annual) && annual > 0) {
      form.elements.tier1Limit.value = Math.max(1, Math.round(annual / 12));
    }
  } else if (event.target.name === "annualLimit2") {
    const annual = Number(event.target.value);
    const tier1 = Math.max(1, Number(form.elements.tier1Limit.value) || 180);
    if (Number.isFinite(annual) && annual > 0) {
      form.elements.tier2Limit.value = Math.max(tier1 + 1, Math.round(annual / 12));
    }
  } else if (event.target.name === "tier1Limit") {
    const monthly = Number(event.target.value);
    if (Number.isFinite(monthly) && monthly > 0) {
      form.elements.annualLimit1.value = Math.round(monthly * 12);
    }
  } else if (event.target.name === "tier2Limit") {
    const monthly = Number(event.target.value);
    if (Number.isFinite(monthly) && monthly > 0) {
      form.elements.annualLimit2.value = Math.round(monthly * 12);
    }
  }
});

$("#refreshElectricity").addEventListener("click", () => refreshElectricity());

$("#clearElectricitySettings").addEventListener("click", async () => {
  const confirmed = await confirmDialog({
    title: "移除家庭用电配置？",
    body: "将删除本机保存的网上国网账号与最近一次用电快照，概览页不再显示用电卡片。不会影响国家电网账号本身。",
    confirmText: "移除配置",
    tone: "danger"
  });
  if (!confirmed) return;
  try {
    await api("/api/electricity/settings", { method: "DELETE" });
    state.electricity = null;
    state.electricityLoginId = null;
    state.electricityAccountId = null;
    await loadElectricity();
    toast("已移除家庭用电配置");
  } catch (error) {
    toast(error.message);
  }
});

$("#pushSettingsForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.target.querySelector('button[type="submit"]');
  button.disabled = true;
  state.pushBusy = true;
  try {
    const data = new FormData(event.target);
    state.pushSettings = await api("/api/push/settings", {
      method: "PUT",
      body: JSON.stringify({ pushUrl: data.get("pushUrl"), pushToken: data.get("pushToken") })
    });
    hidePushTestResult();
    renderPushSettings();
    toast("推送配置已保存，可点击“发送测试消息”验证");
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
    state.pushBusy = false;
  }
});

$("#testPushSettings").addEventListener("click", async () => {
  const button = $("#testPushSettings");
  button.disabled = true;
  try {
    const result = await api("/api/push/test", { method: "POST", body: "{}" });
    showPushTestResult(result.ok, result.message, result);
    toast(result.ok ? "测试消息已发送，请到 MagicPush 配置的渠道查收" : result.message);
  } catch (error) {
    showPushTestResult(false, error.message, null);
    toast(error.message);
  } finally {
    button.disabled = !state.pushSettings?.configured;
  }
});

$("#clearPushSettings").addEventListener("click", async () => {
  const confirmed = await confirmDialog({
    title: "移除推送配置？",
    body: "将删除本机保存的 MagicPush 推送地址与令牌，之后需要推送的家庭消息不会再推送给本账号。",
    confirmText: "移除配置",
    tone: "danger"
  });
  if (!confirmed) return;
  try {
    await api("/api/push/settings", { method: "DELETE" });
    state.pushSettings = { configured: false, pushUrl: "", tokenHint: "" };
    hidePushTestResult();
    renderPushSettings();
    toast("已移除推送配置");
  } catch (error) {
    toast(error.message);
  }
});

document.addEventListener("click", (event) => {
  const refresh = event.target.closest("[data-electricity-refresh]");
  if (!refresh) return;
  event.preventDefault();
  refreshElectricity();
});

document.addEventListener("change", (event) => {
  const select = event.target.closest("[data-electricity-account]");
  if (!select) return;
  state.electricityAccountId = select.value;
  renderElectricityOverview();
});

$("#displayNameForm").addEventListener("submit", saveDisplayName);

$("#users").addEventListener("submit", async (event) => {
  const form = event.target.closest("[data-user-quota]");
  if (!form) return;
  event.preventDefault();
  const button = form.querySelector("button");
  button.disabled = true;
  try {
    const data = new FormData(form);
    await api(`/api/users/${encodeURIComponent(form.dataset.userQuota)}/agent-quota`, {
      method: "PATCH",
      body: JSON.stringify({ limit: Number(data.get("limit")) })
    });
    await Promise.all([loadUsers(), loadConversations()]);
    toast("Agent 额度已更新");
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
});

$("#users").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-delete-user]");
  if (!button) return;
  const target = state.users.find((item) => String(item.id) === button.dataset.deleteUser);
  const isAdminTarget = target?.role === "admin";
  const password = await confirmDialog({
    eyebrow: isAdminTarget ? "删除管理员" : "删除账号",
    title: `删除账号「${target?.displayName || target?.login || ""}」？`,
    body: isAdminTarget
      ? "该管理员账号及其家庭内的所有成员、物品、设备和训练数据都会被一并删除。这是危险操作，请输入当前账号密码确认。"
      : "账号、其会话、健身与 Agent 数据会一并删除；如果该账号的家庭只剩他一人，家庭里的物品也会被删除。这是危险操作，请输入当前账号密码确认。",
    confirmText: isAdminTarget ? "删除管理员及其家庭" : "删除账号",
    tone: "danger",
    needsPassword: true
  });
  if (!password) return;
  try {
    await api(`/api/users/${button.dataset.deleteUser}`, {
      method: "DELETE",
      body: JSON.stringify({ password })
    });
    toast(isAdminTarget ? "管理员及其家庭已删除" : "账号已删除");
    await Promise.all([loadUsers(), loadActivities()]);
  } catch (error) {
    toast(error.message);
  }
});

$("#copyToken").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("#newTokenValue").textContent);
    toast("令牌已复制");
  } catch {
    toast("复制失败，请手动选择令牌");
  }
});

$("#copyAgentSetup").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("#agentSetupPrompt").textContent);
    toast("Agent 配置指令已复制");
  } catch {
    toast("复制失败，请手动选择配置指令");
  }
});

$("#accessTokens").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-revoke-token]");
  if (!button) return;
  const confirmed = await confirmDialog({ title: "撤销访问令牌？", body: "使用该令牌的 Agent 将立即无法访问物品。", confirmText: "撤销", tone: "danger" });
  if (!confirmed) return;
  try {
    await api(`/api/access-tokens/${button.dataset.revokeToken}`, { method: "DELETE" });
    await loadTokens();
    toast("令牌已撤销");
  } catch (error) {
    toast(error.message);
  }
});

$("#newConversation").addEventListener("click", () => {
  setConversationListOpen(false);
  createConversation().catch((error) => toast(error.message));
});

$("#conversationToggle").addEventListener("click", () => {
  setConversationListOpen($("#conversationToggle").getAttribute("aria-expanded") !== "true");
});

$("#conversations").addEventListener("click", async (event) => {
  const remove = event.target.closest("[data-delete-conversation]");
  if (remove) {
    const conversation = state.conversations.find((item) => item.id === remove.dataset.deleteConversation);
    const confirmed = await confirmDialog({
      eyebrow: "删除历史对话",
      title: `删除“${conversation?.title || "这段对话"}”？`,
      body: "对话消息和未完成的确认操作都会一并删除，且无法恢复。",
      confirmText: "删除",
      tone: "danger"
    });
    if (!confirmed) return;
    try {
      await api(`/api/agent/conversations/${encodeURIComponent(remove.dataset.deleteConversation)}`, { method: "DELETE" });
      if (state.activeConversationId === remove.dataset.deleteConversation) state.activeConversationId = null;
      await loadConversations();
      setConversationListOpen(false);
      toast("对话已删除");
    } catch (error) {
      toast(error.message);
    }
    return;
  }
  const button = event.target.closest("[data-conversation]");
  if (!button) return;
  state.activeConversationId = button.dataset.conversation;
  renderConversations();
  setConversationListOpen(false);
  await loadAgentMessages();
});

$("#agentMessages").addEventListener("click", () => setConversationListOpen(false));
window.addEventListener("resize", () => {
  if (!window.matchMedia("(max-width: 640px)").matches) setConversationListOpen(false);
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible" || state.view !== "display") return;
  refreshPresentationFoods();
  requestDisplayWakeLock();
});
window.addEventListener("online", () => refreshPresentationFoods());
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    setConversationListOpen(false);
    closeQuickAgent();
  }
});

$("#agentForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const textarea = event.target.elements.content;
  const content = textarea.value.trim();
  if (!content) return;
  if (!state.activeConversationId) await createConversation();
  const button = event.target.querySelector('[type="submit"]');
  const voiceButton = event.target.querySelector("[data-voice-input]");
  textarea.disabled = true;
  button.disabled = true;
  if (voiceButton) updateVoiceButtonAvailability(event.target);
  textarea.value = "";
  resizeAgentTextarea(textarea);
  $("#agentMessages").insertAdjacentHTML("beforeend", renderAgentMessage({ role: "user", content, metadata: null }));
  $("#agentMessages").scrollTop = $("#agentMessages").scrollHeight;
  try {
    await streamAgentMessage($("#agentMessages"), content);
    await Promise.all([loadConversations(), loadFoods(), loadActivities()]);
  } catch (error) {
    $("#agentMessages .agent-message.streaming:last-of-type")?.remove();
    textarea.value = content;
    resizeAgentTextarea(textarea);
    toast(`发送失败，输入内容已保留：${agentSendErrorMessage(error)}`);
  } finally {
    textarea.disabled = !isAgentAvailable();
    button.disabled = !isAgentAvailable();
    if (voiceButton) updateVoiceButtonAvailability(event.target);
    textarea.focus();
  }
});

$("#quickAgentForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const textarea = event.target.elements.content;
  const content = textarea.value.trim();
  if (!content) return;
  openQuickAgent({ focus: false, loadMessages: false });
  const messages = $("#quickAgentMessages");
  messages.querySelector(".agent-empty")?.remove();
  messages.querySelector(".agent-message.streaming")?.remove();
  messages.insertAdjacentHTML("beforeend", renderAgentMessage({ role: "user", content, metadata: null }));
  messages.scrollTop = messages.scrollHeight;
  await ensureQuickConversation();
  const button = event.target.querySelector('[type="submit"]');
  const voiceButton = event.target.querySelector("[data-voice-input]");
  textarea.disabled = true;
  button.disabled = true;
  if (voiceButton) updateVoiceButtonAvailability(event.target);
  try {
    await streamAgentMessage(messages, content);
    textarea.value = "";
    resizeAgentTextarea(textarea);
    await Promise.all([loadConversations(), loadFoods(), loadActivities()]);
    await loadQuickAgentMessages();
  } catch (error) {
    messages.querySelector(".agent-message.streaming")?.remove();
    textarea.value = content;
    resizeAgentTextarea(textarea);
    const errorMessage = agentSendErrorMessage(error);
    messages.insertAdjacentHTML("beforeend", `<div class="agent-quick-error">发送失败，输入内容已保留：${escapeHtml(errorMessage)}</div>`);
    messages.scrollTop = messages.scrollHeight;
    toast(`发送失败，输入内容已保留：${errorMessage}`);
  } finally {
    textarea.disabled = !isAgentAvailable();
    button.disabled = !isAgentAvailable();
    if (voiceButton) updateVoiceButtonAvailability(event.target);
    if (!$("#quickAgentDialog").classList.contains("hidden") && !textarea.disabled) textarea.focus();
  }
});

$("#quickAgentClose").addEventListener("click", closeQuickAgent);
$("#quickAgentOpenFull").addEventListener("click", () => setView("agent"));
document.querySelector(".overview-agent-shortcuts").addEventListener("click", (event) => {
  const shortcut = event.target.closest("[data-quick-agent-prompt]");
  if (!shortcut || shortcut.disabled) return;
  const form = $("#quickAgentForm");
  const textarea = form.elements.content;
  textarea.value = shortcut.dataset.quickAgentPrompt;
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  form.requestSubmit();
});

async function handleAgentActionClick(event) {
  const confirm = event.target.closest("[data-agent-confirm]");
  const cancel = event.target.closest("[data-agent-cancel]");
  if (!confirm && !cancel) return;
  const card = (confirm || cancel).closest(".pending-action");
  if (card?.dataset.processing === "true") return;
  const id = confirm?.dataset.agentConfirm || cancel.dataset.agentCancel;
  const buttons = card ? [...card.querySelectorAll("button")] : [confirm || cancel];
  const actionButton = confirm || cancel;
  const originalLabel = actionButton.textContent;
  if (card) {
    card.dataset.processing = "true";
    card.setAttribute("aria-busy", "true");
  }
  buttons.forEach((button) => { button.disabled = true; });
  actionButton.textContent = confirm ? "正在执行并生成回复…" : "正在取消…";
  try {
    const result = await api(`/api/agent/actions/${encodeURIComponent(id)}/${confirm ? "confirm" : "cancel"}`, { method: "POST", body: "{}" });
    await Promise.all([loadAgentMessages(), loadQuickAgentMessages(), loadFoods(), loadActivities()]);
    if (state.view === "devices") refreshPreview();
    const completedText = result.alreadyResolved
      ? (result.resolution === "confirmed" ? "操作已经执行，无需重复确认" : "操作已经取消")
      : (confirm ? "操作已确认执行" : "操作已取消");
    toast(completedText);
  } catch (error) {
    if (card) {
      delete card.dataset.processing;
      card.removeAttribute("aria-busy");
    }
    buttons.forEach((button) => { button.disabled = false; });
    actionButton.textContent = originalLabel;
    toast(error.message);
  }
}

$("#agentMessages").addEventListener("click", handleAgentActionClick);
$("#quickAgentMessages").addEventListener("click", handleAgentActionClick);

function enableEnterToSubmit(form) {
  const textarea = form.querySelector("textarea");
  textarea.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    const submitButton = form.querySelector('[type="submit"]');
    if (!textarea.disabled && !submitButton.disabled) form.requestSubmit();
  });
}

function resizeAgentTextarea(textarea) {
  textarea.style.height = "40px";
  textarea.style.height = `${Math.min(textarea.scrollHeight, 128)}px`;
}

function agentSendErrorMessage(error) {
  if (error?.message === "Connection error.") return "无法连接家庭 Agent 模型，请检查用户页面里的模型配置";
  return error?.message || "发送给助手失败，请稍后重试";
}

function enableAgentTextareaAutoGrow(form) {
  const textarea = form.querySelector("textarea");
  textarea.addEventListener("input", () => resizeAgentTextarea(textarea));
  resizeAgentTextarea(textarea);
}

function setAgentFormAvailability(form, available) {
  const compose = form.matches(".agent-compose") ? form : form.querySelector("[data-agent-compose]");
  compose?.classList.toggle("agent-disabled", !available);
  form.querySelector("textarea").disabled = !available;
  form.querySelector('[type="submit"]').disabled = !available;
  if (!available) voiceControllers.get(form)?.abort();
  updateVoiceButtonAvailability(form);
}

function updateVoiceButtonAvailability(form) {
  const button = form.querySelector("[data-voice-input]");
  const modeToggle = form.querySelector("[data-input-mode-toggle]");
  if (!button) return;
  const controller = voiceControllers.get(form);
  const processing = controller?.isProcessing() === true;
  const formUnavailable = form.querySelector("textarea")?.disabled === true;
  const voiceUnavailable = !controller || formUnavailable || !state.agentConfigured || state.voiceConfigured !== true || processing;
  const supportsTextFallback = button.hasAttribute("data-text-fallback");
  controller?.setVoiceAvailable(!voiceUnavailable);
  button.disabled = supportsTextFallback ? processing : voiceUnavailable;
  if (modeToggle) modeToggle.disabled = voiceUnavailable;
  const voiceHint = state.voiceConfigured === false
    ? "系统语音识别尚未配置"
    : formUnavailable || !state.agentConfigured
      ? "助手当前不可用"
      : "按住说话，松开发送";
  button.title = supportsTextFallback && voiceUnavailable ? `${voiceHint}；轻点打开文字对话` : voiceHint;
}

function initializeVoiceRecordingWave() {
  if (!voiceRecordingWave || voiceRecordingWave.childElementCount) return;
  const bars = Array.from({ length: 38 }, (_, index) => {
    const bar = document.createElement("span");
    bar.style.setProperty("--voice-bar-height", `${10 + ((index * 13) % 25)}px`);
    return bar;
  });
  voiceRecordingWave.replaceChildren(...bars);
}

function showVoiceRecordingOverlay(owner, { preparing = false } = {}) {
  if (!voiceRecordingOverlay) return;
  voiceRecordingOverlayOwner = owner;
  voiceRecordingOverlay.classList.remove("hidden", "is-cancelling");
  voiceRecordingOverlay.setAttribute("aria-hidden", "false");
  voiceRecordingTitle.textContent = preparing ? "正在准备麦克风…" : "正在收音…";
  voiceRecordingHint.textContent = "松手发送，上移取消";
  document.body.classList.add("voice-recording-open");
}

function setVoiceRecordingCancelState(owner, cancelling) {
  if (!voiceRecordingOverlay || voiceRecordingOverlayOwner !== owner) return;
  voiceRecordingOverlay.classList.toggle("is-cancelling", cancelling);
  voiceRecordingTitle.textContent = cancelling ? "松手取消" : "正在收音…";
  voiceRecordingHint.textContent = cancelling ? "下移可继续录音" : "松手发送，上移取消";
}

function hideVoiceRecordingOverlay(owner) {
  if (!voiceRecordingOverlay || (owner && voiceRecordingOverlayOwner !== owner)) return;
  voiceRecordingOverlay.classList.add("hidden");
  voiceRecordingOverlay.classList.remove("is-cancelling");
  voiceRecordingOverlay.setAttribute("aria-hidden", "true");
  document.body.classList.remove("voice-recording-open");
  voiceRecordingOverlayOwner = null;
}

function preferredAudioMimeType() {
  const candidates = ["audio/webm;codecs=opus", "audio/mp4", "audio/webm", "audio/ogg;codecs=opus"];
  if (typeof window.MediaRecorder?.isTypeSupported !== "function") return "";
  return candidates.find((mimeType) => window.MediaRecorder.isTypeSupported(mimeType)) || "";
}

function audioBlobBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => resolve(String(reader.result || "").split(",", 2)[1] || ""), { once: true });
    reader.addEventListener("error", () => reject(new Error("读取录音失败，请重试")), { once: true });
    reader.readAsDataURL(blob);
  });
}

function microphoneErrorMessage(error) {
  if (error?.name === "NotAllowedError" || error?.name === "SecurityError") {
    return window.isSecureContext
      ? "未获得麦克风权限，请在浏览器设置中允许访问"
      : "麦克风需要 HTTPS，请通过安全地址打开页面";
  }
  if (error?.name === "NotFoundError") return "没有找到可用的麦克风";
  if (error?.name === "NotReadableError") return "麦克风正被其他应用占用";
  return error?.message || "无法启动录音，请重试";
}

function setupVoiceInput(form, options = {}) {
  const button = form.querySelector("[data-voice-input]");
  const textSurface = form.querySelector("[data-voice-text-surface]");
  const modeToggle = form.querySelector("[data-input-mode-toggle]");
  const status = form.querySelector("[data-voice-status]");
  const textarea = form.querySelector("textarea");
  const submitButton = form.querySelector('[type="submit"]');
  const compose = form.matches(".agent-compose") ? form : form.querySelector("[data-agent-compose]");
  const recordingSupported = Boolean(button && textSurface && status && navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
  if (!recordingSupported) {
    if (compose) compose.dataset.inputMode = "text";
    form.dataset.inputMode = "text";
    if (modeToggle) {
      modeToggle.disabled = true;
      modeToggle.setAttribute("aria-label", "当前浏览器不支持网页录音");
      modeToggle.title = "当前浏览器不支持网页录音";
    }
    if (button?.hasAttribute("data-text-fallback")) {
      button.disabled = false;
      button.title = "当前浏览器不支持网页录音；轻点打开文字对话";
      button.addEventListener("click", () => options.onButtonTap?.());
    }
    return;
  }

  let recorder = null;
  let stream = null;
  let chunks = [];
  let startedAt = 0;
  let starting = false;
  let recording = false;
  let processing = false;
  let releaseRequested = false;
  let cancelRequested = false;
  let maximumTimer = null;
  let statusTimer = null;
  let longPressTimer = null;
  let pointerPress = null;
  let voiceAvailable = true;

  function updateStatus(text, { error = false, clearAfter = 0 } = {}) {
    clearTimeout(statusTimer);
    status.textContent = text;
    status.classList.toggle("error", error);
    if (clearAfter) {
      statusTimer = setTimeout(() => {
        status.textContent = "";
        status.classList.remove("error");
      }, clearAfter);
    }
  }

  function stopStream() {
    stream?.getTracks().forEach((track) => track.stop());
    stream = null;
  }

  function setRecordingUi(active) {
    form.classList.toggle("is-recording", active);
    compose?.classList.toggle("is-recording", active);
    button.setAttribute("aria-pressed", String(active));
    button.setAttribute("aria-label", active ? "松开发送" : "按住说话，松开发送");
    submitButton.disabled = active || processing || textarea.disabled || !state.agentConfigured;
  }

  function setInputMode(mode, { focus = false } = {}) {
    const nextMode = options.fixedText ? "text" : mode === "voice" ? "voice" : "text";
    form.dataset.inputMode = nextMode;
    if (compose) compose.dataset.inputMode = nextMode;
    modeToggle?.setAttribute("aria-label", nextMode === "voice" ? "切换到文本输入" : "切换到纯语音输入");
    if (focus && nextMode === "text") {
      textarea.focus({ preventScroll: true });
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    }
  }

  function resetPointerPress() {
    clearTimeout(longPressTimer);
    longPressTimer = null;
    pointerPress = null;
    form.classList.remove("is-long-press-pending");
    compose?.classList.remove("is-long-press-pending");
  }

  async function finishRecording() {
    clearTimeout(maximumTimer);
    hideVoiceRecordingOverlay(controller);
    const durationMs = Math.max(0, Date.now() - startedAt);
    const mimeType = String(recorder?.mimeType || preferredAudioMimeType() || "audio/webm").split(";", 1)[0];
    const blob = new Blob(chunks, { type: mimeType });
    const cancelled = cancelRequested;
    recorder = null;
    chunks = [];
    recording = false;
    starting = false;
    setRecordingUi(false);
    stopStream();
    if (activeVoiceController === controller) activeVoiceController = null;
    if (cancelled) {
      updateStatus("已取消录音", { clearAfter: 1800 });
      updateVoiceButtonAvailability(form);
      return;
    }
    if (durationMs < 350 || blob.size < 128) {
      updateStatus("按住时间太短，请说完后再松开", { error: true, clearAfter: 3200 });
      updateVoiceButtonAvailability(form);
      return;
    }

    processing = true;
    button.classList.add("is-processing");
    updateVoiceButtonAvailability(form);
    updateStatus("正在识别并发送…");
    try {
      const result = await api("/api/agent/transcriptions", {
        method: "POST",
        body: JSON.stringify({
          mimeType,
          audioBase64: await audioBlobBase64(blob),
          durationMs
        })
      });
      textarea.value = result.text;
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      options.onTranscribed?.(result.text);
      processing = false;
      button.classList.remove("is-processing");
      updateVoiceButtonAvailability(form);
      button.disabled = true;
      updateStatus("识别完成，正在发送…", { clearAfter: 1800 });
      form.requestSubmit();
    } catch (error) {
      processing = false;
      button.classList.remove("is-processing");
      updateVoiceButtonAvailability(form);
      updateStatus(error.message, { error: true, clearAfter: 4200 });
      options.onVoiceError?.(error);
      toast(error.message);
    }
  }

  const controller = {
    abort() {
      resetPointerPress();
      hideVoiceRecordingOverlay(controller);
      if (starting) {
        releaseRequested = true;
        cancelRequested = true;
        return;
      }
      if (!recording || recorder?.state === "inactive") return;
      cancelRequested = true;
      recorder.stop();
    },
    isBusy() {
      return starting || recording || processing;
    },
    isProcessing() {
      return processing;
    },
    setVoiceAvailable(available) {
      voiceAvailable = available;
    },
    switchMode(mode, options) {
      setInputMode(mode, options);
    }
  };
  voiceControllers.set(form, controller);

  async function beginRecording() {
    if (button.disabled || controller.isBusy() || !voiceAvailable) return;
    activeVoiceController?.abort();
    activeVoiceController = controller;
    releaseRequested = false;
    cancelRequested = false;
    starting = true;
    setRecordingUi(true);
    updateVoiceButtonAvailability(form);
    updateStatus("正在请求麦克风…");
    showVoiceRecordingOverlay(controller, { preparing: true });
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false
      });
      if (releaseRequested) {
        starting = false;
        setRecordingUi(false);
        hideVoiceRecordingOverlay(controller);
        stopStream();
        if (activeVoiceController === controller) activeVoiceController = null;
        updateVoiceButtonAvailability(form);
        updateStatus(cancelRequested ? "已取消录音" : "麦克风已就绪，请重新按住说话", { clearAfter: 2600 });
        return;
      }
      const preferredMimeType = preferredAudioMimeType();
      recorder = new MediaRecorder(stream, {
        ...(preferredMimeType ? { mimeType: preferredMimeType } : {}),
        audioBitsPerSecond: 32_000
      });
      chunks = [];
      recorder.addEventListener("dataavailable", (event) => {
        if (event.data.size) chunks.push(event.data);
      });
      recorder.addEventListener("stop", () => {
        finishRecording().catch((error) => {
          processing = false;
          button.classList.remove("is-processing");
          updateVoiceButtonAvailability(form);
          updateStatus(error.message, { error: true, clearAfter: 4200 });
        });
      }, { once: true });
      recorder.start(250);
      startedAt = Date.now();
      starting = false;
      recording = true;
      setRecordingUi(true);
      updateVoiceButtonAvailability(form);
      updateStatus("正在录音，松开发送");
      showVoiceRecordingOverlay(controller);
      setVoiceRecordingCancelState(controller, pointerPress?.cancelling === true);
      maximumTimer = setTimeout(() => {
        updateStatus("已到 60 秒，正在识别并发送…");
        hideVoiceRecordingOverlay(controller);
        if (recorder?.state === "recording") recorder.stop();
      }, MAX_VOICE_RECORDING_MS);
    } catch (error) {
      starting = false;
      recording = false;
      setRecordingUi(false);
      hideVoiceRecordingOverlay(controller);
      stopStream();
      if (activeVoiceController === controller) activeVoiceController = null;
      updateVoiceButtonAvailability(form);
      const message = microphoneErrorMessage(error);
      updateStatus(message, { error: true, clearAfter: 4200 });
      options.onVoiceError?.(new Error(message));
    }
  }

  function releaseRecording(cancel = false) {
    if (starting) {
      releaseRequested = true;
      cancelRequested = cancel;
      hideVoiceRecordingOverlay(controller);
      return;
    }
    if (!recording || recorder?.state !== "recording") return;
    cancelRequested = cancel;
    hideVoiceRecordingOverlay(controller);
    recorder.stop();
  }

  function focusTextarea() {
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  }

  function handlePointerDown(event, source, { delayed = false } = {}) {
    if (event.button !== 0) return;
    if (button.disabled || controller.isBusy()) return;
    event.preventDefault();
    if (!voiceAvailable) {
      options.onButtonTap?.();
      return;
    }
    resetPointerPress();
    source.setPointerCapture?.(event.pointerId);
    pointerPress = {
      pointerId: event.pointerId,
      source,
      startX: event.clientX,
      startY: event.clientY,
      activated: !delayed,
      suppressTap: false,
      cancelling: false
    };
    if (!delayed) {
      beginRecording();
      return;
    }
    form.classList.add("is-long-press-pending");
    compose?.classList.add("is-long-press-pending");
    longPressTimer = setTimeout(() => {
      longPressTimer = null;
      if (!pointerPress) return;
      pointerPress.activated = true;
      form.classList.remove("is-long-press-pending");
      compose?.classList.remove("is-long-press-pending");
      navigator.vibrate?.(12);
      beginRecording();
    }, VOICE_LONG_PRESS_MS);
  }

  function handlePointerMove(event) {
    if (!pointerPress || pointerPress.pointerId !== event.pointerId) return;
    const horizontalDistance = Math.abs(event.clientX - pointerPress.startX);
    const verticalDistance = Math.abs(event.clientY - pointerPress.startY);
    if (!pointerPress.activated) {
      if (Math.max(horizontalDistance, verticalDistance) > 12) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
        pointerPress.suppressTap = true;
        form.classList.remove("is-long-press-pending");
        compose?.classList.remove("is-long-press-pending");
      }
      return;
    }
    event.preventDefault();
    const cancelling = pointerPress.startY - event.clientY >= VOICE_CANCEL_DISTANCE_PX;
    if (cancelling === pointerPress.cancelling) return;
    pointerPress.cancelling = cancelling;
    setVoiceRecordingCancelState(controller, cancelling);
  }

  function handlePointerUp(event) {
    if (!pointerPress || pointerPress.pointerId !== event.pointerId) return;
    event.preventDefault();
    const { activated, cancelling, source, suppressTap } = pointerPress;
    resetPointerPress();
    if (activated) {
      releaseRecording(cancelling);
      return;
    }
    if (!suppressTap && source === textSurface) focusTextarea();
    if (!suppressTap && source === button) options.onButtonTap?.();
  }

  function handlePointerCancel(event) {
    if (!pointerPress || pointerPress.pointerId !== event.pointerId) return;
    const activated = pointerPress.activated;
    resetPointerPress();
    if (activated) releaseRecording(true);
  }

  if (options.voiceFromTextSurface !== false) {
    textSurface.addEventListener("pointerdown", (event) => handlePointerDown(event, textSurface, { delayed: true }));
    textSurface.addEventListener("pointermove", handlePointerMove);
    textSurface.addEventListener("pointerup", handlePointerUp);
    textSurface.addEventListener("pointercancel", handlePointerCancel);
    textSurface.addEventListener("contextmenu", (event) => {
      if (form.classList.contains("is-long-press-pending") || controller.isBusy()) event.preventDefault();
    });
  }
  button.addEventListener("pointerdown", (event) => handlePointerDown(event, button, { delayed: options.buttonLongPress === true }));
  button.addEventListener("pointermove", handlePointerMove);
  button.addEventListener("pointerup", handlePointerUp);
  button.addEventListener("pointercancel", handlePointerCancel);
  button.addEventListener("keydown", (event) => {
    if (![" ", "Enter"].includes(event.key) || event.repeat) return;
    event.preventDefault();
    if (options.buttonLongPress) {
      options.onButtonTap?.();
      return;
    }
    beginRecording();
  });
  button.addEventListener("keyup", (event) => {
    if (![" ", "Enter"].includes(event.key)) return;
    event.preventDefault();
    if (options.buttonLongPress) return;
    releaseRecording(false);
  });
  button.addEventListener("click", (event) => event.preventDefault());
  button.addEventListener("contextmenu", (event) => event.preventDefault());
  modeToggle?.addEventListener("click", () => {
    if (modeToggle.disabled || controller.isBusy()) return;
    setInputMode(form.dataset.inputMode === "voice" ? "text" : "voice", { focus: form.dataset.inputMode === "voice" });
  });
  button.hidden = false;
  setInputMode(options.defaultMode || "voice");
  updateVoiceButtonAvailability(form);
}

initializeVoiceRecordingWave();
enableEnterToSubmit($("#agentForm"));
enableEnterToSubmit($("#quickAgentForm"));
enableAgentTextareaAutoGrow($("#agentForm"));
enableAgentTextareaAutoGrow($("#quickAgentForm"));
setupVoiceInput($("#agentForm"));
setupVoiceInput($("#quickAgentForm"), {
  buttonLongPress: true,
  defaultMode: "text",
  fixedText: true,
  voiceFromTextSurface: false,
  onButtonTap: () => openQuickAgent(),
  onTranscribed: () => openQuickAgent({ focus: false, loadMessages: false }),
  onVoiceError: () => openQuickAgent({ focus: false })
});

if (!voiceSupported()) {
  $("#quickAgentVoice").classList.add("hidden");
}

function escapeHtml(text) {
  return String(text ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

setInterval(() => {
  if (!state.user || document.visibilityState !== "visible") return;
  loadElectricity().catch(() => {});
}, 5 * 60 * 1000);

renderCategoryPicker();
initialize().catch((error) => toast(error.message));
