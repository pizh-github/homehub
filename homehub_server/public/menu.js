(function () {
  "use strict";

  const $ = (selector, root = document) => root.querySelector(selector);

  const MEAL_TYPES = ["breakfast", "lunch", "dinner", "supper"];
  const CATEGORY_EMOJI = { "荤菜": "🍖", "素菜": "🥬", "汤羹": "🍲", "主食": "🍚", "甜点": "🍰", "其它": "🍽️" };

  const state = {
    ready: false,
    currentUserId: null,
    date: "",
    today: "",
    meals: [],
    activeMeal: "dinner",
    dishes: [],
    pickerDishes: [],
    pickerSelected: new Set(),
    orderedByMe: new Set(),
    categories: [],
    dishFilter: { keyword: "", category: "" },
    myDuties: [],
    pushConfigured: null,
    editorDish: null,
    editorFile: null
  };

  let toastTimer = null;

  function toast(text) {
    const node = $("#message");
    if (!node) return;
    node.textContent = text;
    node.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.remove("show"), 2500);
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

  function escapeHtml(text) {
    return String(text ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  async function confirmDelete(title, body) {
    if (typeof window.confirmDialog === "function") {
      return window.confirmDialog({ eyebrow: "点菜", title, body, confirmText: "删除", tone: "danger" });
    }
    return window.confirm(`${title}\n${body || ""}`);
  }

  function shiftDate(dateKey, days) {
    const date = new Date(`${dateKey}T12:00:00`);
    date.setDate(date.getDate() + Number(days));
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  function dateLabel(dateKey) {
    const [, month, day] = String(dateKey || "").split("-");
    return `${Number(month)}月${Number(day)}日`;
  }

  function dishImageUrl(item, variant = "thumb") {
    if (!item?.imageId) return "";
    return `/api/menu/images/${item.imageId}?variant=${variant}&v=${item.imageVersion || 0}`;
  }

  function thumbHtml(item) {
    const url = dishImageUrl(item, "thumb");
    if (url) return `<img class="menu-thumb" src="${url}" loading="lazy" alt="${escapeHtml(item.name)}">`;
    const emoji = CATEGORY_EMOJI[item.category] || CATEGORY_EMOJI["其它"];
    return `<span class="menu-thumb menu-thumb-empty" aria-hidden="true">${emoji}</span>`;
  }

  async function ensureReady() {
    if (state.ready) return;
    try {
      const me = await api("/api/auth/me");
      state.currentUserId = me?.user?.id ?? null;
    } catch {
      state.currentUserId = null;
    }
    state.ready = true;
  }

  async function loadDay(date) {
    const query = date ? `?date=${encodeURIComponent(date)}` : "";
    const day = await api(`/api/menu/day${query}`);
    state.date = day.date;
    state.today = day.today;
    state.meals = day.meals;
    if (!MEAL_TYPES.includes(state.activeMeal)) state.activeMeal = "dinner";
    const input = $("#menuDateInput");
    if (input && document.activeElement !== input) input.value = day.date;
    renderMealTabs();
    renderMealPanel();
    renderChefSummary();
  }

  async function loadDishes() {
    const params = new URLSearchParams();
    if (state.dishFilter.keyword) params.set("keyword", state.dishFilter.keyword);
    if (state.dishFilter.category) params.set("category", state.dishFilter.category);
    const result = await api(`/api/menu/dishes?${params.toString()}`);
    state.categories = result.categories || [];
    state.dishes = result.dishes || [];
    renderCategoryFilter();
    renderDishGrid();
    const pill = $("#menuDishCount");
    if (pill) {
      pill.classList.remove("hidden");
      pill.textContent = `${state.dishes.length} 道菜`;
    }
  }

  async function loadMyDuties() {
    const result = await api("/api/menu/chefs/mine");
    state.myDuties = result.duties || [];
    renderMyDuties();
  }

  async function loadPushHint() {
    try {
      const settings = await api("/api/push/settings");
      state.pushConfigured = Boolean(settings.configured);
    } catch {
      state.pushConfigured = null;
    }
    renderChefHint();
  }

  function activeMeal() {
    return state.meals.find((meal) => meal.mealType === state.activeMeal) || state.meals[0];
  }

  function renderMealTabs() {
    const tabs = $("#menuMealTabs");
    if (!tabs) return;
    tabs.innerHTML = state.meals.map((meal) => {
      const count = meal.orders.reduce((sum, group) => sum + group.count, 0);
      return `<button type="button" role="tab" aria-selected="${meal.mealType === state.activeMeal}"
        class="menu-meal-tab${meal.mealType === state.activeMeal ? " active" : ""}" data-menu-meal="${meal.mealType}">
        <span>${escapeHtml(meal.label)}</span><small>${count || ""}</small></button>`;
    }).join("");
  }

  function renderMealPanel() {
    const panel = $("#menuMealPanel");
    if (!panel) return;
    const meal = activeMeal();
    if (!meal) {
      panel.innerHTML = `<p class="muted">菜单加载中…</p>`;
      return;
    }
    const chefNames = meal.chefs.map((chef) => escapeHtml(chef.displayName)).join("、");
    const ordersHtml = meal.orders.length
      ? meal.orders.map(orderGroupHtml).join("")
      : `<p class="menu-orders-empty">还没有人点菜，来点第一道吧 🍳</p>`;
    panel.innerHTML = `
      <div class="menu-meal-title-row">
        <h3 class="menu-meal-title" title="点击修改菜单标题">${escapeHtml(meal.title)}</h3>
        <button type="button" class="icon-button" data-menu-title-edit aria-label="修改菜单标题">✏️</button>
      </div>
      <p class="menu-meal-chefs">${chefNames ? `👨‍🍳 大厨：${chefNames}` : "👨‍🍳 本餐还没有大厨，欢迎认领"}</p>
      <div class="menu-orders">${ordersHtml}</div>
      <div class="menu-meal-actions">
        <button type="button" class="primary" data-menu-add="${meal.mealType}">+ 加菜</button>
      </div>`;
  }

  function orderGroupHtml(group) {
    const items = group.items.map((item) => {
      const mine = item.userId === state.currentUserId;
      let noteHtml = "";
      if (mine) {
        noteHtml = item.note
          ? `<button type="button" class="menu-note-button" data-note-order="${item.orderId}" data-note-user="${item.userId}" data-note-text="${escapeHtml(item.note)}" title="点击修改备注">📝 ${escapeHtml(item.note)}</button>`
          : `<button type="button" class="menu-note-button menu-note-button-empty" data-note-order="${item.orderId}" data-note-user="${item.userId}" data-note-text="" title="添加备注，让大厨知道你的口味">＋ 备注</button>`;
      } else if (item.note) {
        noteHtml = `<span class="menu-note-chip" title="${escapeHtml(item.note)}">📝 ${escapeHtml(item.note)}</span>`;
      }
      return `<div class="menu-order-item">
        <span class="menu-order-user">${escapeHtml(item.displayName)}${noteHtml}</span>
        <button type="button" class="icon-button menu-order-delete" data-order-delete="${item.orderId}" aria-label="删除${escapeHtml(item.displayName)}的点单">✕</button>
      </div>`;
    }).join("");
    return `<article class="menu-order-card">
      <div class="menu-order-main">
        ${thumbHtml(group)}
        <div class="menu-order-info">
          <strong class="menu-order-name" data-dish-open="${group.dishId}" data-dish-archived="${group.dishArchived ? "1" : ""}" title="查看/编辑菜品">${escapeHtml(group.name)}${group.count > 1 ? ` <span class="menu-order-count">×${group.count}</span>` : ""}</strong>
          <small class="menu-order-category">${escapeHtml(group.category)}</small>
          <div class="menu-order-items">${items}</div>
        </div>
      </div>
    </article>`;
  }

  function renderChefSummary() {
    const node = $("#menuChefSummary");
    if (!node) return;
    const lines = state.meals.map((meal) => {
      const names = meal.chefs.map((chef) => escapeHtml(chef.displayName)).join("、") || "虚位以待";
      const active = meal.mealType === state.activeMeal ? " active" : "";
      return `<button type="button" class="menu-chef-line${active}" data-menu-meal="${meal.mealType}">
        <span>${escapeHtml(meal.label)}</span><strong>${names}</strong></button>`;
    }).join("");
    node.innerHTML = `<p class="menu-chef-date">${escapeHtml(dateLabel(state.date))} 的大厨</p>${lines}`;
  }

  function renderChefHint() {
    const node = $("#menuChefPushHint");
    if (!node) return;
    node.textContent = state.pushConfigured === true
      ? "推送已配置：加菜、删菜消息会推送到你的 MagicPush 渠道。"
      : "未配置推送：加菜、删菜只记录在家庭动态；到「用户 → 推送通知」绑定 MagicPush 后才会推送。";
  }

  function renderMyDuties() {
    const node = $("#menuMyDuties");
    if (!node) return;
    if (!state.myDuties.length) {
      node.innerHTML = `<p class="muted">暂无进行中的当值。认定后，家人加菜会第一时间推送给你。</p>`;
      return;
    }
    node.innerHTML = `<h3 class="menu-my-duties-title">我的当值</h3>` + state.myDuties.map((duty) => `
      <div class="menu-duty-row">
        <span>${duty.startDate === duty.endDate
          ? escapeHtml(dateLabel(duty.startDate))
          : `${escapeHtml(dateLabel(duty.startDate))} 至 ${escapeHtml(dateLabel(duty.endDate))}`} · ${escapeHtml(duty.mealLabel)}</span>
        <button type="button" class="quiet" data-duty-cancel="${duty.id}">取消</button>
      </div>`).join("");
  }

  function renderCategoryFilter() {
    const select = $("#menuDishCategoryFilter");
    if (!select || select.options.length > 1) return;
    select.innerHTML = `<option value="">全部分类</option>` +
      state.categories.map((category) => `<option value="${escapeHtml(category)}">${escapeHtml(category)}</option>`).join("");
  }

  function renderDishGrid() {
    const grid = $("#menuDishGrid");
    if (!grid) return;
    if (!state.dishes.length) {
      grid.innerHTML = `<p class="menu-orders-empty">菜品库还是空的，点右上角「新建菜品」添加第一道菜。</p>`;
      return;
    }
    grid.innerHTML = state.dishes.map((dish) => `
      <button type="button" class="menu-dish-card" data-dish-edit="${dish.id}">
        ${thumbHtml(dish)}
        <strong>${escapeHtml(dish.name)}</strong>
        <small>${escapeHtml(dish.category)}${dish.description ? ` · ${escapeHtml(dish.description.slice(0, 14))}` : ""}</small>
      </button>`).join("");
  }

  function openDishEditor(dish = null) {
    state.editorDish = dish;
    state.editorFile = null;
    const overlay = $("#menuDishEditorOverlay");
    if (!overlay) return;
    $("#menuDishEditorTitle").textContent = dish ? "编辑菜品" : "新建菜品";
    $("#menuDishEditorHint").textContent = dish ? "修改名称、分类、描述或图片，保存后立即生效。" : "填名称选分类即可，图片可选。";
    const form = $("#menuDishForm");
    form.elements.id.value = dish?.id || "";
    form.elements.name.value = dish?.name || "";
    form.elements.category.value = dish?.category || "其它";
    form.elements.description.value = dish?.description || "";
    const select = $("#menuDishCategorySelect");
    select.innerHTML = state.categories.map((category) => `<option value="${escapeHtml(category)}">${escapeHtml(category)}</option>`).join("");
    select.value = dish?.category || "其它";
    $("#menuDishDelete").classList.toggle("hidden", !dish);
    $("#menuDishEditorError").classList.add("hidden");
    renderEditorImage();
    overlay.classList.remove("hidden");
    form.elements.name.focus();
  }

  function renderEditorImage() {
    const preview = $("#menuDishImagePreview");
    const placeholder = $("#menuDishImagePlaceholder");
    const removeButton = $("#menuDishImageRemove");
    const uploadLabel = $("#menuDishImageAction");
    const dish = state.editorDish;
    const hasImage = Boolean(state.editorFile || dish?.imageId);
    if (uploadLabel) uploadLabel.textContent = hasImage ? "更换图片" : "上传图片";
    if (state.editorFile) {
      preview.src = URL.createObjectURL(state.editorFile);
      preview.classList.remove("hidden");
      placeholder.classList.add("hidden");
      removeButton.disabled = false;
      return;
    }
    if (dish?.imageId) {
      preview.src = dishImageUrl(dish, "full");
      preview.classList.remove("hidden");
      placeholder.classList.add("hidden");
      removeButton.disabled = false;
    } else {
      preview.classList.add("hidden");
      preview.removeAttribute("src");
      placeholder.classList.remove("hidden");
      removeButton.disabled = true;
    }
  }

  function closeDishEditor() {
    $("#menuDishEditorOverlay")?.classList.add("hidden");
    state.editorDish = null;
    state.editorFile = null;
  }

  async function openPicker(mealType) {
    state.activeMeal = mealType;
    const overlay = $("#menuPickerOverlay");
    if (!overlay) return;
    state.pickerSelected = new Set();
    const meal = activeMeal();
    state.orderedByMe = new Set();
    for (const group of meal?.orders || []) {
      if (group.items.some((item) => item.userId === state.currentUserId)) {
        state.orderedByMe.add(group.dishId);
      }
    }
    const mealTitle = $("#menuPickerTitle");
    const mealHint = $("#menuPickerHint");
    if (mealTitle) mealTitle.textContent = `加菜 · ${meal?.label || ""}`;
    if (mealHint) mealHint.textContent = `${dateLabel(state.date)} ${meal?.label || ""}：可多选菜品，点「提交点菜」后只会推送一条汇总消息给当值大厨。`;
    $("#menuPickerSearch").value = "";
    $("#menuPickerGrid").innerHTML = `<p class="muted">加载菜品库…</p>`;
    updatePickerFooter();
    overlay.classList.remove("hidden");
    $("#menuPickerSearch").focus();
    try {
      // 选择器始终使用全量菜品，不受菜品库当前搜索/分类筛选影响
      const result = await api("/api/menu/dishes");
      state.pickerDishes = result.dishes || [];
    } catch (error) {
      toast(error.message);
      return;
    }
    renderPickerGrid("");
  }

  function renderPickerGrid(keyword) {
    const grid = $("#menuPickerGrid");
    if (!grid) return;
    const text = String(keyword || "").trim().toLowerCase();
    const dishes = state.pickerDishes.filter((dish) => !text
      || dish.name.toLowerCase().includes(text)
      || (dish.description || "").toLowerCase().includes(text));
    if (!dishes.length) {
      grid.innerHTML = `<p class="menu-orders-empty">没有匹配的菜品，先去菜品库新建吧。</p>`;
      updatePickerFooter();
      return;
    }
    grid.innerHTML = dishes.map((dish) => {
      const ordered = state.orderedByMe.has(dish.id);
      const selected = state.pickerSelected.has(dish.id);
      const badge = ordered ? "已点" : selected ? "✓" : "";
      return `
      <button type="button" class="menu-picker-card${selected ? " selected" : ""}" data-pick-dish="${dish.id}"${ordered ? " disabled" : ""}>
        ${badge ? `<span class="menu-picker-badge">${badge}</span>` : ""}
        ${thumbHtml(dish)}
        <strong>${escapeHtml(dish.name)}</strong>
        <small>${escapeHtml(dish.category)}</small>
      </button>`;
    }).join("");
    updatePickerFooter();
  }

  function updatePickerFooter() {
    const count = state.pickerSelected.size;
    const countNode = $("#menuPickerCount");
    const button = $("#menuPickerSubmit");
    if (countNode) countNode.textContent = count ? `已选 ${count} 道菜` : "未选择菜品";
    if (button) {
      button.disabled = count === 0;
      button.textContent = count ? `提交点菜（${count}）` : "提交点菜";
    }
  }

  function togglePickerDish(dishId) {
    if (state.orderedByMe.has(dishId)) return;
    if (state.pickerSelected.has(dishId)) state.pickerSelected.delete(dishId);
    else state.pickerSelected.add(dishId);
    renderPickerGrid($("#menuPickerSearch")?.value || "");
  }

  function startTitleEdit() {
    const meal = activeMeal();
    if (!meal) return;
    const row = $(".menu-meal-title-row");
    if (!row || row.querySelector("input")) return;
    row.innerHTML = `<input id="menuTitleInput" class="menu-title-input" maxlength="40" value="${escapeHtml(meal.title)}">
      <button type="button" class="icon-button" data-menu-title-save aria-label="保存菜单标题">✔</button>`;
    const input = $("#menuTitleInput");
    input.focus();
    input.select();
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        saveTitleEdit();
      }
      if (event.key === "Escape") loadDay(state.date).catch(() => {});
    });
  }

  async function saveTitleEdit() {
    const input = $("#menuTitleInput");
    const meal = activeMeal();
    if (!input || !meal) return;
    try {
      await api(`/api/menu/meals/${encodeURIComponent(state.date)}/${meal.mealType}`, {
        method: "PUT",
        body: JSON.stringify({ title: input.value })
      });
      toast("菜单标题已更新");
      await loadDay(state.date);
    } catch (error) {
      toast(error.message);
      renderMealPanel();
    }
  }

  async function submitPicker() {
    const dishIds = [...state.pickerSelected];
    if (!dishIds.length) return;
    const button = $("#menuPickerSubmit");
    if (button) button.disabled = true;
    try {
      const result = await api("/api/menu/orders", {
        method: "POST",
        body: JSON.stringify({ dishIds, date: state.date, mealType: state.activeMeal })
      });
      toast(`已提交 ${result.count} 道菜，当值大厨会收到一条汇总推送`);
      state.pickerSelected = new Set();
      $("#menuPickerOverlay")?.classList.add("hidden");
      await loadDay(state.date);
    } catch (error) {
      toast(error.message);
      if (button) button.disabled = state.pickerSelected.size === 0;
    }
  }

  async function deleteOrder(orderId) {
    const confirmed = await confirmDelete("删除这道点单？", "所有人都会看到这条记录，点菜人和大厨会收到推送。");
    if (!confirmed) return;
    try {
      await api(`/api/menu/orders/${orderId}`, { method: "DELETE" });
      toast("已移除点单");
      await loadDay(state.date);
    } catch (error) {
      toast(error.message);
    }
  }

  async function saveDishEditor(event) {
    event.preventDefault();
    const form = event.target;
    const submit = form.querySelector('button[type="submit"]');
    if (submit.disabled) return;
    submit.disabled = true;
    const id = form.elements.id.value;
    const payload = {
      name: form.elements.name.value,
      category: form.elements.category.value,
      description: form.elements.description.value
    };
    try {
      const saved = id
        ? await api(`/api/menu/dishes/${id}`, { method: "PATCH", body: JSON.stringify(payload) })
        : await api("/api/menu/dishes", { method: "POST", body: JSON.stringify(payload) });
      state.editorDish = saved;
      form.elements.id.value = saved.id;
      await loadDishes();
      const hasPendingImage = !id && Boolean(state.editorFile);
      if (hasPendingImage) await uploadEditorImage();
      else toast(id ? "菜品已更新" : "菜品已保存");
      closeDishEditor();
    } catch (error) {
      const errorNode = $("#menuDishEditorError");
      errorNode.textContent = error.message;
      errorNode.classList.remove("hidden");
    } finally {
      submit.disabled = false;
    }
  }

  async function uploadEditorImage() {
    const dish = state.editorDish;
    if (!dish?.id || !state.editorFile) return;
    try {
      const response = await fetch(`/api/menu/dishes/${dish.id}/image`, {
        method: "PUT",
        credentials: "same-origin",
        body: state.editorFile
      });
      const body = response.headers.get("content-type")?.includes("json") ? await response.json() : null;
      if (!response.ok) throw new Error(body?.error || `上传失败 (${response.status})`);
      state.editorDish = body;
      state.editorFile = null;
      $("#menuDishImageInput").value = "";
      renderEditorImage();
      toast("图片已更新");
      await loadDishes();
    } catch (error) {
      toast(error.message);
    }
  }

  async function removeEditorImage() {
    if (state.editorFile) {
      state.editorFile = null;
      $("#menuDishImageInput").value = "";
      renderEditorImage();
      toast("已移除待上传的图片");
      return;
    }
    const dish = state.editorDish;
    if (!dish?.id || !dish.imageId) return;
    try {
      state.editorDish = await api(`/api/menu/dishes/${dish.id}/image`, { method: "DELETE" });
      renderEditorImage();
      toast("图片已移除");
      await loadDishes();
    } catch (error) {
      toast(error.message);
    }
  }

  async function deleteEditorDish() {
    const dish = state.editorDish;
    if (!dish?.id) return;
    const confirmed = await confirmDelete(`删除菜品「${dish.name}」？`, "将从菜品库移除；已有点单记录保留菜名和图片。");
    if (!confirmed) return;
    try {
      await api(`/api/menu/dishes/${dish.id}`, { method: "DELETE" });
      closeDishEditor();
      toast("菜品已删除");
      await Promise.all([loadDishes(), loadDay(state.date)]);
    } catch (error) {
      toast(error.message);
    }
  }

  async function submitChefForm(event) {
    event.preventDefault();
    const form = event.target;
    const mealTypes = [...form.querySelectorAll('input[name="mealType"]:checked')].map((input) => input.value);
    const errorNode = $("#menuChefFormError");
    errorNode.classList.add("hidden");
    try {
      const result = await api("/api/menu/chefs", {
        method: "POST",
        body: JSON.stringify({
          startDate: form.elements.startDate.value,
          endDate: form.elements.endDate.value,
          mealTypes
        })
      });
      $("#menuChefDialogOverlay")?.classList.add("hidden");
      toast(result.created.length ? "当值已认领，家人点菜会推送给你 🧑‍🍳" : "该时段已认领过，无需重复操作");
      await Promise.all([loadDay(state.date), loadMyDuties()]);
    } catch (error) {
      errorNode.textContent = error.message;
      errorNode.classList.remove("hidden");
    }
  }

  async function cancelDuty(dutyId) {
    const confirmed = await confirmDelete("取消这段当值？", "取消后这段时间的加菜、删菜将不再推送给你。");
    if (!confirmed) return;
    try {
      await api(`/api/menu/chefs/${dutyId}`, { method: "DELETE" });
      toast("当值已取消");
      await Promise.all([loadDay(state.date), loadMyDuties()]);
    } catch (error) {
      toast(error.message);
    }
  }

  function fillChefPreset(preset) {
    const form = $("#menuChefForm");
    if (!form) return;
    const today = state.today || shiftDate(new Date().toISOString().slice(0, 10), 0);
    const year = today.slice(0, 4);
    const month = today.slice(5, 7);
    const lastDayOfMonth = new Date(Number(year), Number(month), 0).getDate();
    const presets = {
      today: [today, today],
      tomorrow: [shiftDate(today, 1), shiftDate(today, 1)],
      week: [today, shiftDate(today, 6)],
      month: [today, `${year}-${month}-${String(lastDayOfMonth).padStart(2, "0")}`],
      year: [today, `${year}-12-31`]
    };
    const [start, end] = presets[preset] || presets.today;
    form.elements.startDate.value = start;
    form.elements.endDate.value = end;
  }

  function bindNoteEditClick(target) {
    const orderId = target.dataset.noteOrder;
    if (target.dataset.noteUser !== String(state.currentUserId)) return;
    if ($(".menu-note-input")) return;
    const input = document.createElement("input");
    input.className = "menu-note-input";
    input.maxLength = 60;
    input.value = target.dataset.noteText || "";
    input.placeholder = "备注：少辣、多放醋…";
    target.replaceWith(input);
    input.focus();
    let finished = false;
    const finish = async (persist) => {
      if (finished) return;
      finished = true;
      if (!persist) {
        await loadDay(state.date).catch((error) => toast(error.message));
        return;
      }
      try {
        await api(`/api/menu/orders/${orderId}`, { method: "PATCH", body: JSON.stringify({ note: input.value.trim() }) });
        toast("备注已保存");
      } catch (error) {
        toast(error.message);
      }
      await loadDay(state.date).catch(() => {});
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        finish(true);
      }
      if (event.key === "Escape") finish(false);
    });
    input.addEventListener("blur", () => finish(true));
  }

  function refresh() {
    return ensureReady().then(() => Promise.all([
      loadDay(state.date),
      loadDishes(),
      loadMyDuties(),
      loadPushHint()
    ]));
  }

  function bind() {
    document.addEventListener("click", async (event) => {
      const target = event.target;
      const mealTab = target.closest("[data-menu-meal]");
      if (mealTab) {
        state.activeMeal = mealTab.dataset.menuMeal;
        renderMealTabs();
        renderMealPanel();
        renderChefSummary();
        return;
      }
      const shift = target.closest("[data-menu-date-shift]");
      if (shift) {
        loadDay(shiftDate(state.date || state.today, shift.dataset.menuDateShift)).catch((error) => toast(error.message));
        return;
      }
      const add = target.closest("[data-menu-add]");
      if (add) {
        openPicker(add.dataset.menuAdd);
        return;
      }
      const pick = target.closest("[data-pick-dish]");
      if (pick) {
        togglePickerDish(Number(pick.dataset.pickDish));
        return;
      }
      const orderDelete = target.closest("[data-order-delete]");
      if (orderDelete) {
        deleteOrder(Number(orderDelete.dataset.orderDelete));
        return;
      }
      const dishEdit = target.closest("[data-dish-edit]");
      if (dishEdit) {
        const dish = state.dishes.find((item) => item.id === Number(dishEdit.dataset.dishEdit));
        openDishEditor(dish || null);
        return;
      }
      const dishOpen = target.closest("[data-dish-open]");
      if (dishOpen) {
        if (dishOpen.dataset.dishArchived === "1") {
          toast("该菜品已从菜品库删除，不能再编辑");
          return;
        }
        const dishId = Number(dishOpen.dataset.dishOpen);
        let dish = state.dishes.find((item) => item.id === dishId);
        if (!dish) {
          // 菜品库可能处于筛选状态，回退到全量列表查找
          try {
            const result = await api("/api/menu/dishes");
            state.pickerDishes = result.dishes || [];
            dish = state.pickerDishes.find((item) => item.id === dishId);
          } catch (error) {
            toast(error.message);
            return;
          }
        }
        if (dish) openDishEditor(dish);
        else toast("该菜品已从菜品库删除，不能再编辑");
        return;
      }
      if (target.closest("[data-menu-title-edit]")) {
        startTitleEdit();
        return;
      }
      if (target.closest("[data-menu-title-save]")) {
        saveTitleEdit();
        return;
      }
      const note = target.closest("[data-note-order]");
      if (note) {
        bindNoteEditClick(note);
        return;
      }
      const dutyCancel = target.closest("[data-duty-cancel]");
      if (dutyCancel) {
        cancelDuty(Number(dutyCancel.dataset.dutyCancel));
        return;
      }
      const preset = target.closest("[data-chef-preset]");
      if (preset) {
        fillChefPreset(preset.dataset.chefPreset);
      }
    });

    $("#menuDateInput")?.addEventListener("change", (event) => {
      if (event.target.value) loadDay(event.target.value).catch((error) => toast(error.message));
    });

    let searchTimer = null;
    $("#menuDishSearch")?.addEventListener("input", (event) => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        state.dishFilter.keyword = event.target.value;
        loadDishes().catch((error) => toast(error.message));
      }, 250);
    });

    $("#menuDishCategoryFilter")?.addEventListener("change", (event) => {
      state.dishFilter.category = event.target.value;
      loadDishes().catch((error) => toast(error.message));
    });

    $("#createMenuDish")?.addEventListener("click", () => openDishEditor(null));
    $("#becomeMenuChef")?.addEventListener("click", () => {
      fillChefPreset("today");
      $("#menuChefDialogOverlay")?.classList.remove("hidden");
    });

    $("#menuDishEditorClose")?.addEventListener("click", closeDishEditor);
    $("#menuPickerClose")?.addEventListener("click", () => $("#menuPickerOverlay")?.classList.add("hidden"));
    $("#menuChefDialogClose")?.addEventListener("click", () => $("#menuChefDialogOverlay")?.classList.add("hidden"));

    $("#menuDishForm")?.addEventListener("submit", saveDishEditor);
    $("#menuDishDelete")?.addEventListener("click", deleteEditorDish);
    $("#menuDishImageRemove")?.addEventListener("click", removeEditorImage);
    $("#menuDishImageInput")?.addEventListener("change", (event) => {
      const file = event.target.files?.[0];
      if (!file) return;
      state.editorFile = file;
      renderEditorImage();
      if (state.editorDish?.id) uploadEditorImage();
      else toast("图片会在保存菜品时一起上传");
    });

    $("#menuPickerSearch")?.addEventListener("input", (event) => renderPickerGrid(event.target.value));
    $("#menuPickerSubmit")?.addEventListener("click", submitPicker);
    $("#menuChefForm")?.addEventListener("submit", submitChefForm);
  }

  bind();
  window.MenuUI = { refresh };
})();
