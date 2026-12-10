import crypto from "node:crypto";
import { config } from "./config.js";
import { decryptString, encryptString } from "./crypto.js";
import { exchangeToken, mintBearer } from "./gpsoauth.js";
import {
  UpstreamError,
  ensureProject,
  extractProjectId,
  loadCodeAssist,
  pickTier,
} from "./google.js";
import { store } from "./store.js";
import { GoogleWebSession, fetchWebModelCatalog, normalizeAuthUser, parseCookieJar, probeWebCookie, serializeCatalog } from "./googleweb.js";
import { logWarn } from "./logger.js";
import { fetchAiStudioAccount, prepareCookies } from "./aistudio.js";

const TOKEN_SKEW_MS = 5 * 60 * 1000;

function fail(message, cause) {
  const error = new Error(message);
  if (cause) error.cause = cause;
  return error;
}

function webgGatewayOptions(cred) {
  return {
    scopes: cred.scopes || config.webgGatewayScopes,
    app: cred.app || config.webgGatewayApp,
    clientSig: cred.clientSig || config.webgGatewayClientSig,
  };
}

function storeToken(cred, accessToken, expiresAt) {
  const next = { ...cred, accessToken, accessExpiresAt: expiresAt };
  store.saveCredential(next);
  return { accessToken, expiresAt };
}

/**
 * Returns a valid access token for a stored credential, refreshing or minting
 * it when it is missing or about to expire.
 *
 * @param {object} cred raw credential record (from store.rawCredential)
 * @returns {Promise<{accessToken: string, expiresAt: number, minted: boolean}>}
 */
export async function ensureAccessToken(cred) {
  if (!cred) throw fail("credential not found");
  if (cred.accessToken && cred.accessExpiresAt && cred.accessExpiresAt > Date.now() + TOKEN_SKEW_MS) {
    return { accessToken: cred.accessToken, expiresAt: cred.accessExpiresAt, minted: false };
  }

  if (!cred.masterTokenEnc) {
    throw fail("webg-gateway credential has no master token; import it again with an oauth_token");
  }
  const masterToken = decryptString(cred.masterTokenEnc, config.dataDir);
  const minted = await mintBearer(cred.email, masterToken, cred.androidId, webgGatewayOptions(cred));
  const expiresAt = minted.expiryEpochSeconds
    ? Math.max(Date.now() + 60_000, minted.expiryEpochSeconds * 1000 - TOKEN_SKEW_MS)
    : Date.now() + 55 * 60 * 1000;
  const result = storeToken(cred, minted.token, expiresAt);
  return { ...result, minted: true };
}

async function resolveProjectForToken(accessToken, cred) {
  try {
    const { projectId, tier } = await ensureProject(accessToken, { ...cred, projectId: "" });
    const next = { ...store.rawCredential(cred.id), projectId, tier };
    store.saveCredential(next);
    return { projectId, tier };
  } catch (error) {
    return { projectId: "", tier: "", warning: `project lookup failed: ${error.message}` };
  }
}

/**
 * Force a token refresh and a Code Assist probe, updating cached metadata.
 */
export async function testCredential(id) {
  const cred = store.rawCredential(id);
  if (!cred) throw fail("credential not found");
  if (cred.type === "aistudio") {
    const cookie = decryptString(cred.cookieEnc, config.dataDir);
    const account = await fetchAiStudioAccount({ cookie });
    if (!account.ok) {
      store.markError(id, account.error);
      throw new UpstreamError(account.error, { status: 400, code: "cookie_rejected" });
    }
    store.saveCredential({
      ...cred,
      tier: account.tier,
      tierLabel: account.tierLabel,
      benefit: account.benefit,
      models: account.models,
      lastError: null,
    });
    store.markOk(id);
    return {
      ok: true,
      credential: store.getCredential(id),
      probe: { tier: account.tierLabel || "Free", models: account.models.length },
    };
  }
  if (!cred.webCookieEnc) {
    throw new UpstreamError("这条凭证没有 Gemini 网页版 Cookie，请重新导入", { status: 400, code: "no_cookie" });
  }
  const probe = await probeWebCookie(decryptString(cred.webCookieEnc, config.dataDir), normalizeAuthUser(cred.authuser));
  if (!probe.ok) {
    const message = `Cookie 未被 Gemini 接受（HTTP ${probe.status}${probe.location ? ` -> ${probe.location.slice(0, 120)}` : ""}）`;
    store.markError(id, message);
    throw new UpstreamError(message, { status: 400, code: "cookie_rejected" });
  }
  const storedEmail = String(cred.email || "").toLowerCase();
  if (storedEmail.includes("@") && probe.email && probe.email !== storedEmail) {
    const message =
      `这条凭证记录的是 ${cred.email}，但 Cookie 现在指向 ${probe.email}。` +
      `同一浏览器的多个 Google 账号共用一份 Cookie，请重新推送当前账号的 Cookie。`;
    store.markError(id, message);
    throw new UpstreamError(message, { status: 409, code: "account_mismatch" });
  }
  store.markOk(id);
  return { ok: true, credential: store.getCredential(id), probe: { status: probe.status, cookies: probe.cookieCount } };
}

/**
 * Stable account fingerprint from Google's long-lived login cookies.
 * SID/OSID rotate between sessions, so they must not be used for identity.
 */
export function webAccountKey(raw) {
  const values = new Map();
  for (const pair of parseCookieJar(raw)) {
    const index = pair.indexOf("=");
    if (index <= 0) continue;
    values.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
  }
  const stable =
    values.get("SAPISID") ||
    values.get("APISID") ||
    [values.get("HSID"), values.get("SSID")].filter(Boolean).join(":");
  if (!stable) return "";
  return crypto.createHash("sha256").update(`webgate-account-v1\n${stable}`).digest("hex");
}

function adoptLegacyWebAccount(accountKey, authuser, email) {
  if (!accountKey || normalizeAuthUser(authuser) !== 0) return;
  for (const cred of store.credentials()) {
    if (cred.type !== "webg-gateway" || cred.accountKey || !cred.webCookieEnc) continue;
    if (normalizeAuthUser(cred.authuser) !== 0) continue;
    if (email && cred.email && cred.email.toLowerCase() !== email) continue;
    try {
      if (webAccountKey(decryptString(cred.webCookieEnc, config.dataDir)) === accountKey) {
        store.saveCredential({ ...cred, accountKey, authuser: 0 });
        return;
      }
    } catch {
      // A legacy credential whose cookie cannot be decrypted is left untouched.
    }
  }
}

/**
 * Import a Gemini web session straight from the browser. The server never sees
 * the account password; it only stores the cookie jar the browser already has.
 * This is the only credential source this deployment accepts: Google refuses
 * web sessions minted from a master token.
 */
export async function importWebCookie({ email = "", cookie, label = "", authuser = 0 }) {
  const raw = String(cookie || "").trim();
  if (!raw) throw new UpstreamError("缺少 Cookie 内容", { status: 400, code: "empty_cookie" });
  const index = normalizeAuthUser(authuser);
  const jar = parseCookieJar(raw);
  const names = jar.map((item) => item.split("=")[0]);
  if (!names.some((n) => n === "SID" || n === "__Secure-1PSID")) {
    throw new UpstreamError("Cookie 里缺少 SID / __Secure-1PSID，不是有效的 Google 登录态", { status: 400, code: "cookie_no_sid" });
  }
  const probe = await probeWebCookie(raw, index);
  if (!probe.ok) {
    throw new UpstreamError(
      `Cookie 未被 Gemini 接受（HTTP ${probe.status}${probe.location ? ` -> ${probe.location}` : ""}）`,
      { status: 400, code: "cookie_rejected" },
    );
  }
  const probedEmail = String(probe.email || "").toLowerCase();
  const requestedEmail = String(email || "").trim().toLowerCase();
  // One browser profile shares a single Google cookie jar. /u/N picks the
  // account from that jar; out-of-range indexes silently fall back to the
  // default account, so a valid page is not proof the index exists.
  if (index > 0) {
    if (!probedEmail) {
      throw new UpstreamError(
        `Cookie 里读不到 /u/${index} 的登录账号，无法确认它是不是你要推的号。` +
          `请在浏览器打开 gemini.google.com/u/${index}/app 确认已登录，再重新推送。`,
        { status: 400, code: "account_unverified" },
      );
    }
    const baseline = await probeWebCookie(raw, 0);
    if (baseline.ok && (!baseline.email || baseline.email.toLowerCase() === probedEmail)) {
      throw new UpstreamError(
        `Cookie 里没有 /u/${index} 这个账号：/u/${index} 回落到了 ${probedEmail}（Google 对超出范围的索引会静默使用默认账号）。` +
          `请先在浏览器切到该账号，或推送当前账号的索引。`,
        { status: 400, code: "authuser_not_found" },
      );
    }
  }
  if (requestedEmail && probedEmail && requestedEmail !== probedEmail) {
    throw new UpstreamError(
      `Cookie 当前指向 ${probedEmail}，不是填写的 ${requestedEmail}。` +
        `同一浏览器的多个 Google 账号共用一份 Cookie，只换邮箱不会换号；请用 /u/N 选择账号后重新推送。`,
      { status: 409, code: "account_mismatch" },
    );
  }
  const resolvedEmail = requestedEmail || probedEmail;
  // Best-effort: persist the real picker catalog so the model list is available
  // before the first chat request. A transient failure must not block import.
  let catalog = null;
  try {
    catalog = await fetchWebModelCatalog(new GoogleWebSession({ cookie: raw, authuser: index }));
  } catch (error) {
    logWarn(`web catalog import skipped: ${error.message}`);
  }
  const accountKey = webAccountKey(raw);
  adoptLegacyWebAccount(accountKey, index, resolvedEmail);
  const before = store.credentials().length;
  const credential = store.upsertCredential({
    type: "webg-gateway",
    group: "webg-gateway",
    email: resolvedEmail,
    label,
    authuser: index,
    webCookie: raw,
    accountKey,
    status: "active",
    lastError: null,
    webCatalog: catalog ? serializeCatalog(catalog) : null,
    webCatalogAt: catalog ? new Date(catalog.checkedAt).toISOString() : null,
  });
  return {
    ok: true,
    credential,
    probe: { status: probe.status, cookies: probe.cookieCount, email: probedEmail, authuser: index },
    created: store.credentials().length > before,
    accountTag: credential.accountTag || "",
  };
}

/**
 * Import an AI Studio session (email + aistudio.google.com cookie). The cookie
 * is validated against ListModels/GetAiStudioBenefitTier before it is stored;
 * the returned catalog is what `/v1/models` advertises for this account.
 */
export async function importAistudio({ email = "", cookie, label = "" }) {
  const raw = String(cookie || "").trim();
  if (!raw) throw new UpstreamError("缺少 Cookie 内容", { status: 400, code: "empty_cookie" });
  const prepared = prepareCookies(raw);
  if (!prepared.ok) {
    throw new UpstreamError(
      `Cookie 缺少必要字段（${prepared.missing.join(", ")}）：请从已登录的 aistudio.google.com 复制完整 Cookie`,
      { status: 400, code: "cookie_incomplete" },
    );
  }
  const account = await fetchAiStudioAccount({ cookie: prepared.header });
  if (!account.ok) {
    throw new UpstreamError(account.error || "AI Studio Cookie 校验失败", { status: 400, code: "cookie_rejected" });
  }
  const accountKey = webAccountKey(prepared.header);
  const before = store.credentials().length;
  const credential = store.upsertCredential({
    type: "aistudio",
    group: "pggo",
    email,
    label,
    cookie: prepared.header,
    accountKey,
    tier: account.tier,
    tierLabel: account.tierLabel,
    benefit: account.benefit,
    models: account.models,
    projectId: "aistudio",
    status: "active",
    lastError: null,
  });
  return {
    ok: true,
    credential,
    account: { tier: account.tierLabel || "Free", models: account.models },
    created: store.credentials().length > before,
    accountTag: credential.accountTag || "",
  };
}
