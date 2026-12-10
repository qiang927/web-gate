/**
 * WebGate 账号同步 — MV3 service worker.
 *
 * The Gemini web API authenticates with browser cookies; one browser profile
 * shares a single Google cookie jar. Which account that jar maps to is selected
 * by the /u/N index in the URL, so every import must carry both the jar and the
 * index. The gateway stores them per (accountKey, index) and verifies the email
 * on the page before accepting the import.
 */

const DEFAULTS = {
  gatewayUrl: "http://127.0.0.1:8787",
  adminPassword: "",
  autoSync: true,
  syncMinutes: 10,
};

const SYNC_ALARM = "webgate-sync";
const GEMINI_URL = "https://gemini.google.com/*";
const MAX_AUTHUSER = 9;

let lastQuickSync = { tabId: null, at: 0 };

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

function normalizeGateway(raw) {
  let value = String(raw || "").trim();
  if (!value) return DEFAULTS.gatewayUrl;
  if (!/^https?:\/\//i.test(value)) value = `http://${value}`;
  try {
    const url = new URL(value);
    // The gateway serves /admin and /v1 from the root; drop a pasted panel path.
    return `${url.protocol}//${url.host}`;
  } catch {
    return DEFAULTS.gatewayUrl;
  }
}

function clampMinutes(value) {
  const minutes = Number(value);
  if (!Number.isFinite(minutes)) return DEFAULTS.syncMinutes;
  return Math.min(1440, Math.max(1, Math.round(minutes)));
}

async function settings() {
  const stored = await chrome.storage.local.get(DEFAULTS);
  return {
    ...DEFAULTS,
    ...stored,
    gatewayUrl: normalizeGateway(stored.gatewayUrl),
    syncMinutes: clampMinutes(stored.syncMinutes),
  };
}

async function saveSettings(patch) {
  const current = await settings();
  const next = {
    ...current,
    ...patch,
    gatewayUrl: normalizeGateway(patch.gatewayUrl ?? current.gatewayUrl),
    syncMinutes: clampMinutes(patch.syncMinutes ?? current.syncMinutes),
    autoSync: Boolean(patch.autoSync ?? current.autoSync),
  };
  await chrome.storage.local.set(next);
  await configureAlarm(next);
  return next;
}

async function configureAlarm(current) {
  await chrome.alarms.clear(SYNC_ALARM);
  if (current.autoSync) {
    chrome.alarms.create(SYNC_ALARM, { periodInMinutes: current.syncMinutes, delayInMinutes: 1 });
  }
}

// ---------------------------------------------------------------------------
// Gateway
// ---------------------------------------------------------------------------

async function gatewayFetch(current, path, init = {}) {
  const base = normalizeGateway(current.gatewayUrl);
  if (!current.adminPassword) throw new Error("先填写网关管理密码");
  let response;
  try {
    response = await fetch(`${base}${path}`, {
      ...init,
      cache: "no-store",
      headers: {
        "content-type": "application/json",
        "x-admin-password": current.adminPassword,
        ...(init.headers || {}),
      },
      signal: AbortSignal.timeout(20000),
    });
  } catch (error) {
    throw new Error(
      `连不上网关 ${base}：检查地址、HTTPS 证书，以及网关是否在运行（${error.message}）`,
    );
  }
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (response.status === 401) {
    const error = new Error("管理密码不对，或网关还没设置 ADMIN_PASSWORD");
    error.status = 401;
    throw error;
  }
  if (response.status === 404) {
    const error = new Error("网关没有这个接口，先把 webg-gateway 升级到带 authuser 的版本");
    error.status = 404;
    throw error;
  }
  if (!response.ok || data?.ok === false) {
    const error = new Error(data?.error || data?.message || `网关返回 HTTP ${response.status}`);
    error.status = response.status;
    error.code = data?.code || "";
    throw error;
  }
  return data;
}

// ---------------------------------------------------------------------------
// Cookie jar + page account
// ---------------------------------------------------------------------------

async function cookieJar(authuser = 0) {
  // Ask for the cookies of the exact account URL: a profile can store
  // account-scoped cookies on /u/N, and asking for "/" would miss them.
  const index = Math.max(0, Math.min(Number(authuser) || 0, MAX_AUTHUSER));
  const url = index > 0 ? `https://gemini.google.com/u/${index}/app` : "https://gemini.google.com/";
  const cookies = await chrome.cookies.getAll({ url });
  if (!cookies.length) throw new Error("浏览器里没有 gemini.google.com 的 Cookie，请先登录");
  const hasLogin = cookies.some(
    (cookie) => (cookie.name === "SID" || cookie.name === "__Secure-1PSID") && cookie.value,
  );
  if (!hasLogin) throw new Error("Cookie 里没有 SID / __Secure-1PSID，Gemini 登录态不完整");
  // Browsers send longer paths first when two cookies share a name; keep that
  // order instead of sorting by name.
  cookies.sort((a, b) => String(b.path || "/").length - String(a.path || "/").length);
  const seen = new Set();
  const pairs = [];
  for (const cookie of cookies) {
    const pair = `${cookie.name}=${cookie.value}`;
    if (seen.has(pair)) continue;
    seen.add(pair);
    pairs.push(pair);
  }
  return pairs.join("; ");
}

function isGemini(url) {
  return typeof url === "string" && url.startsWith("https://gemini.google.com/");
}

function authUserFromUrl(raw) {
  try {
    const url = new URL(raw);
    const pathMatch = url.pathname.match(/^\/u\/(\d+)(?:\/|$)/);
    const queryIndex = url.searchParams.get("authuser");
    const value = pathMatch ? pathMatch[1] : queryIndex;
    return Math.min(Number(value) || 0, MAX_AUTHUSER);
  } catch {
    return 0;
  }
}

function cleanEmail(raw) {
  return String(raw || "")
    .replace(/\\u0040/gi, "@")
    .replace(/\\u002e/gi, ".")
    .replace(/\\x40/gi, "@")
    .trim()
    .toLowerCase();
}

/**
 * Runs in the page's MAIN world. Gemini puts the signed-in address in
 * WIZ_global_data.oPEP7c; older builds only expose it in the bootstrap script.
 * The account menu's aria-label is the last fallback.
 */
function readPageAccount() {
  const data = globalThis.WIZ_global_data || {};
  let email = typeof data.oPEP7c === "string" ? data.oPEP7c : "";
  if (!email) {
    const html = document.documentElement ? document.documentElement.innerHTML : "";
    const match = html.match(/"oPEP7c"\s*:\s*"([^"]+)"/);
    if (match) email = match[1];
  }
  if (!email) {
    const nodes = document.querySelectorAll(
      '[aria-label*="Google Account"], [aria-label*="Google 账号"]',
    );
    for (const node of nodes) {
      const label = node.getAttribute("aria-label") || "";
      const match = label.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
      if (match) {
        email = match[0];
        break;
      }
    }
  }
  return { email: String(email || ""), href: location.href };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Returns { tabId, authuser, email } for one Gemini tab. An email is mandatory:
 * pushing a jar with an unknown account is exactly how a wrong-account import
 * happens, so fail loudly instead.
 */
async function detectTabAccount(tabId, { retries = 3 } = {}) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new Error("标签页已经关闭");
  if (!isGemini(tab.url)) throw new Error("当前标签不是 gemini.google.com");

  let info = null;
  let lastError = null;
  for (let attempt = 0; attempt < retries; attempt += 1) {
    // MAIN world can read WIZ_global_data; the isolated-world pass is a DOM
    // fallback for pages whose CSP blocks main-world injection.
    for (const world of ["MAIN", null]) {
      try {
        const options = { target: { tabId }, func: readPageAccount };
        if (world) options.world = world;
        const [entry] = await chrome.scripting.executeScript(options);
        if (entry?.result) info = entry.result;
      } catch (error) {
        lastError = error;
      }
      if (cleanEmail(info?.email)) break;
    }
    if (cleanEmail(info?.email)) break;
    if (attempt < retries - 1) await sleep(700);
  }

  const href = info?.href || tab.url || "";
  const authuser = authUserFromUrl(href);
  const email = cleanEmail(info?.email);
  if (!email) {
    const detail = lastError ? `（${lastError.message}）` : "";
    throw new Error(`读不到页面上登录的 Google 邮箱，刷新 Gemini 标签后重试${detail}`);
  }
  return { tabId, authuser, email };
}

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

async function pushAccount(current, account) {
  const cookie = await cookieJar(account.authuser);
  const payload = {
    email: account.email,
    authuser: account.authuser,
    cookie,
    label: "browser sync",
  };
  try {
    return await gatewayFetch(current, "/admin/api/credentials/import-web-cookie", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  } catch (error) {
    // The page may have navigated between detection and POST. Re-read once and
    // retry only when the address actually changed.
    if (error.code === "account_mismatch" && account.tabId) {
      const fresh = await detectTabAccount(account.tabId, { retries: 2 }).catch(() => null);
      if (fresh && (fresh.email !== account.email || fresh.authuser !== account.authuser)) {
        payload.email = fresh.email;
        payload.authuser = fresh.authuser;
        return gatewayFetch(current, "/admin/api/credentials/import-web-cookie", {
          method: "POST",
          body: JSON.stringify(payload),
        });
      }
    }
    throw error;
  }
}

async function activeGeminiTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab || !isGemini(tab.url)) throw new Error("当前标签不是 gemini.google.com，先打开 Gemini 页面");
  return tab;
}

async function syncTabs({ all = false, tabId = null, auto = false } = {}) {
  const current = await settings();
  if (!current.adminPassword) throw new Error("先填写网关管理密码并保存");

  let tabs;
  if (all) {
    tabs = await chrome.tabs.query({ url: GEMINI_URL });
  } else if (tabId) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    tabs = tab ? [tab] : [];
  } else {
    tabs = [await activeGeminiTab()];
  }
  if (!tabs.length) {
    if (auto) return { ok: true, skipped: "no_tabs", results: [] };
    throw new Error(all ? "没有打开的 Gemini 标签页" : "当前标签不是 gemini.google.com");
  }

  const seen = new Set();
  const results = [];
  for (const tab of tabs) {
    let account = null;
    try {
      account = await detectTabAccount(tab.id);
    } catch (error) {
      results.push({ ok: false, email: "", authuser: null, message: error.message, code: "detect_failed" });
      continue;
    }
    const key = `${account.authuser}:${account.email}`;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const response = await pushAccount(current, account);
      results.push({
        ok: true,
        email: response.credential?.email || account.email,
        authuser: response.probe?.authuser ?? account.authuser,
        created: Boolean(response.created),
        accountTag: response.accountTag || "",
        message: response.created ? "已新增" : "已更新",
      });
    } catch (error) {
      results.push({
        ok: false,
        email: account.email,
        authuser: account.authuser,
        message: error.message,
        code: error.code || "",
      });
    }
  }

  const okCount = results.filter((item) => item.ok).length;
  const at = new Date().toISOString();
  if (!auto || results.length) {
    await chrome.storage.local.set({ lastSync: { at, results, source: auto ? "auto" : "manual" } });
  }
  if (results.length) {
    setBadge(okCount === results.length ? "✓" : "!", okCount === results.length ? "#137a4b" : "#b3261e");
  }
  if (!okCount && results.length) {
    return { ok: false, error: results[0].message, results, at };
  }
  return { ok: true, results, at };
}

function setBadge(text, color) {
  try {
    chrome.action.setBadgeText({ text });
    chrome.action.setBadgeBackgroundColor({ color });
  } catch {
    return;
  }
  setTimeout(() => {
    try {
      chrome.action.setBadgeText({ text: "" });
    } catch {
      // The worker may already be gone.
    }
  }, 8000);
}

async function scheduleTabSync(tabId) {
  const current = await settings();
  if (!current.autoSync || !current.adminPassword) return;
  const now = Date.now();
  if (lastQuickSync.tabId === tabId && now - lastQuickSync.at < 6000) return;
  lastQuickSync = { tabId, at: now };
  // 2.5s is short enough that the tab event keeps the worker alive; the
  // periodic alarm covers a worker that was suspended before it fired.
  setTimeout(() => {
    syncTabs({ tabId, auto: true }).catch(() => {});
  }, 2500);
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

async function handleMessage(message) {
  switch (message?.type) {
    case "status": {
      const current = await settings();
      const { lastSync = null } = await chrome.storage.local.get("lastSync");
      return { ok: true, settings: current, lastSync };
    }
    case "test-gateway": {
      const current = await settings();
      const overview = await gatewayFetch(current, "/admin/api/overview");
      return { ok: true, overview: { credentials: overview?.credentials || null, models: overview?.models || null } };
    }
    case "save-settings": {
      const next = await saveSettings(message.settings || {});
      try {
        await gatewayFetch(next, "/admin/api/overview");
        return { ok: true, settings: next, test: { ok: true } };
      } catch (error) {
        return { ok: true, settings: next, test: { ok: false, error: error.message, status: error.status || 0 } };
      }
    }
    case "sync-current":
      return syncTabs({ all: false });
    case "sync-all":
      return syncTabs({ all: true });
    default:
      throw new Error("unknown message");
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  handleMessage(message)
    .then((result) => sendResponse(result))
    .catch((error) => sendResponse({ ok: false, error: error.message, code: error.code || "" }));
  return true;
});

// ---------------------------------------------------------------------------
// Background triggers
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(() => {
  settings().then(configureAlarm).catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  settings().then(configureAlarm).catch(() => {});
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === SYNC_ALARM) {
    const current = await settings();
    if (!current.autoSync || !current.adminPassword) return;
    await syncTabs({ all: true, auto: true }).catch(() => {});
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!isGemini(tab?.url)) return;
  if (changeInfo.status !== "complete" && !changeInfo.url) return;
  scheduleTabSync(tabId).catch(() => {});
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (isGemini(tab?.url)) scheduleTabSync(tabId).catch(() => {});
});
