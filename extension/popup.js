const DEFAULT_PATTERNS = ["http://127.0.0.1/*", "http://localhost/*"];

const $ = (id) => document.getElementById(id);
let settings = null;

function normalizeUrl(raw) {
  let value = String(raw || "").trim();
  if (!value) throw new Error("empty");
  if (!/^https?:\/\//i.test(value)) value = `http://${value}`;
  const url = new URL(value);
  if (!url.hostname) throw new Error("empty");
  return `${url.protocol}//${url.host}`;
}

function originPattern(value) {
  const url = new URL(value);
  return `${url.protocol}//${url.hostname}/*`;
}

function tryNormalize(raw) {
  try {
    return normalizeUrl(raw);
  } catch {
    return "";
  }
}

async function send(message) {
  let response;
  try {
    response = await chrome.runtime.sendMessage(message);
  } catch {
    throw new Error("扩展后台没有响应，重新加载扩展后再试");
  }
  if (!response) throw new Error("扩展后台没有响应");
  return response;
}

function setPill(kind, text, title = "") {
  const pill = $("statusPill");
  pill.className = `pill ${kind}`;
  pill.textContent = text;
  pill.title = title;
}

function showNotice(text, kind = "") {
  const notice = $("notice");
  notice.className = `notice ${kind}`;
  notice.textContent = text;
}

function formatTime(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function renderLastSync(lastSync) {
  const wrap = $("results");
  wrap.replaceChildren();
  const results = Array.isArray(lastSync?.results) ? lastSync.results : [];
  if (!results.length) {
    $("lastSyncText").textContent = "还没有同步";
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "同步后这里会显示每个账号的结果。";
    wrap.append(empty);
    return;
  }
  $("lastSyncText").textContent = `${formatTime(lastSync.at)} · ${results.length} 个账号`;

  for (const item of results) {
    const row = document.createElement("div");
    row.className = `result ${item.ok ? "ok" : "bad"}`;

    const dot = document.createElement("span");
    dot.className = "dot";

    const main = document.createElement("div");
    main.className = "result-main";

    const line = document.createElement("div");
    line.className = "result-line";
    const email = document.createElement("strong");
    email.textContent = item.email || "未识别邮箱";
    email.title = item.email || "";
    line.append(email);

    if (item.authuser !== null && item.authuser !== undefined) {
      const idx = document.createElement("span");
      idx.className = "idx";
      idx.textContent = `/u/${item.authuser}`;
      line.append(idx);
    }

    const message = document.createElement("div");
    message.className = "result-msg";
    message.textContent = item.message || (item.ok ? "已同步" : "同步失败");
    message.title = item.message || "";

    main.append(line, message);
    row.append(dot, main);
    wrap.append(row);
  }
}

function updateAdminLink() {
  const base = tryNormalize($("gatewayUrl").value);
  const link = $("openAdmin");
  if (!base) {
    link.setAttribute("href", "#");
    return;
  }
  link.setAttribute("href", `${base}/admin/`);
}

async function load() {
  const response = await send({ type: "status" });
  if (!response.ok) throw new Error(response.error || "读取设置失败");
  settings = response.settings;
  $("gatewayUrl").value = settings.gatewayUrl;
  $("adminPassword").value = settings.adminPassword;
  $("autoSync").checked = Boolean(settings.autoSync);
  if (!Array.from($("syncMinutes").options).some((option) => Number(option.value) === settings.syncMinutes)) {
    $("syncMinutes").add(new Option(`${settings.syncMinutes} 分钟`, String(settings.syncMinutes)));
  }
  $("syncMinutes").value = String(settings.syncMinutes);
  renderLastSync(response.lastSync);
  updateAdminLink();

  if (!settings.adminPassword) {
    setPill("idle", "待配置");
    return;
  }
  setPill("idle", "检测中…");
  send({ type: "test-gateway" })
    .then((result) => {
      if (result.ok) setPill("ok", "已连接");
      else setPill("err", "连接失败", result.error || "");
    })
    .catch((error) => setPill("err", "连接失败", error.message));
}

async function save() {
  let url;
  try {
    url = normalizeUrl($("gatewayUrl").value);
  } catch {
    showNotice("网关地址格式不对，例如 http://127.0.0.1:8787", "err");
    return;
  }
  $("gatewayUrl").value = url;

  // Must be the first await in the click gesture; Chrome only prompts for an
  // optional origin while the user gesture is still active.
  const pattern = originPattern(url);
  if (!DEFAULT_PATTERNS.includes(pattern)) {
    let granted = false;
    try {
      granted = await chrome.permissions.request({ origins: [pattern] });
    } catch {
      granted = false;
    }
    if (!granted) {
      showNotice(`需要授权访问 ${url} 才能同步`, "err");
      return;
    }
  }

  const button = $("saveBtn");
  button.disabled = true;
  const oldText = button.textContent;
  button.textContent = "保存中…";
  showNotice("正在保存并测试连接…");
  try {
    const response = await send({
      type: "save-settings",
      settings: {
        gatewayUrl: url,
        adminPassword: $("adminPassword").value,
        autoSync: $("autoSync").checked,
        syncMinutes: Number($("syncMinutes").value),
      },
    });
    if (!response.ok) {
      showNotice(response.error || "保存失败", "err");
      setPill("err", "保存失败", response.error || "");
      return;
    }
    settings = response.settings;
    updateAdminLink();
    if (response.test?.ok) {
      setPill("ok", "已连接");
      showNotice("设置已保存，连接正常", "ok");
    } else {
      const reason = response.test?.error || "未知错误";
      setPill("err", "连接失败", reason);
      showNotice(`设置已保存，但连接失败：${reason}`, "err");
    }
  } catch (error) {
    showNotice(error.message, "err");
  } finally {
    button.disabled = false;
    button.textContent = oldText;
  }
}

async function runSync(type) {
  const buttons = [$("syncCurrentBtn"), $("syncAllBtn")];
  for (const button of buttons) button.disabled = true;
  showNotice(type === "sync-all" ? "正在同步所有 Gemini 标签…" : "正在同步当前标签…");
  try {
    const response = await send({ type });
    if (response.results) {
      renderLastSync({ at: response.at || new Date().toISOString(), results: response.results });
    }
    if (response.ok) {
      const count = (response.results || []).filter((item) => item.ok).length;
      const total = (response.results || []).length;
      showNotice(total ? `同步完成：${count}/${total} 个账号` : "没有可同步的 Gemini 标签页", "ok");
      if (total && count < total) setPill("err", "部分同步失败", "展开结果查看具体账号");
      else setPill("ok", "已连接");
    } else {
      showNotice(response.error || "同步失败", "err");
      setPill("err", "同步失败", response.error || "");
    }
  } catch (error) {
    showNotice(error.message, "err");
  } finally {
    for (const button of buttons) button.disabled = false;
  }
}

function wire() {
  $("saveBtn").addEventListener("click", save);
  $("syncCurrentBtn").addEventListener("click", () => runSync("sync-current"));
  $("syncAllBtn").addEventListener("click", () => runSync("sync-all"));
  $("adminPassword").addEventListener("keydown", (event) => {
    if (event.key === "Enter") $("saveBtn").click();
  });
  $("gatewayUrl").addEventListener("change", updateAdminLink);
  $("openAdmin").addEventListener("click", (event) => {
    const href = $("openAdmin").getAttribute("href");
    if (!href || href === "#") {
      event.preventDefault();
      showNotice("先填写网关地址", "err");
    }
  });
}

wire();
load().catch((error) => {
  setPill("err", "加载失败", error.message);
  showNotice(error.message, "err");
});
