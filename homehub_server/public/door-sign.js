(function () {
  "use strict";

  const state = { data: null, busy: false };

  function $(selector) {
    return document.querySelector(selector);
  }

  function stateLabel(data, id) {
    return data?.states?.find((item) => item.id === id)?.label || id || "未知";
  }

  function formatSeen(value) {
    if (!value) return "从未连接";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleString("zh-CN", { hour12: false });
  }

  function wakeLabel(value) {
    if (!value) return "未知";
    if (value === "timer") return "定时唤醒";
    if (value === "button") return "按键唤醒";
    return String(value);
  }

  function renderStates(data) {
    const node = $("#doorSignStates");
    if (!node) return;
    node.innerHTML = (data.states || []).map((item) => {
      const active = item.id === data.state;
      return `<button type="button" class="door-sign-state${active ? " active" : ""}" data-door-sign-state="${escapeHtml(item.id)}" aria-pressed="${active}">
        <span class="door-sign-state-label">${escapeHtml(item.label)}</span>
        <span class="door-sign-state-id">${escapeHtml(item.id)}</span>
      </button>`;
    }).join("");
  }

  function renderInfo(data) {
    const info = $("#doorSignInfo");
    const pill = $("#doorSignStatePill");
    if (pill) pill.textContent = stateLabel(data, data.state);
    if (!info) return;
    const percent = Number(data.batteryPercent);
    const percentText = Number.isFinite(percent) && percent >= 0 ? `${percent}%` : "未知";
    const volts = Number(data.batteryMv) > 0 ? `${(Number(data.batteryMv) / 1000).toFixed(2)} V` : "未知";
    const low = Number.isFinite(percent) && percent >= 0 && percent < 20;
    info.innerHTML = `
      <article class="door-sign-info-row"><span>当前状态</span><strong>${escapeHtml(stateLabel(data, data.state))}</strong></article>
      <article class="door-sign-info-row${low ? " is-low" : ""}"><span>门牌电量</span><strong>${escapeHtml(percentText)} · ${escapeHtml(volts)}</strong></article>
      <article class="door-sign-info-row"><span>Wi-Fi 信号</span><strong>${escapeHtml(data.rssi || 0)} dBm</strong></article>
      <article class="door-sign-info-row"><span>上次在线</span><strong>${escapeHtml(formatSeen(data.lastSeenAt))}</strong></article>
      <article class="door-sign-info-row"><span>上次唤醒</span><strong>${escapeHtml(wakeLabel(data.lastWake))}</strong></article>
      <article class="door-sign-info-row"><span>设备固件</span><strong>v${escapeHtml(data.lastFwVersion || 0)}</strong></article>
      <article class="door-sign-info-row"><span>轮询间隔</span><strong>${escapeHtml(data.pollMinutes || 0)} 分钟</strong></article>`;
    const seen = $("#doorSignSeen");
    if (seen) seen.textContent = data.lastSeenAt ? `上次在线 ${formatSeen(data.lastSeenAt)}` : "等待门牌连接";
  }

  function renderFirmware(data) {
    const node = $("#doorSignFirmware");
    if (!node) return;
    const firmware = data.firmware || {};
    node.textContent = firmware.version
      ? `服务器 v${firmware.version} · 设备 v${data.lastFwVersion || 0}`
      : `尚未上传 · 设备 v${data.lastFwVersion || 0}`;
    const form = $("#doorSignFirmwareForm");
    if (form && !form.elements.version.value) {
      form.elements.version.value = String(Math.max(1, Number(firmware.version || 0) + 1));
    }
  }

  function render() {
    const data = state.data;
    if (!data) return;
    const poll = $("#doorSignPollMinutes");
    if (poll) poll.value = String(data.pollMinutes || 10);
    const token = $("#doorSignToken");
    if (token) token.textContent = data.token || "";
    renderStates(data);
    renderInfo(data);
    renderFirmware(data);
  }

  async function refresh() {
    const data = await api("/api/door-sign");
    state.data = data;
    render();
    return data;
  }

  async function setState(nextState) {
    if (state.busy) return;
    state.busy = true;
    try {
      state.data = await api("/api/door-sign", {
        method: "PUT",
        body: JSON.stringify({ state: nextState })
      });
      render();
      toast(`已切换到「${stateLabel(state.data, nextState)}」；门牌下次唤醒时更新`);
    } catch (error) {
      toast(error.message);
    } finally {
      state.busy = false;
    }
  }

  async function savePoll(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const pollMinutes = Number(form.elements.pollMinutes.value);
    if (!Number.isFinite(pollMinutes) || pollMinutes < 1 || pollMinutes > 1440) {
      toast("轮询间隔需要 1~1440 分钟");
      return;
    }
    try {
      state.data = await api("/api/door-sign", {
        method: "PUT",
        body: JSON.stringify({ pollMinutes })
      });
      render();
      toast("轮询间隔已保存");
    } catch (error) {
      toast(error.message);
    }
  }

  async function uploadFirmware(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const version = Number(form.elements.version.value);
    const file = form.elements.firmware.files?.[0];
    const status = $("#doorSignFirmwareStatus");
    if (!Number.isInteger(version) || version < 1) {
      toast("版本号需要正整数");
      return;
    }
    if (!file) {
      toast("请选择 firmware.bin");
      return;
    }
    if (status) status.textContent = `上传中 ${file.size} 字节...`;
    try {
      const response = await fetch(`/api/door-sign/firmware?version=${encodeURIComponent(version)}`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/octet-stream" },
        body: file
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) throw new Error(body?.error || `上传失败 (${response.status})`);
      if (status) {
        status.textContent = `已上传 v${body.firmware.version}，${body.firmware.size} 字节；门牌下次唤醒会检查更新。`;
      }
      toast("固件已上传");
      await refresh();
    } catch (error) {
      if (status) status.textContent = `上传失败：${error.message}`;
      toast(error.message);
    }
  }

  async function copyToken() {
    const token = state.data?.token || "";
    if (!token) return;
    try {
      await navigator.clipboard.writeText(token);
      toast("设备令牌已复制");
    } catch {
      toast("复制失败，请手动选择令牌");
    }
  }

  function bind() {
    $("#doorSignStates")?.addEventListener("click", (event) => {
      const button = event.target.closest("[data-door-sign-state]");
      if (button) setState(button.dataset.doorSignState);
    });
    $("#doorSignPollForm")?.addEventListener("submit", savePoll);
    $("#doorSignFirmwareForm")?.addEventListener("submit", uploadFirmware);
    $("#doorSignTokenCopy")?.addEventListener("click", copyToken);
  }

  bind();
  window.DoorSignUI = { refresh };

  if (document.querySelector('[data-view-panel="door-sign"]')?.classList.contains("active")) {
    refresh().catch((error) => toast(error.message));
  }
})();
