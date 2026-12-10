# WebGate 账号同步（Chrome / Edge 扩展）

把浏览器里当前登录的 **Gemini 网页版**账号 Cookie 推送到自建 `webg-gateway`，不用再开 DevTools 抠 Cookie。

它解决的核心问题是**多账号串号**：同一个浏览器里的所有 Google 账号共用一份 Cookie，Google 只靠 URL 里的 `/u/N` 决定这次请求用哪个账号。只复制 Cookie 不复制索引，第二个账号就会覆盖成第一个账号。这个扩展会同时读取：

- 完整的 Cookie（含 HttpOnly 的 `SID` / `__Secure-1PSID`，从 `chrome.cookies` 读，不经过 `document.cookie`）；
- 当前页面的 `/u/N` 索引（从地址栏解析）；
- 页面上真实登录的邮箱（`WIZ_global_data.oPEP7c`，读不到时退回账号按钮的 aria-label）。

网关会拿邮箱和 `/u/N` 再核对一次，对不上就拒绝导入，不会静默覆盖旧号。

## 安装

1. 打开 `chrome://extensions`（Edge 是 `edge://extensions`）。
2. 右上角打开「开发者模式」。
3. 点「加载已解压的扩展程序」，选择本目录（`webg-gateway/extension`）。
4. 建议把扩展固定到工具栏。

没有构建步骤，也不需要 npm。

## 使用

1. 浏览器打开 <https://gemini.google.com> 并登录要用的账号。
2. 点扩展图标，填写：
   - **网关地址**：例如 `http://127.0.0.1:8787`；部署在别处就填你的域名（只填到端口，不要带 `/admin/`）。
   - **管理密码**：网关的 `ADMIN_PASSWORD`，或面板里设置的管理员密码。
3. 点「保存并测试连接」，状态变成「已连接」。
4. 点「同步当前标签」。面板「凭证」里会出现一条带 `/u/N` 的网页版凭证。

### 多账号 / 切号

- 在 Gemini 里切到另一个账号后，地址会变成 `gemini.google.com/u/1/app`（或 `/u/2`）。点「同步当前标签」，扩展会带上新的索引和邮箱，网关**新增/更新对应的那条**，不会覆盖 `/u/0` 的旧号。
- 打开「自动同步」后，切换或刷新 Gemini 标签会自动推一次；另外每 10 分钟同步一次所有已打开的 Gemini 标签。
- 扩展只同步**当前打开的标签**，不会去扫描没打开过的账号。把每个账号各打开一次、各同步一次，之后网关会一直保留它们（Cookie 失效时再打开对应账号同步）。
- 同一个账号在不同窗口/标签里打开多次，扩展会按 `索引 + 邮箱` 去重，只推一次。

### 为什么不用 OAuth

`gemini.google.com` 的网页接口只认浏览器 Cookie，Google 没有给网页版开放 OAuth client/scope；标准 OAuth 拿到的 bearer 调不了网页版的 `StreamGenerate`。服务端用 master token 换 Cookie 的路径也已经被 Google 拒绝（见仓库 `docs/04-常见问题.md` 的 Q6）。所以网页版只能从浏览器拿 Cookie；这个扩展把「拿 Cookie」这一步自动化，并补上了多账号最容易错的索引。

## 权限

| 权限 | 用途 |
| --- | --- |
| `cookies` | 读取 `gemini.google.com` 的 Cookie（含 HttpOnly） |
| `scripting` + `https://gemini.google.com/*` | 在页面里读当前登录邮箱，只读，不改页面 |
| `tabs` | 找到当前/所有已打开的 Gemini 标签 |
| `storage` | 保存网关地址、管理密码、上次同步结果 |
| `alarms` | 定时自动同步 |
| `http://127.0.0.1/*`、`http://localhost/*` | 访问本机网关 |
| 可选 `https://*/*`、`http://*/*` | 第一次填其他网关域名时由 Chrome 弹窗授权，只授权该域名 |

管理密码保存在 `chrome.storage.local`，没有加密。扩展只把 Cookie 发给你填的网关地址，不会发给第三方；但 **Cookie 等价于账号的网页权限**，请只推送到自己部署的实例。远程网关建议上 HTTPS，不要在公共电脑上保存管理密码。

## 常见错误

| 提示 | 含义 / 处理 |
| --- | --- |
| `管理密码不对` | `ADMIN_PASSWORD` 或面板密码不对；改完点「保存并测试连接」 |
| `网关没有这个接口` | 网关版本旧，先升级 `webg-gateway`（需要带 `authuser` 的版本） |
| `连不上网关` | 地址/端口不对、网关没启动、HTTPS 自签证书被拒；本机用 `http://127.0.0.1:8787` |
| `account_mismatch` | 页面上的邮箱和网关里这条凭证对不上。通常是切号后页面还没刷新；刷新 Gemini 再同步。扩展会自动重读一次页面并重试 |
| `authuser_not_found` | `/u/N` 在 Cookie 里不存在，Google 静默回落到了默认账号。先在浏览器切到该账号，确认地址栏是 `/u/N/app` 且左上角是目标邮箱，再同步 |
| `account_unverified` | 页面读不到邮箱（没登录完/页面结构变了）。刷新 Gemini，确认能正常对话后再试 |
| 无痕窗口不同步 | 扩展默认不能读无痕 Cookie；在扩展详情里打开「在无痕模式下启用」并在无痕窗口里打开扩展，或改用普通窗口 |

## 打包

```bash
cd webg-gateway/extension
zip -r ../webg-gateway-extension-1.0.0.zip .
```

Chrome 不能直接安装 zip；对方解压后按上面的「加载已解压的扩展程序」安装。商店发布需要另外准备商店资料和审核。
