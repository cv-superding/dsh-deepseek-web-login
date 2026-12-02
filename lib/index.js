import { createRequire } from "node:module";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
//#region src/auth-status.ts
/** 登录状态判据：无 Node/宿主依赖，供主机和设置页共用。 */
function hasRestrictionReason(text) {
	return /(?:user|account)[_\s]+is[_\s]+(?:muted|banned)|risk[_\s]+device|violation\s+of\s+user\s+polic|禁言|(?:账户|账号|访问).{0,8}(?:受限|停用|封禁)/i.test(text);
}
/** 403 是访问被拒，不等于 token 失效；只有明确的凭证失效原因才建议重登。 */
function isAuthFailureMessage(message) {
	let text = String(message ?? "");
	if (/HTTP\s*401\b/i.test(text)) return true;
	if (!text || hasRestrictionReason(text)) return false;
	if (/HTTP\s*403\b/i.test(text)) text = text.split(" —— ")[0];
	if (/authorization failed|invalid token|unauthori[sz]ed/i.test(text)) return true;
	if (/授权失败|凭证(?:已)?(?:失效|无效|过期)/.test(text)) return true;
	if (/登录(态|状态)?[^。；;]{0,8}(过期|失效|无效)/.test(text)) return true;
	return /HTTP\s*401\b/i.test(text);
}
function isAccessRestrictedMessage(message) {
	const text = String(message ?? "");
	return hasRestrictionReason(text) || /HTTP\s*403\b/i.test(text) && !isAuthFailureMessage(text);
}
/** 已知访问限制期间不自动重登；无解除时间时，等一次明确成功的只读复查。 */
function hasKnownRestriction(record, now = Date.now()) {
	if (record?.limit && record.limit.untilMs > now) return true;
	const failure = record?.lastCheckError;
	return !!failure && failure.at >= (record?.lastVerifiedAt ?? "") && isAccessRestrictedMessage(failure.message);
}
/** 身份校验成功不代表限制解除；缺少限制字段时保留已知限制，只在明确解除后清除。 */
function restrictionCheckError(previous, limit, at) {
	if (limit?.muted) return {
		at,
		message: "账号访问受限，请等待服务限制解除后复查"
	};
	if (!limit && previous && isAccessRestrictedMessage(previous.message)) return {
		...previous,
		at
	};
}
function checkErrorKind(message) {
	return isAuthFailureMessage(message) ? "auth" : isAccessRestrictedMessage(message) ? "restricted" : "transport";
}
//#endregion
//#region src/cookies.ts
/**
* 归一化一个 cookie 的过期形态。两种来源的字段名不同，这里统一。
*
* 判定顺序：显式 `session === true` 优先；否则看 `expires` / `expirationDate`。
* 缺失、非数、`<= 0` **一律当会话级** —— CDP 对会话级给的就是 `-1`，
* 而"0"在 Unix epoch 里也毫无意义，当成有效时间会算出 1970 年。
*/
function readCookieExpiry(raw) {
	if (!raw || typeof raw !== "object") return { session: true };
	if (raw.session === true) return { session: true };
	const seconds = Number(raw.expires ?? raw.expirationDate);
	if (!Number.isFinite(seconds) || seconds <= 0) return { session: true };
	return {
		session: false,
		expiresAt: Math.round(seconds * 1e3)
	};
}
/**
* 从任意来源的 cookie 数组里挑出目标域的，转成 `CookieMeta`。
*
* ⚠️ `filter` 由调用方给出、且**必须与该处拼 cookie 头的过滤条件逐字一致**：
* 这些元信息要描述的正是"请求里实际带上的那批 cookie"。两条捕获路径原本的过滤条件
* 不同（真实浏览器那条用 `deepseek`，Electron 那条用 `deepseek.com`），
* 这里刻意不强行统一 —— 统一就等于改了请求头内容，而那个改动是没法靠单测兜住的。
*/
function pickCookieMeta(cookies, filter) {
	const out = [];
	for (const raw of cookies ?? []) {
		const name = typeof raw?.name === "string" ? raw.name : "";
		if (!name) continue;
		const domain = String(raw?.domain ?? "");
		if (!filter(domain)) continue;
		const { session, expiresAt } = readCookieExpiry(raw);
		out.push({
			name,
			domain,
			session,
			...expiresAt !== void 0 ? { expiresAt } : {}
		});
	}
	return out;
}
/**
* 规整"已经归一化过"的 `CookieMeta` 数组（从磁盘读账号记录时用）。
* 形状不对的条目直接丢掉，不抛错 —— 一份坏记录不该让整个账号库读不出来。
*/
function normalizeCookieMetaList(raw) {
	if (!Array.isArray(raw)) return void 0;
	const out = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const name = typeof item.name === "string" ? item.name : "";
		if (!name) continue;
		const expiresRaw = Number(item.expiresAt);
		const hasExpiry = Number.isFinite(expiresRaw) && expiresRaw > 0;
		const session = item.session === true || !hasExpiry;
		out.push({
			name,
			domain: typeof item.domain === "string" ? item.domain : "",
			session,
			...session ? {} : { expiresAt: Math.round(expiresRaw) }
		});
	}
	return out.length > 0 ? out : void 0;
}
/**
* 汇总结论。**没有记录时返回 `undefined`**（而不是全 0 的对象）——
* 调用方要区分"没采到过期信息"（老记录 / 手动粘 token）和"采到了、全是会话级"，
* 这两种情况的界面文案完全不同。
*/
function summarizeCookieLife(metas, now = Date.now()) {
	const list = metas ?? [];
	if (list.length === 0) return void 0;
	const persistent = list.filter((item) => !item.session && Number.isFinite(item.expiresAt));
	let latest;
	for (const item of persistent) {
		const expiresAt = item.expiresAt;
		if (!latest || expiresAt > latest.expiresAt) latest = {
			name: item.name,
			expiresAt,
			daysLeft: (expiresAt - now) / 864e5
		};
	}
	return {
		total: list.length,
		sessionCount: list.length - persistent.length,
		persistentCount: persistent.length,
		...latest ? { latest } : {}
	};
}
//#endregion
//#region src/paths.ts
/**
* 路径解析 —— 单独成文件，避免 auth.ts ↔ accounts.ts 互相 import 形成环。
*
* 约定：插件的所有本地状态都放在 `${DSH_HOME || ~/.dsh}/web-login/` 下，
* **不进 settings/credentials 缝合口** —— 那里是通用配置面，不适合放网页端凭证。
*/
/** DSH 主目录（与生态一致的解析顺序）。 */
function resolveDshHome() {
	return process.env.DSH_HOME || join(homedir(), ".dsh");
}
/** 插件自己的状态目录。 */
function webLoginDir() {
	return join(resolveDshHome(), "web-login");
}
/**
* 旧版单账号凭证文件（0.1.25 及以前只有这一个账号）。
* 现在改为账号库，但**这个路径仍然要认得** —— 用来做一次性迁移。
*/
function legacyAuthFilePath() {
	return join(webLoginDir(), "deepseek-auth.json");
}
//#endregion
//#region src/accounts.ts
/**
* 账号库 —— 把「一个账号」升级成「一库账号，一键切换」。
*
* ## 为什么要做（2026-09-12，借鉴 workbuddy-switch）
*
* 原来只有一份凭证文件（`deepseek-auth.json`），换号的代价是：
* **退出 → 清除浏览器分区 → 重新登录 → 等它捕获**，期间原来的号也回不去了。
* 参考项目把"账号"当成一等公民管理（账号卡片、状态、临期高亮、导入导出），
* 这里把其中适用的部分搬过来：**多账号并存 + 一键切换 + 导入导出**。
*
* 目录结构：
* ```
* <DSH_HOME>/web-login/
*   ├── accounts.json            # 索引：{ activeId }（顺序与展示信息都在各账号文件里）
*   ├── accounts/acc_xxxx.json   # 每个账号一份（WebAuth + 元信息），原子写 + 0600
*   └── deepseek-auth.json       # 旧版单账号文件（只用于首次迁移）
* ```
*
* ## ⚠️ 风险提示（必须让使用者看见，不只是写在文档里）
*
* 账号库让"换号"变得很容易，而**用多账号轮换规避单账号限流，是有代价的**：
*
*  1. 同一服务商会把多账号**关联**起来（同设备、同 IP、同指纹、彼此相近的行为模式）。
*     一旦被判定为"同一人的多开小号"，处置通常比单账号超频更重，且可能波及**全部**关联账号。
*  2. 因此本插件**默认只用手动切换**；自动轮换作为**可选**提供 ——
*     「防风控」页有滑块（按时间均衡轮换），但**默认关闭**。
*     开了它就是在拿"降低机器特征"换"摊薄单账号密度"：
*     真人不会在几分钟内换一个账号继续发消息，自动换号是极强的机器行为特征，
*     与本插件在传输层/间隔/会话清理上"降低机器可识别性"的努力**直接冲突**。
*     而且判据**只看时间、不看限流状态**："一被限流就换"会让同一出口 IP 上多号交替活跃，
*     更像有组织的规避 —— 那是加剧关联，不是分散。
*  3. 账号库里的每个文件都含**可完整登录的凭证**（token + cookie）。
*     导出的备份文件同样是明文 —— 分享给别人等于把账号给出去。
*
* 换句话说：这个功能的目标是「**在你自己的多个正常账号之间切换得更省事**」
* （比如工作号/个人号），**不是**「靠轮换把限流绕过去」。
*/
const INDEX_VERSION = 1;
/**
* 判断账号是用**邮箱**还是**手机号**注册/登录的（只用于展示）。
*
* 为什么要这个：多号并存时列表里只有一串脱敏标识（`davi***+w4@gmail.com` / `183******78`），
* 用户要求标出来是邮箱号还是手机号。
*
* 判据顺序（**先看显式字段，再退到形态**）：
*  1. 记录里若带了 `email` / `mobile_number`（新版本捕获会写），直接用 —— 最准。
*  2. 老记录只有服务端给的 `display` 一个字符串 ⇒ 按形态判：含 `@` = 邮箱；
*     数字形态 = 手机号。⚠️ 门槛不能按"至少 6 位数字"来 —— 服务端给的是**脱敏**串，
*     `183******78` 去掉星号只剩 **5 位**数字（实测踩到，用例抓出来的）。所以判据是
*     「**带掩码星号**且 ≥5 位数字」或「纯数字且 ≥7 位」。
*  3. 都不像 ⇒ `unknown`（界面不显示标志，别瞎猜）。
*
* ⚠️ 已知边界：服务端**只给一个 display**（`pickUserDisplay` 优先邮箱），所以"邮箱和手机都绑了"
* 的账号会被标成邮箱 —— 我们手上没有足够信息区分，与其编一个不如如实只标能确定的那个。
*/
function identifierKindOf(user) {
	const text = (v) => typeof v === "string" ? v.trim() : "";
	if (text(user?.email)) return "email";
	if (text(user?.mobile_number) || text(user?.mobile)) return "mobile";
	const display = text(user?.display);
	if (!display) return "unknown";
	if (display.includes("@")) return "email";
	const digits = display.replace(/[^0-9]/g, "");
	const masked = display.includes("*");
	if (digits.length >= 5 && (masked || digits.length >= 7)) return "mobile";
	return "unknown";
}
function accountsDir() {
	return join(webLoginDir(), "accounts");
}
function accountsIndexPath() {
	return join(webLoginDir(), "accounts.json");
}
function assertSafeAccountId(id) {
	const text = String(id ?? "");
	if (!text || text.includes("\0") || text === "." || text === ".." || /[/\\]/.test(text)) throw new Error(`账号 id 不合法（含路径分隔符或相对路径段）：${JSON.stringify(text)}`);
	return text;
}
function accountFilePath(id) {
	return join(accountsDir(), `${assertSafeAccountId(id)}.json`);
}
/** 新账号 id。用随机 id 而不是 token 哈希：token 会刷新，id 不该跟着变。 */
function newAccountId() {
	return `acc_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
}
/** 原子写（临时文件 + 替换），非 Windows 下收紧权限到 0600。 */
function writeJsonAtomic(file, value) {
	mkdirSync(join(file, ".."), { recursive: true });
	const tmp = `${file}.tmp-${process.pid}`;
	writeFileSync(tmp, JSON.stringify(value, null, 2), {
		encoding: "utf8",
		mode: 384
	});
	try {
		renameSync(tmp, file);
	} catch (error) {
		try {
			rmSync(tmp, { force: true });
		} catch {}
		throw error;
	}
	if (process.platform !== "win32") try {
		chmodSync(file, 384);
	} catch {}
}
function readJson(file) {
	try {
		if (!existsSync(file)) return void 0;
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return;
	}
}
function readIndex() {
	const parsed = readJson(accountsIndexPath());
	return {
		version: INDEX_VERSION,
		...typeof parsed?.activeId === "string" && parsed.activeId ? { activeId: parsed.activeId } : {}
	};
}
function writeIndex(index) {
	writeJsonAtomic(accountsIndexPath(), {
		version: INDEX_VERSION,
		...index.activeId ? { activeId: index.activeId } : {}
	});
}
/**
* 规整两个"校验失败"标记，并把**旧版本写错位置**的值迁过来（0.6.6）。
*
* 为什么需要迁移：0.6.5 及以前"探活失败就写 `lastVerifyError`"，而网络类失败占多数 ——
* 2026-09-29 实测整库 9/9 都是 `fetch failed`（真因在 cause 里：`net::ERR_NETWORK_IO_SUSPENDED`，
* 机器休眠网络挂起），可读它的三处（徽章 / 账号轮换 / 重登是否清登录态）都当"这个号要重登"。
* 读的时候就把非授权类的值挪到 `lastCheckError`：老库不用等下一次探活自愈，也不丢信息。
*/
function migrateFailMarkers(raw) {
	const marker = (value) => value && typeof value.at === "string" ? {
		at: value.at,
		message: String(value.message ?? "")
	} : void 0;
	const verify = marker(raw?.lastVerifyError);
	const check = marker(raw?.lastCheckError);
	const verifyIsAuth = verify ? isAuthFailureMessage(verify.message) : false;
	const out = {};
	if (verify && verifyIsAuth) out.lastVerifyError = verify;
	if (check) out.lastCheckError = check;
	else if (verify && !verifyIsAuth) out.lastCheckError = verify;
	return out;
}
/** 把任意对象规整成 AccountRecord（缺字段补默认值；凭证无效返回 undefined）。 */
function normalizeRecord(raw, fallbackId) {
	if (!raw || typeof raw !== "object") return void 0;
	const token = typeof raw.token === "string" ? raw.token : "";
	if (!token) return void 0;
	return {
		id: typeof raw.id === "string" && raw.id ? raw.id : fallbackId ?? newAccountId(),
		token,
		cookie: typeof raw.cookie === "string" ? raw.cookie : "",
		hifDliq: typeof raw.hifDliq === "string" ? raw.hifDliq : "",
		hifLeim: typeof raw.hifLeim === "string" ? raw.hifLeim : "",
		wasmUrl: typeof raw.wasmUrl === "string" ? raw.wasmUrl : "",
		userAgent: typeof raw.userAgent === "string" ? raw.userAgent : "",
		...raw.extraHeaders && typeof raw.extraHeaders === "object" ? { extraHeaders: raw.extraHeaders } : {},
		capturedAt: typeof raw.capturedAt === "string" ? raw.capturedAt : "",
		...raw.unverified === true ? { unverified: true } : {},
		...raw.user && typeof raw.user === "object" ? { user: raw.user } : {},
		...(() => {
			const meta = normalizeCookieMetaList(raw.cookieMeta);
			return meta ? { cookieMeta: meta } : {};
		})(),
		...typeof raw.label === "string" && raw.label ? { label: raw.label } : {},
		...typeof raw.groupId === "string" && raw.groupId ? { groupId: raw.groupId } : {},
		...typeof raw.serverId === "string" && raw.serverId ? { serverId: raw.serverId } : {},
		...typeof raw.lastVerifiedAt === "string" ? { lastVerifiedAt: raw.lastVerifiedAt } : {},
		...migrateFailMarkers(raw),
		...raw.limit && Number.isFinite(raw.limit?.untilMs) ? { limit: {
			untilMs: Number(raw.limit.untilMs),
			observedAt: String(raw.limit.observedAt ?? "")
		} } : {}
	};
}
/** 库里全部账号，按捕获时间倒序（最近捕获的在前）。 */
function listAccounts() {
	let names = [];
	try {
		names = readdirSync(accountsDir()).filter((name) => name.endsWith(".json") && !name.includes(".tmp-"));
	} catch {
		return [];
	}
	const records = [];
	for (const name of names) {
		const id = name.replace(/\.json$/, "");
		let record;
		try {
			record = normalizeRecord(readJson(accountFilePath(id)), id);
		} catch {
			continue;
		}
		if (record) records.push(record);
	}
	records.sort((a, b) => String(b.capturedAt).localeCompare(String(a.capturedAt)));
	return records;
}
function readAccount(id) {
	if (!id) return void 0;
	return normalizeRecord(readJson(accountFilePath(id)), id);
}
function saveAccount(record) {
	writeJsonAtomic(accountFilePath(record.id), record);
}
function activeAccountId() {
	const { activeId } = readIndex();
	if (!activeId) return void 0;
	try {
		return existsSync(accountFilePath(activeId)) ? activeId : void 0;
	} catch {
		return;
	}
}
/** 当前生效的账号（没有就返回 undefined）。 */
function activeAccount() {
	const id = activeAccountId();
	return id ? readAccount(id) : void 0;
}
function setActiveAccount(id) {
	if (!existsSync(accountFilePath(id))) return false;
	writeIndex({ activeId: id });
	return true;
}
function clearActiveAccount() {
	writeIndex({});
}
function updateAccount(id, patch) {
	const current = readAccount(id);
	if (!current) return void 0;
	const next = normalizeRecord({
		...current,
		...patch,
		id
	}, id);
	if (!next) return void 0;
	saveAccount(next);
	return next;
}
/**
* 从账号库里移除一个账号（**删除凭证文件**）。
*
* 为什么不学其它可逆操作"改名留档"：这里存的是**可完整登录的凭证**，
* 「退出/移除」的语义就是"这份凭证不该再留在磁盘上" ——
* 留一个 `.removed-<时间>` 的明文备份会让"已登出"变成谎话（安全上的倒退）。
* 误删的保护交给两件事：界面上**二次确认**，以及账号库**导出备份**。
*/
function removeAccount(id) {
	const file = accountFilePath(id);
	if (!existsSync(file)) return false;
	try {
		rmSync(file, { force: true });
	} catch {
		return false;
	}
	if (readIndex().activeId === id) clearActiveAccount();
	return true;
}
/**
* 写入/更新一个账号的凭证（登录捕获、手动粘贴 token 都走这里）。
*
* 去重顺序：
*  1. 有 `serverId` 且库里已有同 `serverId` → **更新那一条**（同一账号重新捕获）；
*  2. 否则 token 完全相同的记录 → 更新（serverId 还没拿到的场景）；
*  3. 都没有 → 新增。
*
* ⚠️ **凭证字段一律以本次传入的为准，不做合并**：调用方（例如登录流程）用
* `writeAuth({ ...auth, unverified: true })` 表示"这次没校验成功"，
* 若沿用旧记录的字段，这条 `unverified` 会永远粘住、再也清不掉。
* 需要跨次保留的只有元信息（备注名/探活时间/限制状态），所以只挑那几个字段继承。
*/
function upsertAccount(auth, patch = {}) {
	const incoming = auth;
	const serverId = patch.serverId ?? incoming.serverId;
	const all = listAccounts();
	const existing = (patch.id ? all.find((item) => item.id === patch.id) : void 0) ?? (serverId ? all.find((item) => item.serverId && item.serverId === serverId) : void 0) ?? (serverId ? all.find((item) => !item.serverId && item.user?.id === serverId) : void 0) ?? all.find((item) => item.token === auth.token);
	const id = patch.id ?? existing?.id ?? newAccountId();
	const carried = {};
	for (const key of [
		"label",
		"groupId",
		"serverId",
		"lastVerifiedAt",
		"lastVerifyError",
		"lastCheckError",
		"limit"
	]) {
		const value = patch[key] ?? incoming[key] ?? existing?.[key];
		if (value !== void 0) carried[key] = value;
	}
	const userFromPatch = patch?.user;
	const userFromIncoming = incoming?.user;
	const mergedUser = {
		...existing?.user ?? {},
		...userFromIncoming && typeof userFromIncoming === "object" ? userFromIncoming : {},
		...userFromPatch && typeof userFromPatch === "object" ? userFromPatch : {}
	};
	if (Object.keys(mergedUser).length > 0) carried.user = mergedUser;
	const record = normalizeRecord({
		...auth,
		...carried,
		id
	}, id);
	saveAccount(record);
	return record;
}
/**
* 打包一份导出数据（含明文凭证 —— 调用方必须把风险讲给用户）。
*
* ⚠️ 这条数据现在有两条出口，安全姿态不同：
*   1. `exportAccountsToFile()` + `POST /accounts/export`：**凭证不出宿主**，
*      宿主自己写盘、只回传路径。始终保留，是回退路径。
*   2. `POST /accounts/export-json`：把内容交给界面，由界面弹系统「另存为」写盘。
*      为了让用户能自己选保存位置，这条路躲不开（理由见 index.ts 里那个路由的注释）。
*/
function exportAccounts() {
	return {
		version: INDEX_VERSION,
		exportedAt: (/* @__PURE__ */ new Date()).toISOString(),
		warning: "此文件含可完整登录的凭证（token + cookie），等同于账号本身，请勿分享或提交到仓库",
		accounts: listAccounts()
	};
}
/**
* 导出到**插件目录下的文件**并返回路径（`<web-login>/exports/accounts-<时间戳>.json`）。
*
* 这是回退路径：界面拿不到系统「另存为」（宿主未注入 File System Access、
* 或弹框被平台拒绝）时用它，保证导出功能永不失效。
* 优点是明文凭证不进 HTTP 响应体，只把**路径**回给界面。
*/
function exportAccountsToFile() {
	const stamp = (/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-");
	const file = join(webLoginDir(), "exports", `accounts-${stamp}.json`);
	writeJsonAtomic(file, exportAccounts());
	return {
		path: file,
		count: listAccounts().length
	};
}
/**
* 导入（校验 + 去重 + 补 id）。返回新增/更新数量。
*
* ⚠️ **绝不相信备份文件自报的 `id`**（2026-09-13 第二轮审计 N01）：
* 旧实现用 `normalizeRecord(raw)` 时**不传 fallbackId 根本不生效** ——
* `normalizeRecord` 内部仍是 `raw.id ?? fallbackId ?? newAccountId()`，
* 于是备份里写同一个 `id` 的两条不同 token 账号会**互相覆盖**（不需要路径穿越）。
* 现在导入一律**生成本地主键**，只有 token 命中才允许更新已有账号。
*
* `serverId` 同样不用于匹配：它是**备份自报**字段，不能拿它授权覆盖不同 token 的账号。
* 代价：同账号刷新 token 的备份会多出一条，需要用户手动确认合并 —— 但保护了旧凭证。
*
* 上限 500 条，避免一次导入触发对全库的重复扫描；整批非事务，中途磁盘失败可能部分导入。
*/
function importAccounts(payload) {
	const list = Array.isArray(payload) ? payload : payload?.accounts;
	if (!Array.isArray(list)) return {
		imported: 0,
		updated: 0,
		skipped: 0
	};
	if (list.length > 500) throw new RangeError(`每批最多导入 500 个账号`);
	const records = listAccounts();
	const ids = new Set(records.map((r) => r.id));
	const tokens = new Map(records.map((r) => [r.token, r]));
	let imported = 0;
	let updated = 0;
	let skipped = 0;
	for (const raw of list) {
		const candidate = normalizeRecord(raw);
		if (!candidate) {
			skipped += 1;
			continue;
		}
		const matched = tokens.get(candidate.token);
		let record;
		if (matched) {
			record = {
				...matched,
				...candidate,
				id: matched.id,
				label: candidate.label ?? matched.label
			};
			updated += 1;
		} else {
			let id;
			do
				id = newAccountId();
			while (ids.has(id));
			ids.add(id);
			record = {
				...candidate,
				id
			};
			imported += 1;
		}
		saveAccount(record);
		tokens.set(record.token, record);
	}
	if (!activeAccountId()) {
		const first = listAccounts()[0];
		if (first) setActiveAccount(first.id);
	}
	return {
		imported,
		updated,
		skipped
	};
}
/**
* 迁移指针：最近一次迁移是否**完整**完成（失败原因留给调用方记日志）。
*
* 为什么需要它（审计 F21）：以前迁移把旧文件 `rename` 成 `.migrated-<时间戳>` **留档**，
* 于是"退出登录"删掉的是账号库里的记录，而那份**明文旧凭证**还躺在磁盘上、照样能登录 ——
* "已登出"就成了一句谎话。现在成功迁移后**删掉源文件**，失败必须能被看见，不能静默。
*/
let lastMigrationError;
/** 最近一次迁移的失败原因（undefined = 没有失败）。 */
function legacyMigrationError() {
	return lastMigrationError;
}
/**
* 一次性迁移：把 0.1.25 及以前的单账号文件搬进账号库。
*
* 旧文件在**确认新记录已落盘**之后被删除（不再留 `.migrated-*` 明文副本）。
* 返回迁移出的账号（没有则 undefined）；写入校验失败会抛错，由调用方记录。
*/
function migrateLegacyAuth() {
	const legacy = legacyAuthFilePath();
	const record = normalizeRecord(readJson(legacy));
	if (!record) return void 0;
	const existing = listAccounts().find((item) => item.token === record.token);
	const saved = existing ?? {
		...record,
		id: newAccountId()
	};
	if (!existing) saveAccount(saved);
	const verified = readAccount(saved.id);
	if (!verified || verified.token !== record.token) throw new Error("迁移写入验证失败：账号库里的记录与旧凭证不一致");
	rmSync(legacy);
	lastMigrationError = void 0;
	if (!activeAccountId()) setActiveAccount(saved.id);
	return saved;
}
/** 迁移只在"库为空 且 旧文件在"时跑一次。 */
function migrateLegacyAuthIfNeeded() {
	try {
		if (listAccounts().length > 0) return void 0;
		if (!existsSync(legacyAuthFilePath())) return void 0;
		return migrateLegacyAuth();
	} catch (error) {
		lastMigrationError = `旧凭证未清除，迁移未完整完成：${error?.message ?? error}`;
		return;
	}
}
/** 账号展示名：备注名优先，其次掩码账号，再次 id。 */
function accountTitle(record, mask) {
	if (record.label) return record.label;
	const display = record.user?.display || record.user?.id || "";
	if (!display) return `未识别账号（${record.id.replace(/^acc_/, "").slice(0, 8)}）`;
	return mask(display);
}
/** 库文件体积（供界面提示"账号库占用"，也便于发现异常膨胀）。 */
function accountsFootprint() {
	let bytes = 0;
	let count = 0;
	try {
		for (const name of readdirSync(accountsDir())) {
			if (!name.endsWith(".json") || name.includes(".tmp-")) continue;
			count += 1;
			try {
				bytes += statSync(join(accountsDir(), name)).size;
			} catch {}
		}
	} catch {}
	return {
		count,
		bytes
	};
}
//#endregion
//#region src/auth.ts
/**
* 捕获到的凭证有没有「信息偏少」的迹象。返回 undefined = 没发现。
*
* 判据刻意保守：**cookie 与 extraHeaders 同时为空**才算 ——
* 不把"cookie 为空"单独当缺陷，因为鉴权只用 token（见 WebAuth.cookieMeta 的实测结论），
* 手工粘 token 的账号本来就没有 cookie。两者同时为空，才说明"这次捕获几乎什么都没抄到"。
*
* 2026-09-21 的现场：`acc_2df7cf2f` 正是 cookie 与 extraHeaders 双空，
* 且它 `capturedAt` 刷新后 19 秒就撞了 `code 9 / invalid ref file id`。
* ⚠️ 但这只是**时间相关**，不是已证实的因果 —— 所以这里只留痕，不据此阻断。
*
* 2026-10-02 补一条：**抓到了头、但里面没有 `x-device-id`** 也算缺陷。
* 依据：真实捕获（同日 03:42Z）里 `x-device-id` 是一个 UUID（数美设备指纹），
* 且上游对"缺少浏览器设备指纹"会直接返回 `biz_code=11 / RISK_DEVICE_DETECTED`。
* 所以缺了它就不是"信息少一点"，而是**会被风控判定**。
* ⚠️ 只覆盖"有头但缺这一项"；`extraHeaders` 整个为空的手工粘 token 路径**故意不碰**
* （那条路本来就没有任何浏览器头，是既有设计，另议）。
*/
function captureDefect(auth) {
	if (!String(auth.token ?? "").trim()) return void 0;
	const hasCookie = !!String(auth.cookie ?? "").trim();
	const headers = auth.extraHeaders ?? {};
	const hasHeaders = Object.keys(headers).length > 0;
	if (!hasCookie && !hasHeaders) return "本次捕获只拿到 token（cookie 与请求头都为空）—— 若之后出现图片引用被拒（code 9）之类的异常，优先怀疑这份凭证";
	if (hasHeaders && !String(headers["x-device-id"] ?? "").trim()) return "本次捕获的请求头里没有 x-device-id（数美设备指纹）—— 上游对\"缺少浏览器设备指纹\"会直接判 RISK_DEVICE_DETECTED（biz_code=11），建议重新登录一次把这份凭证补全";
}
/** 当前生效的登录凭证（没有选择账号 → undefined）。 */
function readAuth() {
	return activeAccount();
}
/**
* 写入/更新凭证。
*
* 语义：**写进去的那个就是接下来要用的那个** —— 所有调用点（浏览器捕获、
* 手动粘 token、登录流程回填账号信息）表达的都是这个意思，所以这里顺带把它设为当前账号。
* 同一个账号重复写入会**更新原记录**（按 serverId / token 去重，见 accounts.upsertAccount）。
*/
function writeAuth(auth) {
	setActiveAccount(upsertAccount(auth).id);
}
/**
* 把「**可信校验**得到的身份」归一进凭证：`user.id` → `serverId`（去重键）。
*
* ⚠️ 为什么必须有这一步（审计 F04）：库里按 `serverId` 去重（同账号重新登录 → 更新而不是新增），
* 但 `user.id` 原本只在登录时被塞进 `user` 字段、**从没写进 `serverId`** ——
* 于是 token 一刷新，去重键就失效，同一个号在库里堆成好几条：
* 真实登录路径上「两级去重」等于没接上（既有测试是手工传 `serverId` 才通过的）。
*
* 只在**服务端校验返回了身份**之后调用（浏览器捕获、分区恢复、手动 token、/status、探活）。
* 备份文件自报的 id 不在这里采信 —— 那条路径由 `importAccounts` 单独把关。
*/
function withVerifiedIdentity(auth, user) {
	const display = typeof user?.display === "string" && user.display ? user.display : void 0;
	const serverId = typeof user?.id === "string" && user.id ? user.id : void 0;
	return {
		...auth,
		unverified: void 0,
		...display || serverId ? { user: {
			...auth.user,
			...display ? { display } : {},
			...serverId ? { id: serverId } : {}
		} } : {},
		...serverId ? { serverId } : {}
	};
}
/**
* 已经在库里的记录：用**可信校验**的结果刷新它的元信息与身份键。
*
* 与 `withVerifiedIdentity` 的分工：那个用于「凭证还没落库/正在落库」，
* 这个用于「记录已经在库里」（例如 `/status` 的迟到校验、探活）。
* 两者都**不切换当前账号**、**不会新建记录** —— 审计 F05/N02 与 F04 是同一条纪律。
*
* 返回是否真的更新了（记录不存在、或 token 已变 → 什么都不做）。
*/
function refreshVerifiedIdentity(id, token, user) {
	const record = readAccount(id);
	if (!record || record.token !== token) return false;
	const display = typeof user?.display === "string" && user.display ? user.display : void 0;
	const serverId = typeof user?.id === "string" && user.id ? user.id : void 0;
	updateAccount(id, {
		...display || serverId ? { user: {
			...record.user,
			...display ? { display } : {},
			...serverId ? { id: serverId } : {}
		} } : {},
		...serverId ? { serverId } : {},
		unverified: void 0,
		lastVerifiedAt: (/* @__PURE__ */ new Date()).toISOString(),
		lastVerifyError: void 0
	});
	return true;
}
/**
* 退出登录：把当前账号从库里**移除**（并清掉当前指针）。
*
* 库里还有其它账号时**刻意不自动切换**：自动换号会让人以为"我只是登出了，
* 怎么又用上另一个号了"。界面会提示"账号库里还有 N 个，点「切换」即可使用"，
* 由人明确选择。
*/
function clearAuth() {
	const active = activeAccount();
	if (active) removeAccount(active.id);
	clearActiveAccount();
}
function hasUsableAuth(auth) {
	return !!auth && typeof auth.token === "string" && auth.token.length > 8;
}
/**
* 一条凭证校验失败的说明，是不是**授权类**失败（token 无效 / 过期）。
*
* 为什么必须分类（0.1.80）：`lastVerifyError` 里既有授权类失败，也有网络抖动
* （断网、超时、上游 5xx、429）。只有授权类才意味着"这份凭证真的不能用了" ——
* 把网络抖动也当成账号死了，**一次断网就会把健康账号锁住**。
* 所以这里用**白名单**：认不出来一律当"不是授权失败"（放行）。
* 代价不对等：漏拦只是白跑一轮请求（下面还有 AUTH 兜底），误拦是功能坏了。
*
* 实测会出现的几种失败串（见 probe.ts / index.ts 的写入点）：
*  · `Authorization Failed (invalid token)`（401 响应体）
*  · `users/current HTTP 401`（403 需明确的凭证失效原因，不能只看状态码）
*  · `DeepSeek 网页授权失败：… —— 登录态已过期或无效，请…重新登录`
* 反例（**必须放行**）：`fetch failed`、`The operation was aborted due to timeout`、
* `users/current HTTP 500`、`users/current HTTP 429`。
*/
/**
* 把错误（含 `cause` 链）串成一条**能看出原因**的说明。
*
* 为什么必须做（2026-09-29 现场）：面板上一排账号都显示「校验失败：fetch failed」，
* 但宿主日志里同一时刻的原文是 `net::ERR_NETWORK_IO_SUSPENDED`（机器休眠、网络被挂起）——
* 两条信息指向完全不同的处理方式，而我们只留了最外层的 `fetch failed`：
* 既看不出是 DNS / 连接被拒 / 还是网络挂起，也没法判断"该等网络恢复"还是"该重登"。
* WHATWG fetch 与 Electron 的 `net.fetch` 都会把真实原因塞在 `cause` 里（有时还有 `code`），
* 这里沿链取前 4 层拼起来，形如 `fetch failed ← net::ERR_NETWORK_IO_SUSPENDED`。
*
* ⚠️ 只在**展示 / 落盘说明**里用它，别拿它做判据 —— 判据请用 `isAuthFailureMessage`。
*/
function describeError(error) {
	const parts = [];
	const seen = /* @__PURE__ */ new Set();
	let current = error;
	for (let depth = 0; depth < 4 && current !== void 0 && current !== null; depth += 1) {
		const message = typeof current === "object" && typeof current.message === "string" ? current.message : String(current);
		const code = typeof current === "object" && typeof current.code === "string" ? String(current.code) : "";
		const text = [message, code && !message.includes(code) ? code : ""].filter(Boolean).join(" ");
		if (text && !seen.has(text)) {
			seen.add(text);
			parts.push(text);
		}
		current = typeof current === "object" ? current.cause : void 0;
	}
	return parts.join(" ← ") || "未知错误";
}
/**
* 账号此刻是不是处于「已知授权失效」状态；是则返回那条失败说明。
*
* 判据与探活保持一致（见 probe.ts 的 lastProbeFailed）：**失败时间晚于成功时间**
* 才算"当前处于失败态" —— 只看有没有 `lastVerifyError` 会把"失败过、后来成功了"
* 的账号误判成死的。
*
* ⚠️ `lastVerifiedAt` 缺省时用 `''` 参与比较：ISO 串与空串比必然为真（"2" > ""），
* 这正是想要的 —— 从没成功过 + 有授权类失败 ⇒ 就是失效。别改成 `?? 'undefined'`，
* 那个字符串以 'u' 开头，会把所有比较都判成假（这类比较的经典陷阱）。
*
* 为什么要做这件事（0.1.80，2026-09-21 现场）：探活在 22:42 就判定了 token 失效，
* 但**请求路径没人看这块牌子** ⇒ 22:50 还拿它去跑，14 张图逐个走一次 POW + 一次上传
* = 28 次注定失败的请求，直到撞 AUTH 才停。判据本身早就写好了（lastProbeFailed），
* 只是没有人调用它。
*/
function staleAuthRecord(record) {
	const failure = record?.lastVerifyError;
	if (!failure) return void 0;
	if (!(String(failure.at ?? "") > String(record?.lastVerifiedAt ?? ""))) return void 0;
	if (!isAuthFailureMessage(failure.message)) return void 0;
	return String(failure.message ?? "").trim() || "登录态已失效";
}
/**
* 解包页面读回的 token（兼容裸字符串与 AppKit 包装 JSON）。
*
* ⚠️ 两个必须守住的边界（都是实测形态）：
*  - 未登录时网页端返回的是 `{"value":null,"__version":"0"}` → 必须得到**空串**，
*    绝不能把字符串 "null" 当 token（否则会拿垃圾 token 去请求，报 40003 让人一头雾水）。
*  - 旧版本网页端存的是裸 token 字符串 → 原样返回。
*/
function unwrapStoredToken(raw) {
	const text = String(raw ?? "").trim();
	if (!text) return "";
	if (text.startsWith("{")) try {
		const parsed = JSON.parse(text);
		return typeof parsed?.value === "string" ? parsed.value.trim() : "";
	} catch {
		return "";
	}
	return text === "null" || text === "undefined" ? "" : text;
}
/** 掩码账号标识（保留可辨识部分，足以确认「是哪个号」而不泄露全量）。 */
function maskIdentifier(raw) {
	const value = String(raw || "").trim();
	if (!value) return "";
	if (value.includes("***")) return value;
	const at = value.indexOf("@");
	if (at > 0) {
		const local = value.slice(0, at);
		const keep = Math.min(3, Math.max(1, local.length - 1));
		return `${local.slice(0, keep)}***${value.slice(at)}`;
	}
	if (/^\d{6,}$/.test(value)) return `${value.slice(0, 3)}****${value.slice(-4)}`;
	if (value.length <= 4) return `${value[0]}***`;
	return `${value.slice(0, 3)}***${value.slice(-2)}`;
}
/**
* 适配器边界错误。自带 `failure` 与 `code` 自有数据属性 ——
* LlmRuntime.normalizeLlmFailure 通过自有属性（而非 instanceof）读取结构化
* 失败信息，因此跨模块边界的自包含打包也能携带 code/status/retryAfter。
*/
var AdapterLlmError = class extends Error {
	failure;
	code;
	/**
	* 账号级限制的**解除时间**（毫秒时间戳），仅在 `user is muted` 时有值。
	*
	* 为什么要单独带一个字段：`providerRetryAfterMs` 是相对值（给重试策略用的），
	* 而"记下这个账号被限到什么时候"需要绝对值。让调用方去解析错误文案里的时间是不可靠的。
	*/
	mutedUntilMs;
	constructor(message, code, options = {}) {
		super(message);
		this.name = "LlmError";
		this.code = code;
		if (options.mutedUntilMs !== void 0) this.mutedUntilMs = options.mutedUntilMs;
		this.failure = {
			message,
			code,
			...options.status !== void 0 ? { status: options.status } : {},
			...options.providerRetryAfterMs !== void 0 ? { providerRetryAfterMs: options.providerRetryAfterMs } : {}
		};
		if (options.cause !== void 0) this.cause = options.cause;
	}
};
/** 把 HTTP 状态映射为稳定错误码（对齐 dsh-llm 默认可重试码表：SERVER/RATE_LIMIT/TIMEOUT/TRANSPORT）。 */
function httpErrorCode(status, body = "") {
	if (status === 401) return "AUTH";
	if (status === 403) return isAuthFailureMessage(`HTTP 403: ${body}`) ? "AUTH" : "ACCESS_DENIED";
	if (status === 429) return "RATE_LIMIT";
	if (status === 402) return "QUOTA";
	if (status >= 500) return "SERVER";
	return "PROVIDER_ERROR";
}
/** 解析 Retry-After（秒数或 HTTP-date），返回毫秒。 */
function parseRetryAfterMs(raw) {
	if (!raw) return void 0;
	const text = String(raw).trim();
	if (/^\d+$/.test(text)) return Math.max(1e3, Number(text) * 1e3);
	const parsed = Date.parse(text);
	if (!Number.isNaN(parsed)) return Math.max(1e3, parsed - Date.now());
}
//#endregion
//#region src/gate.ts
/**
* 请求闸门（request gate）—— 限制「同一账号上同时在飞的网页端请求」。
*
* 为什么需要它（2026-09-12 实测）：
*  从插件日志反推每次调用的起止时间，272 轮里发现 **16 对时间重叠**，
*  特征非常清楚：一方是主回答（数百字、6~40 秒），另一方**只有 8~17 个字、耗时 1~3 秒**
*  —— 那是 DSH 的**会话标题生成**（`options.purpose === 'session-title'`）。
*  也就是说，你还在等回答的时候，DSH 已经又往同一个账号发了一个短请求。
*
*  网页端同一账号**同时只能生成一条**，并发生成会被拒（`A message is being generated…`），
*  更严重的是实测：双窗口并发生成不到 6 分钟就触发账号级限制（mute 1 天）。
*  所以「并发」不是能白拿的吞吐，而是要主动规避的风险源。
*
* 两道约束：
*  1. `allowConcurrent === false`（默认）：**串行**，同一时刻只放行一个调用，其余排队（FIFO）。
*  2. `minIntervalMs`：两次调用**之间**至少间隔这么久（按上一次「结束」时间算），
*     把请求密度压下来 —— 这是防风控真正起作用的那一项。
*/
/**
* 推荐的调用间隔：**随机区间 2~4 秒**（下限 / 上限）。
*
* 为什么是区间而不是固定值：固定间隔的方差≈0，在统计上就是「定时器特征」；
* 人的操作间隔是有方差的。同类项目 cuckoo-code（从未被风控）用的正是 2000~4000ms 随机区间。
*/
const DEFAULT_MIN_REQUEST_INTERVAL_MS = 2e3;
const DEFAULT_MAX_REQUEST_INTERVAL_MS = 4e3;
/** 长休时长区间（1~3 分钟）。 */
const DEFAULT_LONG_RUN_BREAK_MS = {
	min: 6e4,
	max: 18e4
};
/** 长休区间的合法范围（30 秒 ~ 10 分钟）。 */
const LONG_RUN_BREAK_BOUNDS_MS = {
	min: 3e4,
	max: 6e5
};
/** 长休阈值的合法范围（0 = 关闭，上限 100 次）。 */
const LONG_RUN_THRESHOLD_BOUNDS = {
	min: 0,
	max: 100
};
/**
* 每次请求发送的 prompt **字符上限**。
*
* 为什么它是防风的头号阀门（2026-09-13 实测）：网页 API 无状态，**每一轮都要把整段转写重发**，
* 所以转写越长、单次请求越贵。同一个会话里单次输入估算从 9.7k token 涨到 **293k**，
* 180 次请求累计约 **2900 万 token**（这是我们自己的估算值，不是服务端账单，
* 但"每次都在重发历史"是代码事实）。四个账号在两天内陆续被限制，体量是主要嫌疑。
*
* 边界取值理由：
* - 上限就取**原来的默认值 150 万**：再大就有撑爆 1M 上下文的风险
*   （纯中文 150 万字符 ≈ 100 万 token）。
* - 下限取**更早的默认值 12 万**：那是长期在用的值，说明这个量级还能干活（工具目录占约 5.6 万）。
*/
const MAX_PROMPT_CHARS_BOUNDS = {
	min: 12e4,
	max: 15e5
};
/**
* **默认**上限 —— 0.1.76 起由 150 万降到 **40 万**。
*
* 它同时是一个**风控阀门**：网页端无状态，每一轮都要把整段转写重发，所以这个数字直接决定
* 单次请求的体量。会话内实测单次输入从 9.7k token 一路涨到 293k，而 150 万字符（纯中文
* ≈100 万 token）意味着默认就允许"一次顶满 1M 上下文" —— 四个账号两天内陆续被限制，
* 体量是主要嫌疑。40 万 ≈27 万 token，够跑长任务，又不会让默认配置本身贴着天花板。
*
* ⚠️ 可调范围不变（见上面的 BOUNDS）：确实需要更长的转写可以自己往上调，
* 但要知道那是在拿账号的稳定换更长的记忆 —— 面板上那个旋钮的说明写了同一件事。
*/
const DEFAULT_MAX_PROMPT_CHARS = 4e5;
/** 规整 prompt 字符上限：非数 → 默认；越界 → 夹到边界。 */
function clampMaxPromptChars(value) {
	if (!Number.isFinite(value)) return DEFAULT_MAX_PROMPT_CHARS;
	return Math.max(MAX_PROMPT_CHARS_BOUNDS.min, Math.min(MAX_PROMPT_CHARS_BOUNDS.max, Math.round(value)));
}
/**
* 一次请求最多带多少张图片（请求体里 `ref_file_ids` 的长度）。
*
* 为什么默认 24（2026-09-19 群友实测报告）：网页端对这一批引用的数量有上限 ——
* 最后一次成功是 40 张、第一次失败是 52 张，真值落在 (40, 52]。越过之后
* `biz_code 10 / too many ref file` 会让**该会话此后每一轮都失败**（图还留在历史里，
* 每轮重发都超标），用户唯一出路是丢掉整个会话。24 给已知安全线留了 16 张余量。
*
* `0` ＝ 不限制 —— 留着这个取值只是给"确实需要"的人，但**别设**：那等于把 code 10 放回来。
*/
const MAX_REF_IMAGES_BOUNDS = {
	min: 0,
	max: 100
};
/** 规整图片数量上限：非数 → 默认；越界 → 夹到边界。 */
function clampMaxRefImages(value) {
	if (!Number.isFinite(value)) return 24;
	return Math.max(MAX_REF_IMAGES_BOUNDS.min, Math.min(MAX_REF_IMAGES_BOUNDS.max, Math.round(value)));
}
/**
* 对外声明的模型上下文窗口（token），即模型信息里的 `context.contextWindow`。
*
* 它决定的是**DSH 什么时候开始压缩/截断历史**，而不是插件发多少 —— 声明 1M，DSH 就认为
* "还装得下"，于是一直不压，每轮都把整段转写重发。对只跑短任务的人来说，那部分体量是白烧的。
*
* ⚠️ 它和 `maxPromptChars` 是**两道独立阀门**，别混：
*   - `maxPromptChars` 管"单次请求最多发多少字符"（插件自己切，见上）；
*   - `contextWindow` 管"DSH 认为模型能装多少"（DSH 据此决定压不压历史）。
* 两个都调小，单次体量才会真的降下来；只调一个，另一个仍会把请求撑大。
*
* 上限取 DeepSeek 标称的 1Mi（服务端自己的数字也都是 1024 的整数倍），也就是本插件
* 一直以来的硬编码值；下限 32K —— 再小的话工具目录（约 5.6 万字符）就先装不下了。
*/
const CONTEXT_WINDOW_BOUNDS = {
	min: 32768,
	max: 1048576
};
/** 默认＝原来的硬编码值（1Mi）—— 不动这个开关的人行为完全不变。 */
const DEFAULT_CONTEXT_WINDOW = 1048576;
/**
* 面板滑块的档位。
*
* **用档位而不是线性连续值**：32K→1M 是 32 倍跨度，线性拖动时前四分之三的行程都挤在低档位，
* 手感很差；档位化之后每一格都是"翻倍"这个直觉，也正好落在 1024 的整数倍上。
* 直接调接口传任意值仍被接受（只做边界夹取，不强制吸附）—— 档位只约束面板。
*/
const CONTEXT_WINDOW_OPTIONS = [
	32768,
	65536,
	131072,
	262144,
	524288,
	1048576
];
/** 规整上下文窗口：非数 → 默认；越界 → 夹到边界。 */
function clampContextWindow(value) {
	if (!Number.isFinite(value)) return DEFAULT_CONTEXT_WINDOW;
	return Math.max(CONTEXT_WINDOW_BOUNDS.min, Math.min(CONTEXT_WINDOW_BOUNDS.max, Math.round(value)));
}
/**
* 自动切换账号的间隔（分钟）—— **0 表示关闭**。
*
* 用途：按时间把当前账号轮换到下一个，让每个账号分到的请求都变少（降低单账号密度）。
*
* ⚠️ 它和"**一被限流就自动换号**"不是一回事，别混：
*   - 定时均衡轮换 ⇒ 每个号的密度都摊薄，是**分散**；
*   - 遇限流就换   ⇒ 同一个出口 IP 上多号交替活跃，反而更像"有组织的规避"，是**加剧**。
* 所以这里**只看时间**：受限的账号会被跳过（它自己用不了），但不会因为它受限就提前切。
*
* 代价（界面上要讲清楚）：换号会让投喂链断掉 —— `decideFeed` 有 `account-changed` 一档 ⇒
* 必然 `restart` ⇒ 全量重发 + 新会话 + 历史图重新上传。间隔越短，这个代价出现得越频繁。
*/
const AUTO_SWITCH_BOUNDS = {
	min: 0,
	max: 120
};
/** 规整自动切换间隔：非数 → 默认；越界 → 夹到边界。 */
function clampAutoSwitchMinutes(value) {
	if (!Number.isFinite(value)) return 0;
	return Math.max(AUTO_SWITCH_BOUNDS.min, Math.min(AUTO_SWITCH_BOUNDS.max, Math.round(value)));
}
/** 距上次请求超过这么久就算"歇过了"，连续计数归零。 */
/**
* 距上次请求超过这个时长 ⇒ 认为"人是歇过的"，连续计数归零。
*
* 🔴 2026-10-15 实测把它从 2 分钟提到 10 分钟：那晚的封号轨迹是
* "十几发一波、隔 1~4 分钟再来一波"——**每波都把 2 分钟门槛洗掉**，
* 于是连续 15 次的长休**一次都没触发**（22:31→22:53 共 49 次请求无长休，
* 随后会话被吊销）。真正的"人歇过"至少是十几分钟，不是两分钟。
*/
const LONG_RUN_IDLE_RESET_MS = 6e5;
/**
* 滚动窗口限速：`rateWindowMs` 内最多 `rateMaxInWindow` 次请求，超了强制长休。
*
* 为什么必须有：`consecutive`（连续计数）是**可被小间隙洗掉**的软计数 ——
* 只要每十几发就停一两分钟，它永远到不了阈值。滚动窗口不认这种花样：
* 它只看"这段时间里一共发了多少次"。
*/
const DEFAULT_RATE_WINDOW_MS = 18e5;
const DEFAULT_RATE_MAX_IN_WINDOW = 20;
/** 间隔可选的推荐档位（设置页的快捷按钮用）：[下限, 上限]。 */
const INTERVAL_PRESETS = [
	[1500, 2500],
	[2e3, 4e3],
	[5e3, 9e3]
];
/** 设置页滑块的取值上限。 */
const MAX_INTERVAL_MS = 3e4;
/** 攒够几个：默认 6~10（均值 8，等于旧默认）。 */
const DEFAULT_CLEANUP_BATCH = {
	min: 6,
	max: 10
};
/** 从第一个会话入队起最多等多久：默认 60~120 秒（均值 90s，等于旧默认）。 */
const DEFAULT_CLEANUP_DELAY_MS = {
	min: 6e4,
	max: 12e4
};
/** 两次删除之间的间隔：默认 0.8~2.5 秒。
*  新增项 —— 批量删除不被服务端接受时会退化成"逐个删"，原来那串请求中间**没有间隔**。 */
const DEFAULT_CLEANUP_GAP_MS = {
	min: 800,
	max: 2500
};
/** 各区间允许被设置到的范围（设置页滑块也按这个画）。 */
const CLEANUP_BATCH_BOUNDS = {
	min: 1,
	max: 50
};
const CLEANUP_DELAY_BOUNDS_MS = {
	min: 5e3,
	max: 6e5
};
const CLEANUP_GAP_BOUNDS_MS = {
	min: 0,
	max: 6e4
};
/**
* 把任意输入规整成一个合法区间：非数忽略、按 bounds 夹住、**上下限颠倒时自动交换**。
* 返回 undefined 表示"这个字段不合法、当没给"（调用方回落到默认）。
*/
function normalizeCleanupRange(value, bounds) {
	if (!value || typeof value !== "object") return void 0;
	const raw = value;
	const lo = Number(raw.min);
	const hi = Number(raw.max);
	if (!Number.isFinite(lo) || !Number.isFinite(hi)) return void 0;
	const clamp = (n) => Math.min(bounds.max, Math.max(bounds.min, Math.floor(n)));
	return {
		min: clamp(Math.min(lo, hi)),
		max: clamp(Math.max(lo, hi))
	};
}
/** 节流设置文件：`${DSH_HOME || ~/.dsh}/web-login/gate.json`（插件自治，与凭证同目录）。 */
function gateSettingsPath() {
	const home = process.env.DSH_HOME || join(homedir(), ".dsh");
	return join(home, "web-login", "gate.json");
}
/**
* 读设置页保存过的值。文件不存在/损坏都返回 undefined（回落到 cordis config）。
* 优先级：**设置页（文件）> cordis config > 内置默认** —— 设置页是用户的显式操作，
* 不该被配置文件里的旧值盖掉。
*/
function readGateSettings() {
	try {
		const file = gateSettingsPath();
		if (!existsSync(file)) return void 0;
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		const out = {};
		if (typeof parsed?.allowConcurrent === "boolean") out.allowConcurrent = parsed.allowConcurrent;
		if (Number.isFinite(parsed?.minRequestIntervalMs)) out.minRequestIntervalMs = clampInterval(Number(parsed.minRequestIntervalMs));
		if (Number.isFinite(parsed?.maxRequestIntervalMs)) out.maxRequestIntervalMs = clampInterval(Number(parsed.maxRequestIntervalMs));
		if (out.minRequestIntervalMs !== void 0 && out.maxRequestIntervalMs === void 0) out.maxRequestIntervalMs = out.minRequestIntervalMs;
		const cleanup = parsed?.sessionCleanup;
		if (cleanup === "immediate" || cleanup === "deferred" || cleanup === "keep") out.sessionCleanup = cleanup;
		const batch = normalizeCleanupRange(parsed?.cleanupBatch, CLEANUP_BATCH_BOUNDS);
		if (batch) out.cleanupBatch = batch;
		const delay = normalizeCleanupRange(parsed?.cleanupDelayMs, CLEANUP_DELAY_BOUNDS_MS);
		if (delay) out.cleanupDelayMs = delay;
		const gap = normalizeCleanupRange(parsed?.cleanupGapMs, CLEANUP_GAP_BOUNDS_MS);
		if (gap) out.cleanupGapMs = gap;
		if (Number.isFinite(parsed?.rateWindowMs)) out.rateWindowMs = Math.max(6e4, Math.min(216e5, Math.round(Number(parsed.rateWindowMs))));
		if (Number.isFinite(parsed?.rateMaxInWindow)) out.rateMaxInWindow = Math.max(0, Math.min(200, Math.round(Number(parsed.rateMaxInWindow))));
		if (Number.isFinite(parsed?.longRunThreshold)) {
			const n = Math.round(Number(parsed.longRunThreshold));
			out.longRunThreshold = Math.max(LONG_RUN_THRESHOLD_BOUNDS.min, Math.min(LONG_RUN_THRESHOLD_BOUNDS.max, n));
		}
		const lrb = normalizeCleanupRange(parsed?.longRunBreakMs, LONG_RUN_BREAK_BOUNDS_MS);
		if (lrb) out.longRunBreakMs = lrb;
		if (Number.isFinite(parsed?.maxPromptChars)) out.maxPromptChars = clampMaxPromptChars(Number(parsed.maxPromptChars));
		if (Number.isFinite(parsed?.maxRefImages)) out.maxRefImages = clampMaxRefImages(Number(parsed.maxRefImages));
		if (Number.isFinite(parsed?.contextWindow)) out.contextWindow = clampContextWindow(Number(parsed.contextWindow));
		if (Number.isFinite(parsed?.autoSwitchMinutes)) out.autoSwitchMinutes = clampAutoSwitchMinutes(Number(parsed.autoSwitchMinutes));
		if (typeof parsed?.serialToolCalls === "boolean") out.serialToolCalls = parsed.serialToolCalls;
		if (typeof parsed?.autoRelogin === "boolean") out.autoRelogin = parsed.autoRelogin;
		if (typeof parsed?.freshSessionOnRestart === "boolean") out.freshSessionOnRestart = parsed.freshSessionOnRestart;
		return Object.keys(out).length > 0 ? out : void 0;
	} catch {
		return;
	}
}
function writeGateSettings(settings) {
	const file = gateSettingsPath();
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, JSON.stringify(settings, null, 2) + "\n", "utf8");
}
/** 把任意输入规整成合法间隔：非数 → 默认，负 → 0，超上限 → 上限。 */
function clampInterval(value) {
	if (!Number.isFinite(value)) return DEFAULT_MIN_REQUEST_INTERVAL_MS;
	return Math.min(MAX_INTERVAL_MS, Math.max(0, Math.floor(value)));
}
function createRequestGate(options = {}) {
	let allowConcurrent = options.allowConcurrent === true;
	let longRunThreshold = options.longRunThreshold ?? 15;
	let longRunBreakMs = options.longRunBreakMs;
	/** 连续请求计数（长休后、或歇够了之后归零）。 */
	let consecutive = 0;
	/**
	* 滚动窗口内的请求时刻（毫秒），用来算"这段时间一共发了多少次"。
	* 只保留窗口内的（每次 acquire 时剪枝），长度上限也就是阈值量级，不会涨。
	*/
	let recentStarts = [];
	let rateWindowMs = Number.isFinite(options.rateWindowMs) ? Math.max(6e4, Math.round(options.rateWindowMs)) : DEFAULT_RATE_WINDOW_MS;
	let rateMaxInWindow = Number.isFinite(options.rateMaxInWindow) ? Math.max(0, Math.round(options.rateMaxInWindow)) : DEFAULT_RATE_MAX_IN_WINDOW;
	let minIntervalMs = clampInterval(options.minIntervalMs ?? (options.maxIntervalMs !== void 0 ? options.maxIntervalMs : 2e3));
	let maxIntervalMs = clampInterval(options.maxIntervalMs ?? (options.minIntervalMs !== void 0 ? options.minIntervalMs : 4e3));
	if (maxIntervalMs < minIntervalMs) maxIntervalMs = minIntervalMs;
	const random = options.random ?? Math.random;
	const now = options.now ?? (() => Date.now());
	const leaseWatchdogMs = options.leaseWatchdogMs ?? 9e5;
	let leasedAt = 0;
	let activeRelease;
	/**
	* 默认等待：把定时器**挂在 promise 上**，好让 `waitOrAbort` 在取消/结算时把它清掉。
	*
	* ⚠️ 0.1.82 的教训：这里**不能**用 `timer.unref()` 来"让进程不被拖住" ——
	* 被 `await` 的 promise 一旦失去 ref，事件循环可能直接空转退出，
	* 表现为进程/用例挂在 `await` 上**永不结算**（实测两个用例当场挂死）。
	* 长休确实不该拖住宿主关停，但正确做法是"取消时 clearTimeout"，不是 unref。
	*/
	const sleep = options.sleep ?? ((ms) => {
		let timer;
		const promise = new Promise((resolve) => {
			timer = setTimeout(resolve, ms);
		});
		promise.timer = timer;
		return promise;
	});
	const logger = options.logger;
	/** 队尾：每个调用完成后才 resolve，保证 FIFO 且「上一个没结束就不放行下一个」。 */
	let tail = Promise.resolve();
	let running = 0;
	let waiting = 0;
	let lastFinishedAt = 0;
	/** 是否已经有调用结束过 —— 首次调用不该被间隔规则拖住。 */
	let hasFinished = false;
	async function acquire(label = "call", signal) {
		let releaseMine;
		const mine = new Promise((resolve) => {
			releaseMine = resolve;
		});
		const prev = tail;
		tail = prev.then(() => mine);
		const aborted = () => {
			const error = /* @__PURE__ */ new Error(`「${label}」在闸门等待中被取消`);
			error.name = "AbortError";
			return error;
		};
		/** 让等待可被中断：abort 时立刻 reject，不等定时器/前序请求。 */
		const waitOrAbort = (inner) => {
			const clearInnerTimer = () => {
				const timer = inner?.timer;
				if (timer) clearTimeout(timer);
			};
			if (!signal) return inner.then(() => void 0);
			if (signal.aborted) {
				clearInnerTimer();
				return Promise.reject(aborted());
			}
			return new Promise((resolve, reject) => {
				const onAbort = () => {
					signal.removeEventListener("abort", onAbort);
					clearInnerTimer();
					reject(aborted());
				};
				signal.addEventListener("abort", onAbort, { once: true });
				inner.then(() => {
					signal.removeEventListener("abort", onAbort);
					clearInnerTimer();
					resolve();
				}, (error) => {
					signal.removeEventListener("abort", onAbort);
					reject(error);
				});
			});
		};
		if (!allowConcurrent && running > 0 && activeRelease && now() - leasedAt > leaseWatchdogMs) {
			const heldMin = Math.round((now() - leasedAt) / 6e4);
			logger?.warn?.(`deepseek-web: 闸门许可已持有 ${heldMin} 分钟未释放 —— 通常是宿主丢弃了进行中的流。强制释放，以免后续请求永久排队。`);
			activeRelease();
		}
		waiting += 1;
		try {
			if (signal?.aborted) throw aborted();
			if (!allowConcurrent) {
				if (running > 0 || waiting > 1) logger?.debug?.(`deepseek-web: 「${label}」排队等待（前面还有 ${running} 个在跑 / ${waiting - 1} 个在等）`);
				await waitOrAbort(prev);
			}
			if (hasFinished && now() - lastFinishedAt > LONG_RUN_IDLE_RESET_MS) consecutive = 0;
			recentStarts = recentStarts.filter((at) => now() - at < rateWindowMs);
			const rateBreach = rateMaxInWindow > 0 && recentStarts.length >= rateMaxInWindow;
			const breakRange = longRunBreakMs ?? DEFAULT_LONG_RUN_BREAK_MS;
			const needsBreak = longRunThreshold > 0 && consecutive > 0 && consecutive >= longRunThreshold || rateBreach;
			const gap = needsBreak ? Math.round(breakRange.min + random() * Math.max(0, breakRange.max - breakRange.min)) : nextGap();
			if (hasFinished && (needsBreak || maxIntervalMs > 0)) {
				const waitMs = lastFinishedAt + gap - now();
				if (needsBreak) logger?.info?.(rateBreach ? `deepseek-web: 近 ${Math.round(rateWindowMs / 6e4)} 分钟已发 ${recentStarts.length} 次（上限 ${rateMaxInWindow}） —— 长休 ${Math.round(gap / 1e3)}s 再继续（滚动窗口限速：小间隙洗不掉这个计数）` : `deepseek-web: 已连续 ${longRunThreshold} 次请求 —— 长休 ${Math.round(gap / 1e3)}s 再继续（长任务保护：连续跑比间隔小更像脚本）`);
				if (waitMs > 0) {
					if (!needsBreak) logger?.info?.(`deepseek-web: 距上次请求不足 ${gap}ms（区间 ${minIntervalMs}~${maxIntervalMs}），等 ${Math.round(waitMs)}ms 再发「${label}」（防账号级限流）`);
					await waitOrAbort(sleep(waitMs));
				}
			}
			if (signal?.aborted) throw aborted();
			if (needsBreak) consecutive = 0;
			recentStarts.push(now());
		} catch (error) {
			releaseMine();
			throw error;
		} finally {
			waiting -= 1;
		}
		running += 1;
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			leasedAt = 0;
			activeRelease = void 0;
			running -= 1;
			lastFinishedAt = now();
			hasFinished = true;
			consecutive += 1;
			releaseMine();
		};
		leasedAt = now();
		activeRelease = release;
		return release;
	}
	/** 本次实际使用的间隔：区间内随机；上下限相等则固定。 */
	function nextGap() {
		if (maxIntervalMs <= minIntervalMs) return minIntervalMs;
		return Math.round(minIntervalMs + random() * (maxIntervalMs - minIntervalMs));
	}
	/** 会话清理策略不在本模块实现，只借用设置文件存储（由宿主读取后交给 cleaner）。 */
	/** prompt 字符上限（同 cleanupMode：只是存着，执行在 adapter）。 */
	let maxPromptChars = clampMaxPromptChars(options.maxPromptChars ?? 4e5);
	let maxRefImages = clampMaxRefImages(options.maxRefImages ?? 24);
	let contextWindow = clampContextWindow(options.contextWindow ?? 1048576);
	let autoSwitchMinutes = clampAutoSwitchMinutes(options.autoSwitchMinutes ?? 0);
	let serialToolCalls = options.serialToolCalls !== false;
	let autoRelogin = readGateSettings()?.autoRelogin === true;
	let freshSessionOnRestart = options.freshSessionOnRestart === true;
	let cleanupMode = options.sessionCleanup;
	let cleanupBatch = normalizeCleanupRange(options.cleanupBatch, CLEANUP_BATCH_BOUNDS);
	let cleanupDelayMs = normalizeCleanupRange(options.cleanupDelayMs, CLEANUP_DELAY_BOUNDS_MS);
	let cleanupGapMs = normalizeCleanupRange(options.cleanupGapMs, CLEANUP_GAP_BOUNDS_MS);
	function settings() {
		return {
			allowConcurrent,
			minRequestIntervalMs: minIntervalMs,
			maxRequestIntervalMs: maxIntervalMs,
			...cleanupMode ? { sessionCleanup: cleanupMode } : {},
			...cleanupBatch ? { cleanupBatch } : {},
			...cleanupDelayMs ? { cleanupDelayMs } : {},
			...cleanupGapMs ? { cleanupGapMs } : {},
			longRunThreshold,
			...longRunBreakMs ? { longRunBreakMs } : {},
			rateWindowMs,
			rateMaxInWindow,
			maxPromptChars,
			maxRefImages,
			contextWindow,
			autoSwitchMinutes,
			serialToolCalls,
			freshSessionOnRestart,
			autoRelogin
		};
	}
	function configure(next) {
		if (typeof next.allowConcurrent === "boolean") allowConcurrent = next.allowConcurrent;
		if (next.minRequestIntervalMs !== void 0) minIntervalMs = clampInterval(Number(next.minRequestIntervalMs));
		if (next.maxRequestIntervalMs !== void 0) maxIntervalMs = clampInterval(Number(next.maxRequestIntervalMs));
		if (next.sessionCleanup !== void 0) cleanupMode = next.sessionCleanup;
		if (next.maxPromptChars !== void 0) maxPromptChars = clampMaxPromptChars(Number(next.maxPromptChars));
		if (next.maxRefImages !== void 0) maxRefImages = clampMaxRefImages(Number(next.maxRefImages));
		if (next.contextWindow !== void 0) contextWindow = clampContextWindow(Number(next.contextWindow));
		if (next.autoSwitchMinutes !== void 0) autoSwitchMinutes = clampAutoSwitchMinutes(Number(next.autoSwitchMinutes));
		if (typeof next.serialToolCalls === "boolean") serialToolCalls = next.serialToolCalls;
		if (typeof next.freshSessionOnRestart === "boolean") freshSessionOnRestart = next.freshSessionOnRestart;
		if (typeof next.autoRelogin === "boolean") autoRelogin = next.autoRelogin;
		if (next.cleanupBatch !== void 0) {
			const value = normalizeCleanupRange(next.cleanupBatch, CLEANUP_BATCH_BOUNDS);
			if (value) cleanupBatch = value;
		}
		if (next.cleanupDelayMs !== void 0) {
			const value = normalizeCleanupRange(next.cleanupDelayMs, CLEANUP_DELAY_BOUNDS_MS);
			if (value) cleanupDelayMs = value;
		}
		if (next.cleanupGapMs !== void 0) {
			const value = normalizeCleanupRange(next.cleanupGapMs, CLEANUP_GAP_BOUNDS_MS);
			if (value) cleanupGapMs = value;
		}
		if (next.rateWindowMs !== void 0 && Number.isFinite(next.rateWindowMs)) rateWindowMs = Math.max(6e4, Math.min(216e5, Math.round(next.rateWindowMs)));
		if (next.rateMaxInWindow !== void 0 && Number.isFinite(next.rateMaxInWindow)) rateMaxInWindow = Math.max(0, Math.min(200, Math.round(next.rateMaxInWindow)));
		if (next.longRunThreshold !== void 0 && Number.isFinite(next.longRunThreshold)) longRunThreshold = Math.max(LONG_RUN_THRESHOLD_BOUNDS.min, Math.min(LONG_RUN_THRESHOLD_BOUNDS.max, Math.round(next.longRunThreshold)));
		if (next.longRunBreakMs !== void 0) {
			const value = normalizeCleanupRange(next.longRunBreakMs, LONG_RUN_BREAK_BOUNDS_MS);
			if (value) longRunBreakMs = value;
		}
		if (maxIntervalMs < minIntervalMs) maxIntervalMs = minIntervalMs;
		logger?.info?.(`deepseek-web: 请求节流设置已更新 —— ${allowConcurrent ? "允许并发（不推荐）" : "串行"} · 间隔 ${minIntervalMs}~${maxIntervalMs}ms（随机）` + (cleanupBatch ? ` · 清理阈值 ${cleanupBatch.min}~${cleanupBatch.max} 个` : "") + (cleanupDelayMs ? ` · 最长等待 ${Math.round(cleanupDelayMs.min / 1e3)}~${Math.round(cleanupDelayMs.max / 1e3)}s` : "") + (cleanupGapMs ? ` · 删除间隔 ${cleanupGapMs.min}~${cleanupGapMs.max}ms` : "") + ` · 长任务保护 ${longRunThreshold > 0 ? `每 ${longRunThreshold} 次长休 ${Math.round((longRunBreakMs ?? DEFAULT_LONG_RUN_BREAK_MS).min / 1e3)}~${Math.round((longRunBreakMs ?? DEFAULT_LONG_RUN_BREAK_MS).max / 1e3)}s` : "关闭"}`);
		return settings();
	}
	return {
		acquire,
		stats: () => ({
			running,
			waiting,
			lastFinishedAt
		}),
		settings,
		configure
	};
}
//#endregion
//#region src/protocol.ts
/**
* 提示词协议层：
*  1) 把 DSH 的消息词汇（system / user / assistant / tool-result / reasoning / tool-call）
*     序列化成网页端可吃的单段 prompt（网页 API 只有 `prompt` 字符串，无 tools 字段）。
*  2) 工具调用桥：网页模型没有原生 function calling，改用「JSON 协议 + 流式解析」——
*     指令要求模型只输出 {"tool_calls":[{"name":…,"arguments":{…}}]}，
*     本模块在流式文本上做 hold-back 扫描，命中即转成 tool-call 块，不命中则原样透传正文。
*/
/**
* 单个工具描述的上限。
*
* 2026-09-12 从 400 提到 3200。理由：DSH 实际下发 61 个工具，其中 17 个描述超过 400 字符，
* 而**被砍掉的恰恰是最要紧的部分** —— `pwsh` 的 3010 字符里有 2610 个字符在讲
* 「沙箱拒绝（file access denied）是策略判定、不是命令的 bug，别换个方式重试」
* 「命名管道不可用时 stdio:'pipe' 的 spawn 会报 EPERM，同样别换方式」
* 「只读沙箱下 .NET 静态调用 / Add-Type / COM / 反射会失败」这类**遇错该怎么办**的指引；
* `workflow` 的 2500 字符里是 agent() / pipeline() / parallel() 的钩子签名。
* 把它们砍掉，模型一遇错就只能瞎猜 —— 实测这两个工具正是 rejected.jsonl 里失败最多的。
*/
/**
* 🔴 2026-11-04（用户实测：首屏仍然太长）：**紧凑工具目录**（默认开）。
*
* 现实：宿主给的单个工具描述能到**两千字符**（shell 那个工具把沙箱规则、命名管道、
* ConstrainedLanguage 全写了进去）。我们原来逐字照发、上限 3,200 —— 十个核心工具就是一万多字符，
* 比协议本身大四倍。
*
* 紧凑模式只保留「这工具干什么」的一句话；参数只留名字与类型（签名行里已经有了）。
* 长解释在工具报错/结果里会再出现，不必每轮预支。
* 开关：`DSH_WEB_LOGIN_COMPACT_TOOLS=0` 关掉（回到逐字照发）。
*/
/**
* ⚠️ **必须每次读环境变量**，不能在模块加载时定成常量：ESM 的 import 会在模块体之前求值，
* 用例文件里 `process.env.… = '0'` 永远晚一步 ⇒ 测试测不到另一档（2026-11-04 踩过）。
*/
function compactTools() {
	return String(process.env.DSH_WEB_LOGIN_COMPACT_TOOLS ?? "").trim() !== "0";
}
/** 工具级描述上限：紧凑 220（一句话），详细 3,200（宿主原文照发）。 */
function descriptionLimit() {
	return compactTools() ? 220 : 3200;
}
function tailMode() {
	const raw = String(process.env.DSH_WEB_LOGIN_TAIL_TOOLS ?? "").trim().toLowerCase();
	if (raw === "full") return "full";
	if (raw === "names") return "names";
	return "hide";
}
/** `hide` 档下仍然值得列出来的长尾工具（日常真会用到、参数又不直观的那几个）。 */
const TAIL_KEEP = /* @__PURE__ */ new Set([
	"web_search",
	"web_fetch",
	"read_image",
	"present"
]);
const CORE_TOOLS = /* @__PURE__ */ new Set([
	"pwsh",
	"bash",
	"run_code",
	"read",
	"write",
	"edit",
	"grep",
	"glob",
	"ls",
	"todo_write",
	"skill",
	"present",
	"ask_user_question"
]);
/**
* 长尾工具「一行说明」里那句话的上限。
*
* 长尾工具只占**一行**：`` `name(签名)` — 首句 ``（抄 cuckoo 的 `getFormattedJsApiForPrompt`，
* 它对每个工具就是 `` 1. `read(path)` — 读取文件 ``）。
* 取**首句**而不是开头 160 字 —— 描述的第一句才是"这工具干什么"，后面的多是用法细节。
*/
const MAX_TAIL_DESCRIPTION_CHARS = 160;
/** 工具是否属于核心组（决定描述给多长、要不要带参数说明）。 */
function isCoreTool(name) {
	return CORE_TOOLS.has(String(name ?? ""));
}
/** 取描述的首句（到第一个句末点），再按上限截断。 */
function tailSentence(text) {
	const flat = text.replace(/\s+/g, " ").trim();
	const stop = flat.search(/\.(\s|$)/);
	return truncate(stop >= 0 ? flat.slice(0, stop + 1) : flat, MAX_TAIL_DESCRIPTION_CHARS);
}
/**
* 长尾工具的**一行**形式：`` `name(签名)` — 首句 ``。
*
* 名字、签名、一句话三样都在，但只占一行 —— 长尾工具的价值就是"让模型知道它存在、怎么传参"。
* ⚠️ 签名认不出来时（`buildToolSignature` 返回 null）不冒险拼一行，只给名字 + 首句，
* 让模型知道有这个工具、但不会照着残缺签名瞎传参（它会被兜底文案要求去问用户）。
*/
function formatTailTool(tool) {
	const signature = buildToolSignature(tool, false);
	/**
	* 紧凑模式：长尾**只留签名，不要描述**。
	*
	* 实测（2026-11-04）：40 个长尾工具里描述占了大头（3,691 → 约 1,700 字符），
	* 而模型要做的判断只是"有没有一个能干这事的工具"—— 名字 + 参数签名就够，
	* 那句 "Read one full unabridged event…" 在调用时也帮不上忙。
	*/
	if (tailMode() !== "full") return signature === null ? `\`${tool.name}\`` : `\`${signature.replace(/\s+/g, " ").trim()}\``;
	const sentence = truncate(tailSentence(String(tool.description ?? "")), descriptionLimit());
	if (signature === null) return `\`${tool.name}\` — ${sentence}`;
	return `\`${signature.replace(/\s+/g, " ").trim()}\` — ${sentence}`;
}
/**
* 工具目录（一节）的总预算。
*
* 2026-09-12 从 24_000 提到 56_000。理由：实测 DSH 下发 61 个工具、不截描述时共需
* **50,942 字符**，旧预算只装得下 35 个。更糟的是**截断是按字母序发生的**（工具按名排序），
* 于是 `write`(w)、`web_search`、`web_fetch`、`subagent`、`todo_write`、`skill`、`read_image`、
* 全部 `ssh_*`/`sftp_*` 被砍，而极少用的 `db_tx_rollback`、`db_list_connections` 反而留下。
* 取 56_000 留约十分之一余量（够再添几个中等大小的工具）；再超就走下面的"列出名字"兜底。
* 不至于撑爆上下文：DeepSeek 网页端上下文 1M token，而实际生效的 maxChars 是
* **150 万字符**（`index.ts` 的 `maxPromptChars` 默认值；这里 12 万那个旧注释已过时 ——
* 2026-09-13 核对时发现写的还是旧默认值，容易让人误判 prompt 体量）。
*/
const MAX_TOOLS_SECTION_CHARS = 56e3;
const HOLD_BACK_CHARS = 24;
const MAX_CAPTURE_CHARS = 262144;
/** 工具调用协议指令（固定文本，进 prompt 前缀，保持前缀缓存友好）。 */
/**
* head（system + 工具协议 + 工具目录）在 prompt 里最多占的比例。
* 0.62 是 0.1.33 调的：实测 61 个工具时 head 约 6.35 万字符，而 0.45 × 12 万 = 5.4 万装不下。
* 转写仍余约 5.6 万字符 —— 历史可以截，工具定义不可以。
*/
const HEAD_RATIO = .62;
/** 协议段拼接时的固定开销（换行、`---` 分隔、省略标记等）。 */
const PROTOCOL_SLACK_CHARS = 96;
const TOOL_PROTOCOL_INSTRUCTIONS = `# Tool Calling Protocol

To call a tool, write one line that begins with LIDOW: followed by exactly one JSON object, nothing else on that line:

LIDOW:{"name":"<tool-name>","arguments":{<json-arguments>}}

Rules:
1. One call per line. To run several tools, put each on its own LIDOW: line (a batch is allowed; usually exactly one).
2. Stop immediately after the last LIDOW: line. The runner executes the call(s) and returns the results to you as the next message.
3. Never fabricate, guess, or simulate tool output — always wait for the real result.
4. When no tool is needed, answer normally in plain text and do NOT write any LIDOW: line.
5. "arguments" must be valid JSON: double-quoted strings, no trailing commas. Escape inner double quotes as \", never put a real line break inside a value (write \n), escape Windows backslashes as \\ (e.g. "C:\\Users\\me"), and close every brace — one missing "}" discards the call.
6. LIDOW: is the form to use — do NOT wrap the object in a markdown fence. Do NOT use XML/HTML-like markup instead: no angle-bracket tags (no <tool_calls>, <invoke>, <parameter>), and **never emit DSML**, i.e. the private delimiter-prefixed variants of the web model: not executed here, rendered as literal garbage.
7. Always answer in the same language the user writes in (the JSON itself is language-neutral).
8. NEVER reproduce the transcript. Do not restate previous turns, "[Tool Result …]" blocks, tool output, or the current prompt. Emit ONLY the calls you want to run right now.
9. Keep each batch SMALL — at most 3 calls, prefer exactly 1. Long payloads come out malformed most often.
10. Each call must run on its own: no shared shell variables, no dependence on another call in the same batch.`;
/**
* 「一次只调用一个工具」版协议指令 —— **0.5.0 起的默认**（用户可在「防风控」页切回批量）。
*
* 只有 rule 1 / 2 / 9 / 10 不同（rule 2 在串行模式下按**单数**写：确实只有一个调用）。
* rule 3~8 **必须与上面那份逐字相同** —— 那几条是 JSON 正确性的防线
* （转义、换行、不许复述转写…），跟批量无关，改一处忘另一处就会让其中一版丢掉防线。
* `tests/check-tool-serial.mjs` 断言这两段逐字一致。
*
* ⚠️ 这是**引导模型**，不是强制：我们只改发给模型的文本，不拦截、不改写模型输出的
* tool_calls（那会破坏 DSH 的工具执行链路 —— 它从我们转发的事件里解析调用）。
* 模型偶尔仍可能发多个，那种情况下 DSH 照旧并行执行。文案里刻意不写"会被拒绝"，
* 因为我们确实不拒绝 —— 写了就是撒谎，模型学会忽略之后这条指令就废了。
*/
const SERIAL_TOOL_PROTOCOL_INSTRUCTIONS = `# Tool Calling Protocol

To call a tool, write one line that begins with LIDOW: followed by exactly one JSON object, nothing else on that line:

LIDOW:{"name":"<tool-name>","arguments":{<json-arguments>}}

Rules:
1. Exactly ONE LIDOW: line per message — one call, never a batch.
2. Stop immediately after the LIDOW: line. The runner executes the call and returns the result to you as the next message.
3. Never fabricate, guess, or simulate tool output — always wait for the real result.
4. When no tool is needed, answer normally in plain text and do NOT write any LIDOW: line.
5. "arguments" must be valid JSON: double-quoted strings, no trailing commas. Escape inner double quotes as \", never put a real line break inside a value (write \n), escape Windows backslashes as \\ (e.g. "C:\\Users\\me"), and close every brace — one missing "}" discards the call.
6. LIDOW: is the form to use — do NOT wrap the object in a markdown fence. Do NOT use XML/HTML-like markup instead: no angle-bracket tags (no <tool_calls>, <invoke>, <parameter>), and **never emit DSML**, i.e. the private delimiter-prefixed variants of the web model: not executed here, rendered as literal garbage.
7. Always answer in the same language the user writes in (the JSON itself is language-neutral).
8. NEVER reproduce the transcript. Do not restate previous turns, "[Tool Result …]" blocks, tool output, or the current prompt. Emit ONLY the calls you want to run right now.
9. Do NOT batch. Emit one call, stop, and wait for its real result before deciding the next step. Needing several tools means several successive messages, one call each — the user has turned batching off for this session, so a multi-call array works against them.
10. A call MAY build on the previous step's result — read what came back and use it. But never invent a result you have not received.`;
/**
* 本次请求该用哪一份协议指令。
*
* ⚠️ 参数缺省仍是批量版（纯函数层），但**调用方传的是 `config.serialToolCalls !== false`**
* ⇒ 实际默认是**串行版**（0.5.0 起改的默认）。别只看这里就以为默认是批量。
*/
function toolProtocolInstructions(serial) {
	return serial === true ? SERIAL_TOOL_PROTOCOL_INSTRUCTIONS : TOOL_PROTOCOL_INSTRUCTIONS;
}
/** 判定「这是一段要执行的程序」的最小长度：短于它的多半只是行内提及某个 API。 */
const MIN_TOOL_PROGRAM_CHARS = 80;
/**
* 围栏 info string 是这些 ⇒ 该块是「一段要执行的命令」，而不是解释性代码。
*
* issue #14：网页渠道下模型把要跑的 shell 命令贴进了正文（```pwsh + curl.exe …），
* 那一轮 `toolCallCount` 仍是 0，`eligible` 分支也救不了它（正文以完整句子收尾，
* 不是 midSentence / cutByServer）⇒ 两条判据都不满足 ⇒ break ⇒ 回合被判 completed。
* 用户看到的是「它说了要去做，然后什么都没做」，而且下一轮会被历史里的假命令继续带偏。
*
* shell 块是 agent 场景里最自然的这种形态，比 `tools.<name>(` 常见得多 —— 所以单独认。
*/
const SHELL_FENCE_LANGUAGES = /* @__PURE__ */ new Set([
	"pwsh",
	"powershell",
	"ps1",
	"bash",
	"sh",
	"shell",
	"zsh",
	"fish",
	"cmd",
	"bat"
]);
/**
* shell 块的长度下限，与 PTC 的 80 字符不同：`ls -la` 本身就是一个真命令。
* 有误判代价，但方向是安全的：多打一次纠正请求，比静默什么都不做便宜得多。
*/
const MIN_SHELL_COMMAND_CHARS = 2;
/** `bash`、`bash title=x`、`language-bash` 都算 shell 块。 */
function isShellFence(infoString) {
	const name = (infoString.trim().toLowerCase().split(/[\s,;:]/)[0] ?? "").replace(/^language-/, "");
	return SHELL_FENCE_LANGUAGES.has(name);
}
/** 每一条 shell 的注释写法：`#`（POSIX/PowerShell）、`//`、`::` 与 `rem`（cmd/bat）。 */
const SHELL_COMMENT = /^(?:#|\/\/|::|rem(?:\s|$)|<#)/i;
/**
* 至少一行是「命令」，而不是空行或注释。
*
* cmd/bat 用 `::` 与 `rem` 注释、PowerShell 还多一个块注释 `<# … #>`：只认 `#`/`//` 的话，
* 一个全是注释的 ```cmd 或 ```pwsh 块会被判成「要执行的命令」，与「纯注释块判假」这条
* 自相矛盾（复核实测：`:: 只是注释`、`rem 说明`、`<# … #>` 都返回 true）。
*/
function hasExecutableLine(body) {
	return body.replace(/<#[\s\S]*?#>/g, "").split("\n").some((line) => {
		const trimmed = line.trim();
		return trimmed.length > 0 && !SHELL_COMMENT.test(trimmed);
	});
}
/**
* 检测「模型把工具程序写成了正文」——而不是作为工具调用发出。
*
* 现场一（2026-09-17 11:00，`--F-Code-DSH-Code-gongji--`）：第三方 preset 的 `tool-bootstrap.mjs`
* 注入 PTC 说明「所有动作必须通过 run_code 写 TypeScript 程序完成」，模型把 code 参数原样贴进正文，
* 三轮里 `toolCallCount` 始终为 0 ⇒ 回合结束 ⇒ 用户看到「它停下来了」。
*
* 现场二（issue #14，2026-10-05，`session-bcee8d6a`）：模型把**要执行的 shell 命令**写进 ```pwsh 围栏
* 当正文（`curl.exe -s -m 10 ".../api/status"`），本轮零工具调用、正文以完整句子收尾 ⇒ 上面的
* `eligible` 分支（要求 midSentence / cutByServer）不成立，而当时的判据只认 `tools.<name>(` ⇒ 同样静默
* 判定 completed。
*
* 判据（命中其一）：
*   1. 正文里出现**围栏代码块**且块内含 `tools.<name>(…)` 形态的调用 —— PTC 程序体的特征；
*   2. 围栏的 info string 是 **shell 语言**（见 SHELL_FENCE_LANGUAGES）且块内有非注释内容 ——
*      「把要跑的命令贴进正文」的形态；
*   3. 没有任何围栏时，只认带 `await` 的 `tools.<name>(`，更严格，免得把「提到某个 API」错判成「写了程序」。
*
* ⚠️ 这**只是判据**：调用方还要确认「本轮零工具调用」，否则健康的程序化调用轮会被误伤。
* 误判的代价是多打一次网页端请求；漏判的代价是那一轮等于什么都没做，而且会自我强化
* （下一轮照抄正文里的假命令）—— 所以宁可偏宽，但不宽到认不出「这确实是一段 shell」。
*/
function looksLikeUnexecutedToolProgram(text) {
	const source = String(text ?? "");
	if (!source) return false;
	const blocks = [];
	const fence = /```([^\n]*)\n([\s\S]*?)```/g;
	let match;
	while ((match = fence.exec(source)) !== null) blocks.push({
		language: match[1],
		body: match[2]
	});
	if (blocks.length === 0) return /await\s+tools\.[A-Za-z_$][\w$]*\s*\(/.test(source);
	return blocks.some((block) => block.body.length >= MIN_TOOL_PROGRAM_CHARS && /tools\.[A-Za-z_$][\w$]*\s*\(/.test(block.body) || isShellFence(block.language) && block.body.trim().length >= MIN_SHELL_COMMAND_CHARS && hasExecutableLine(block.body));
}
function truncate(text, max) {
	if (text.length <= max) return text;
	return `${text.slice(0, max - 3)}...`;
}
/**
* 参数级描述的截断长度。
*
* 紧凑签名保留的是「参数名 + 类型 + 必填性」—— 那是模型写出正确 arguments 的**最小信息集**。
* 参数描述是锦上添花：第 160 字符之后通常是举例或边角说明（`path` 这类参数压根没有），
* 砍掉它比砍掉工具级描述划算得多 —— 工具级描述里藏的是「遇错怎么办」。
*/
/**
* 参数说明上限：紧凑 0（不发），详细 160。
* 名字与类型在签名行里已经有了，参数说明只是散文。
*/
function paramDescLimit() {
	return compactTools() ? 0 : 160;
}
/** 嵌套展开的深度上限：异常 schema（自引用、深层嵌套）不该把工具目录撑爆。 */
const MAX_SIGNATURE_DEPTH = 4;
/** `parameters` 是对象时才当映射用（`parameters: []` 这类异常值直接忽略）。 */
function asRecord(value) {
	return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
/**
* 「标准 JSON Schema 包裹」形态的顶层关键字。顶层**只**出现这些键 ⇒ 是
* `{type:'object',properties:{…},required:[…]}` 包裹；出现别的键 ⇒ 那些键就是参数名。
*/
const SCHEMA_TOP_KEYS = /* @__PURE__ */ new Set([
	"type",
	"properties",
	"required",
	"additionalProperties",
	"description",
	"title",
	"default",
	"examples",
	"$schema",
	"definitions",
	"$defs"
]);
/**
* `parameters` 是「标准包裹」还是「DSH 扁平写法」。
*
* ⚠️ 两种都得认（2026-09-27 读 `@deepseek-ai/dsh-tools/lib/index.js` 的 `schemaOf()` 确认）：
* 它把工具定义里的 `parameters` **原样透传**给 provider，不做任何规范化。而 DSH 自家工具
* 清一色写**扁平**形态 —— 顶层键直接是参数名、`required: true` 写在参数自己身上：
*
*     parameters: { command: { type: 'string', required: true, description: '…' },
*                   description: { type: 'string', required: true, description: '…' } }
*
* 常见的标准包裹形态仍要支持（第三方工具可能按 OpenAI 惯例写）。
*/
function isWrappedSchema(node) {
	const properties = asRecord(node.properties);
	if (!properties || Object.keys(properties).length === 0) return false;
	if (!Object.values(properties).every((value) => asRecord(value) !== null)) return false;
	return Object.keys(node).every((key) => SCHEMA_TOP_KEYS.has(key));
}
/** 参数自己身上的必填标记（DSH 扁平写法）。 */
function isRequiredParam(def) {
	return asRecord(def)?.required === true;
}
/** 读参数描述并压平空白。 */
function paramDescription(schema) {
	const description = asRecord(schema)?.description;
	return typeof description === "string" ? description.replace(/\s+/g, " ").trim() : "";
}
/**
* 渲染**一层参数映射**（`{参数名: 定义}`）→ `['a: string', 'b?: number']`。
*
* ⚠️ `depth` 必须**由调用方透传**。第一版在这里硬编码了 `1`，于是每下沉一层深度就重置，
* `MAX_SIGNATURE_DEPTH` 完全失效 —— 深层嵌套（甚至自引用 schema）会一路展开到栈溢出，
* 再被 catch 吞掉，表现为"莫名其妙回退到原始 JSON"。
*/
function renderParamMap(map, requiredList, depth) {
	const fromList = new Set(requiredList);
	return Object.entries(map).map(([name, def]) => {
		return `${name}${fromList.has(name) || isRequiredParam(def) ? "" : "?"}: ${renderParamType(def, depth)}`;
	});
}
/**
* 渲染一个参数的类型表达式：`string` / `T[]` / `{a: T, b?: U}` / `"x" | "y"`。
*
* 认不出来的形态一律退化成 `any` —— 签名本身永远合法。只有整份 parameters
* 都不敢降级时，才由 `buildToolSignature` 返回 null 让调用方回退到原始 JSON。
*/
function renderParamType(schema, depth) {
	const node = asRecord(schema);
	if (!node) return "any";
	if (depth > MAX_SIGNATURE_DEPTH) return "any";
	if (Array.isArray(node.enum) && node.enum.length > 0) return node.enum.map((value) => JSON.stringify(value)).join(" | ");
	const variants = Array.isArray(node.anyOf) ? node.anyOf : Array.isArray(node.oneOf) ? node.oneOf : null;
	if (variants && variants.length > 0) {
		const rendered = variants.map((item) => renderParamType(item, depth + 1));
		return [...new Set(rendered)].join(" | ");
	}
	const declared = typeof node.type === "string" ? node.type : "";
	if (declared === "array" || !declared && node.items !== void 0) {
		const item = renderParamType(node.items, depth + 1);
		return item.includes("|") ? `(${item})[]` : `${item}[]`;
	}
	const properties = asRecord(node.properties);
	if (declared === "object" || properties) {
		const inner = properties ? renderParamMap(properties, [], depth + 1) : [];
		const extra = asRecord(node.additionalProperties);
		if (extra) inner.push(`[key: string]: ${renderParamType(extra, depth + 1)}`);
		if (inner.length === 0) return "object";
		return `{${inner.join(", ")}}`;
	}
	return declared || "any";
}
/**
* 把工具参数渲染成紧凑签名（0.6.0）：
*
*     read_file(file_path: string, offset?: number, limit?: number)
*       file_path: Path to read, resolved by the filesystem backend.
*
* 为什么值得做：原先直接贴 `JSON.stringify(parameters)`。那串文本里**结构性样板**占了大头
* —— 每个参数都要套一层 `{"type":"…","description":"…"}`、键名与类型值全带引号，
* 而模型写出 arguments 真正需要的只是**参数名、类型、必填性**。
*
* ⚠️ 返回 `null` = "这份 parameters 不敢降级"，调用方必须回退到原始 JSON：
* 宁可多花字符，也不能让模型看不见参数。
*
* @param withParamDocs 是否附上每个参数的说明。核心工具传 `true`，长尾工具传 `false`
*   —— 签名里已经有参数名、类型、必填性，那是模型写出正确 arguments 的**最小信息集**。
*/
function buildToolSignature(tool, withParamDocs = true) {
	try {
		const node = asRecord(tool.parameters);
		if (!node) return `${tool.name}()`;
		const wrapped = isWrappedSchema(node);
		const map = wrapped ? asRecord(node.properties) : node;
		const args = renderParamMap(map, wrapped && Array.isArray(node.required) ? node.required.filter((key) => typeof key === "string") : [], 1);
		if (args.length === 0) return Object.keys(node).length === 0 ? `${tool.name}()` : null;
		/**
		* 紧凑模式：从签名里去掉**只在被拒后才用**的那两个参数
		* （`sandbox_permissions` / `justification`）。它们每个约 120 字符，十个工具就是一千二，
		* 而模型平时根本不该主动传 —— 真被沙箱拦了，宿主的报错会告诉它怎么办。
		* ⚠️ 只是**不展示**，不影响调用：模型若从别处得知，传了也照收。
		*/
		const hidden = new Set(compactTools() ? ["sandbox_permissions", "justification"] : []);
		const kept = args.filter((arg) => !hidden.has(arg.split(":")[0].replace("?", "").trim()));
		const lines = [`${tool.name}(${kept.join(", ")})`];
		const limit = paramDescLimit();
		if (withParamDocs && limit > 0) for (const [name, def] of Object.entries(map)) {
			const description = paramDescription(def);
			if (description) lines.push(`  ${name}: ${truncate(description, limit)}`);
		}
		return lines.join("\n");
	} catch {
		return null;
	}
}
/**
* 渲染工具目录。
*
* 结构（0.6.2）：
*
*     ## Available tools   ← 核心工具：一段一个（`### 名字` / 完整描述 / 紧凑签名 / 参数说明）
*     ## Other tools       ← 长尾工具：**一行一个** —— `` - `name(签名)` — 首句 ``
*
* 长尾用一行格式是抄 cuckoo 的（它的 `getFormattedJsApiForPrompt` 对每个工具就是
* `` 1. `read(path)` — 读取文件 ``）：同样三样信息（名字 / 签名 / 一句话），
* 三行能装下的，一行就够 —— 而 61 个工具里有 48 个是长尾。
*
* ⚠️ **两级都保留工具名与参数签名** ⇒ 模型照样能调用长尾工具，只是看不到长篇说明。
*/
function buildToolSection(tools, maxChars = MAX_TOOLS_SECTION_CHARS) {
	if (!tools || tools.length === 0) return "";
	const immediate = tools.filter((tool) => tool?.deferLoading !== true);
	const usable = immediate.length > 0 ? immediate : tools;
	const parts = ["", "## Available tools"];
	let budget = Math.max(0, Math.min(MAX_TOOLS_SECTION_CHARS, maxChars));
	const coreTools = usable.filter((tool) => isCoreTool(tool?.name));
	const tailTools = usable.filter((tool) => !isCoreTool(tool?.name));
	/**
	* 预算用尽时的兜底：**必须把剩下的工具名说出来**，并明确要求别猜参数。
	* 旧写法只有一句 "(remaining tools omitted for length)"，模型连"还有哪些工具存在"
	* 都不知道，只能盲猜名字和参数 —— 实测 61 个工具里 26 个就是这样静默消失的。
	*/
	const omittedNotice = (rest) => {
		const names = rest.map((item) => String(item?.name ?? "")).filter(Boolean);
		return `\n(⚠️ The following ${names.length} tools are NOT described above (omitted for length): ${names.join(", ")}. If you need one of them, ask the user for its exact parameters — do NOT guess them.)`;
	};
	for (let index = 0; index < coreTools.length; index += 1) {
		const tool = coreTools[index];
		const signature = buildToolSignature(tool, true);
		let parametersText = signature ?? "";
		if (signature === null) {
			let schemaText = "";
			try {
				schemaText = JSON.stringify(tool.parameters ?? {});
			} catch {
				schemaText = "{}";
			}
			parametersText = `Parameters (JSON Schema): ${schemaText}`;
		}
		const block = [
			"",
			`### ${tool.name}`,
			truncate(String(tool.description ?? "").replace(/\s+/g, " ").trim(), descriptionLimit()),
			parametersText
		].join("\n");
		if (budget - block.length < 0) {
			parts.push(omittedNotice([...coreTools.slice(index), ...tailTools]));
			return parts.join("\n");
		}
		budget -= block.length;
		parts.push(block);
	}
	if (tailTools.length > 0 && tailMode() === "hide") {
		const kept = tailTools.filter((tool) => TAIL_KEEP.has(String(tool?.name ?? "")));
		const hidden = tailTools.length - kept.length;
		if (kept.length > 0) parts.push("", "## Other tools", "", "Same syntax; signature only.");
		for (const tool of kept) {
			const line = `- ${formatTailTool(tool)}`;
			if (budget - line.length < 0) break;
			budget -= line.length;
			parts.push(line);
		}
		if (hidden > 0)
 /**
		* 明确告诉模型"还有别的工具但这里没写"。
		* 不写这句的后果：模型会**猜**工具名和参数（实测过 61 个工具里 26 个被静默猜错）。
		* 写这句 + 要求它先问用户，才是可用的降级。
		*/
		parts.push(`\n(${hidden} more tools exist in this session but are not described here — their names and parameters are NOT guessable. If the task truly needs one, ask the user.)`);
	} else if (tailTools.length > 0) {
		const header = [
			"",
			"## Other tools",
			"",
			"Call these the same way. Parameter names and types are in the parentheses."
		].join("\n");
		if (budget - header.length < 0) {
			parts.push(omittedNotice(tailTools));
			return parts.join("\n");
		}
		budget -= header.length;
		parts.push(header);
		for (let index = 0; index < tailTools.length; index += 1) {
			const line = `- ${formatTailTool(tailTools[index])}`;
			if (budget - line.length < 0) {
				parts.push(omittedNotice(tailTools.slice(index)));
				break;
			}
			budget -= line.length;
			parts.push(line);
		}
	}
	return parts.join("\n");
}
function flattenText(blocks, out = []) {
	for (const block of blocks ?? []) {
		if (!block || typeof block !== "object") continue;
		if (block.type === "text" && typeof block.text === "string") out.push(block.text);
		else if (block.type === "tool-result" && Array.isArray(block.content)) flattenText(block.content, out);
	}
	return out;
}
/**
* 逐张产出图片占位标记，**按图片在消息里的实际顺序**。
*
* 为什么要分「带上」与「略过」（0.1.77，群友实测报告 `code 10 / too many ref file`）：
* 图片是**请求级**的（一次请求用 `ref_file_ids` 带一批），而网页端对这一批的数量有上限 ——
* 实测最后一次成功是 40 张、第一次失败是 52 张，真值落在 (40, 52]。超长会话里我们只发
* 最近的 N 张，更早的会被略过；此时若标记仍一律写 `[image attached]`，模型就会**以为它
* 收到了那些图**，然后对着没送出去的图瞎猜。所以分两种标记写。
*
* ⚠️ **必须按顺序逐个产出，不能写成「N 个 attached 再 M 个 omitted」** ——
* 那样标记的先后就不再对应图片的时间先后，模型会搞不清被省略的是哪几张。
*
* `kept` 为 undefined 时全部算「已发出」（＝ 0.1.77 之前的行为，续写轮与既有单测走这条路）；
* 图没有 `attachmentId` 时也算「已发出」—— 那种情况判断不了，保守起见别把真发出去的标成省略。
*/
function blockImageMarks(blocks, kept) {
	const marks = [];
	const walk = (list) => {
		for (const block of list ?? []) {
			if (!block || typeof block !== "object") continue;
			if (block.type === "image") {
				const key = String(block.attachment?.attachmentId ?? "");
				marks.push(!kept || !key || kept.has(key) ? "[image attached]" : "[earlier image omitted]");
			} else if (block.type === "tool-result" && Array.isArray(block.content)) walk(block.content);
		}
	};
	walk(blocks);
	return marks;
}
/** 按出现顺序收集消息里的图片附件引用（含 tool-result 内嵌图片）。 */
function collectImageRefs(messages) {
	const refs = [];
	const walk = (blocks) => {
		for (const block of blocks ?? []) {
			if (!block || typeof block !== "object") continue;
			if (block.type === "image" && block.attachment) refs.push(block.attachment);
			else if (block.type === "tool-result" && Array.isArray(block.content)) walk(block.content);
		}
	};
	for (const message of messages ?? []) {
		if (!message || typeof message !== "object") continue;
		walk(Array.isArray(message.content) ? message.content : void 0);
	}
	return refs;
}
/** mediaType → 文件名后缀。服务端按**后缀**判类型（不看 multipart 里的 content-type）。 */
const IMAGE_EXT_BY_MEDIA_TYPE = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/jpg": "jpg",
	"image/webp": "webp",
	"image/gif": "gif"
};
/** 服务端认得的图片后缀。不在此列的一律重建名字，别把 bmp/tiff 之类原样发过去再被拒一次。 */
const KNOWN_IMAGE_EXT = /* @__PURE__ */ new Set([
	"png",
	"jpg",
	"jpeg",
	"webp",
	"gif"
]);
/**
* 上传时该用的文件名。
*
* 为什么必须归一（2026-09-15 真机 A/B，三组对照，同一份 PNG 字节只改名字）：
*   `image.png` ✅ / `<64位hex>.png` ✅ / **纯 64 位 hex ❌ `code 9 unsupported file type`** /
*   不给 name（走缺省 image.png）✅
* ⇒ 服务端**按文件名后缀**判类型，content-type 说了不算。
* 而宿主给 `tool/result` 内嵌图片的 `name` 正是**纯 sha256（没有后缀）**，
* `user/message` 与 `agent/inbox` 给的是 `image.png` —— 于是"凡是经工具返回的图一律传不上去"：
* 本机 09-14 的 36 次 + 09-15 的 6 次被拒，全部是这个原因（会话日志里
* `tool/result` 的 name 无一例外是 64 位 hex，user/message 无一例外带 .png）。
*
* 所以这里只保留**受支持的后缀**，其余按 mediaType 重建为 `image.<ext>`
* ——保证发出去的文件名总是声明了一个服务端支持的类型。
*/
function imageUploadName(name, mediaType) {
	const ext = IMAGE_EXT_BY_MEDIA_TYPE[String(mediaType ?? "").trim().toLowerCase()] ?? "png";
	const base = (typeof name === "string" ? name.trim() : "").split(/[\\/]/).pop() ?? "";
	const matched = /\.([a-z0-9]{2,5})$/i.exec(base);
	if (matched && KNOWN_IMAGE_EXT.has(matched[1].toLowerCase())) return base;
	return `image.${ext}`;
}
/** 把一条 assistant 消息里的 tool-call 块渲染回协议 JSON（供历史学习格式）。 */
function renderToolCalls(blocks) {
	const calls = (blocks ?? []).filter((block) => block?.type === "tool-call");
	if (calls.length === 0) return null;
	const payload = { tool_calls: calls.map((call) => {
		let args = {};
		try {
			args = call.arguments ? JSON.parse(call.arguments) : {};
		} catch {
			args = { _raw: String(call.arguments ?? "") };
		}
		return {
			name: String(call.name ?? ""),
			arguments: args
		};
	}) };
	return JSON.stringify(payload);
}
/** 中间截断：保留开头（任务/协议）与结尾（最近回合），并把省略标记计入预算。 */
function truncateMiddle(text, maxChars, tailRatio = .7) {
	if (text.length <= maxChars) return text;
	const budget = Math.max(0, maxChars - 64);
	const tail = Math.floor(budget * tailRatio);
	const head = Math.max(0, budget - tail);
	const marker = `\n\n...[${text.length - head - tail} chars omitted]...\n\n`;
	return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`;
}
/**
* 渲染一条 DSH `developer` 消息里的**工具变更块**（2026-10-14 加）。
*
* 背景：harness 会为「中途新增 / 移除的工具」写一条 `role:'developer'`
* （`source.kind === 'tool-registry'`）的消息，content 形如
* `[{type:'tool-addition', toolName:'multi_search'}, …]`。
*
* 真机证据（2026-10-14 解开 82 个真机会话日志）：`role:"developer"` 17 处、
* `tool-addition` 181、`tool-removal` 78；抽到完整事件行来确认过形态，其中一条
* 一次会话中途新增了 **10 个工具**。
*
* 🔴 **必须与 adapter 里的 `toolUpdate` 声明成对出现**：harness 只在路由声明了该能力时
* 才把这些消息交给我们（未声明时 `harness/.../content.ts` 的 `withoutDeveloperMessages()`
* 会把它们整体剥掉）。只声明不加这个分支的话，developer 消息会掉进下面的 `user` 分支、
* 被渲染成 `User: {"type":"tool-addition",…}` —— 与 2026-10-02 那个 `role:'tool'` 的
* 缺陷完全同类。
*
* ⚠️ 新增工具的 schema **只能在这里给**：带 `deferLoading` 的工具被
* `buildToolSection()` 挡在了固定头之外（否则新增一个工具就改一次 head ⇒ 链断）。
*
* @param blocks - developer 消息的 content 数组，原样来自 DSH。
* @param tools - 本次请求的完整工具列表（**含** `deferLoading` 的），用于按名字取 schema。
* @returns 逐行文本；未识别的块类型被忽略（保持向前兼容）。
*/
function renderDeveloperUpdates(blocks, tools) {
	const byName = /* @__PURE__ */ new Map();
	for (const tool of tools ?? []) if (tool && typeof tool.name === "string") byName.set(tool.name, tool);
	const lines = [];
	for (const block of blocks) {
		if (!block || typeof block !== "object") continue;
		if (block.type === "text") {
			const text = String(block.text ?? "").trim();
			if (text) lines.push(text);
			continue;
		}
		if (block.type !== "tool-addition" && block.type !== "tool-removal") continue;
		const name = String(block.toolName ?? block.name ?? "").trim();
		if (!name) continue;
		if (block.type === "tool-removal") {
			lines.push(`[Tool removed: ${name}] — it is no longer available, do not call it.`);
			continue;
		}
		const tool = byName.get(name);
		const signature = tool ? buildToolSignature(tool, true) : null;
		let parametersText = signature ?? "";
		if (signature === null) {
			let schemaText = "{}";
			try {
				schemaText = JSON.stringify(tool?.parameters ?? {});
			} catch {
				schemaText = "{}";
			}
			parametersText = `Parameters (JSON Schema): ${schemaText}`;
		}
		const description = String(tool?.description ?? "").replace(/\s+/g, " ").trim();
		lines.push([
			`[Tool added: ${name}]`,
			description,
			parametersText
		].filter((part) => part !== "").join("\n"));
	}
	return lines;
}
/**
* 与 serializePrompt 同源，但额外交出 `head` 与未截断的 `entries`。
*
* 为什么需要（2026-09-14，链式投喂）：增量 = 本轮条目减去上一轮条目，必须拿
* **结构化**的条目数组去比前缀；而最终字符串可能被 truncateMiddle 从中间截过，
* 用字符串切前缀会把截断位置算错（截断点之后的"新增"其实是被挖掉的中段）。
*/
function serializePromptParts(options) {
	const maxChars = options.maxChars ?? 12e4;
	if (!Number.isSafeInteger(maxChars) || maxChars < 128) throw new RangeError("maxChars 必须为至少 128 的整数");
	const system = stripSkillsCatalog(String(options.system ?? "").trim());
	const protocolText = toolProtocolInstructions(options.serialToolCalls);
	const toolBudget = Math.max(0, Math.floor(maxChars * HEAD_RATIO) - system.length - protocolText.length - PROTOCOL_SLACK_CHARS);
	const toolSection = buildToolSection(options.tools, toolBudget);
	const protocol = toolSection ? `\n\n${protocolText}${toolSection}` : "";
	const lines = [];
	/**
	* ⚠️ **次要防线**（主路径是下面 `role === 'tool'` 那一段 —— 那才是有证据的权威形状）。
	*
	* 这里兜的是另一种可能存在的形状：**工具返回被折进一条普通 `user` 文本消息**。
	* 判据：在 agent 循环里 assistant 发出工具调用后**必须先有工具返回**才轮得到下一条用户输入，
	* 所以紧跟其后的那条 user 文本只可能是工具返回。
	*
	* ⚠️ 不要把它当成主要依据 —— 2026-10-02 我先用这个推断去修，后来读会话日志才发现
	* 真机用的是 `role:'tool'`。推断能修好只是**碰巧**（两种形状的期望输出一致）。
	* 主路径落地后 `pendingToolCallIds` 会被清空，这里不会再误触发。
	*/
	let pendingToolCallIds = [];
	for (const message of options.messages ?? []) {
		if (!message || typeof message !== "object") continue;
		const blocks = Array.isArray(message.content) ? message.content : [];
		if (message.role === "developer") {
			for (const line of renderDeveloperUpdates(blocks, options.tools)) lines.push(line);
			pendingToolCallIds = [];
			continue;
		}
		if (message.role === "system") {
			const text = flattenText(blocks).join("");
			if (text.trim()) lines.push(`[System]\n${stripSkillsCatalog(text)}`);
			continue;
		}
		if (message.role === "assistant") {
			/**
			* 🔴 回灌的历史里必须**先剥掉 DSML/残留标记**。
			*
			* 实测（2026-11-03，用户截图）：某一轮模型把 DSML 写进了正文/思考并被网页端渲染出来；
			* 我们把那条 assistant 文本原样当历史回灌 ⇒ 模型**照抄** ⇒ 泄漏自我强化。
			* `stripResidualDsml` 是围栏感知的（解释性代码块里的示例不会被吃）。
			*/
			const text = stripDoCalls(stripResidualDsml(flattenText(blocks).join("")));
			const renderedCalls = renderToolCalls(blocks);
			pendingToolCallIds = renderedCalls ? blocks.filter((block) => block?.type === "tool-call").map((block) => String(block.toolCallId ?? block.id ?? "")) : [];
			if (renderedCalls) lines.push(`Assistant: ${renderedCalls}`);
			else if (text.trim()) lines.push(`Assistant: ${text}`);
			continue;
		}
		if (message.role === "tool") {
			const body = flattenText(blocks).join("") || "(no output)";
			const errorMark = message.isError === true ? " [ERROR]" : "";
			lines.push(`[Tool Result${errorMark} for ${String(message.toolCallId ?? "")}]\n${body}`);
			pendingToolCallIds = [];
			continue;
		}
		const toolResults = blocks.filter((block) => block?.type === "tool-result");
		const text = stripSkillsCatalog(flattenText(blocks.filter((block) => block?.type !== "tool-result")).join(""));
		const imageMarks = blockImageMarks(blocks, options.keptImageKeys);
		const images = imageMarks.length;
		if (toolResults.length === 0 && pendingToolCallIds.length > 0 && images === 0 && text.trim()) {
			const textBlocks = blocks.filter((block) => block?.type === "text" && typeof block.text === "string" && block.text.trim()).map((block) => block.text);
			const ids = pendingToolCallIds;
			pendingToolCallIds = [];
			if (textBlocks.length === ids.length && ids.length > 0) for (let i = 0; i < ids.length; i += 1) lines.push(`[Tool Result for ${ids[i]}]\n${textBlocks[i]}`);
			else lines.push(`[Tool Result for ${ids.filter(Boolean).join(", ")}]\n${text}`);
			continue;
		}
		pendingToolCallIds = [];
		if (text.trim() || toolResults.length === 0 && images === 0 || images > 0) {
			const imageNote = imageMarks.length > 0 ? `\n${imageMarks.join(" ")}` : "";
			lines.push(`User: ${text}${imageNote}`);
		}
		for (const result of toolResults) {
			const body = flattenText(result.content).join("") || "(no output)";
			const errorMark = result.isError ? " [ERROR]" : "";
			lines.push(`[Tool Result${errorMark} for ${String(result.toolCallId ?? "")}]\n${body}`);
		}
	}
	const transcript = lines.join("\n\n");
	const head = system ? `${system}${protocol}` : protocol.trim();
	const merged = transcript ? `${head}\n\n---\n\n${transcript}` : head;
	if (merged.length <= maxChars) return {
		head,
		entries: lines,
		full: merged,
		transcript
	};
	const separator = transcript ? "\n\n---\n\n" : "";
	const budget = maxChars - head.length - separator.length;
	if (budget < 128) throw new AdapterLlmError("系统/工具定义超出 prompt 预算，请减少固定输入或扩大上限", "CONTEXT_WINDOW_EXCEEDED");
	const sentTranscript = truncateMiddle(transcript, budget, .7);
	return {
		head,
		entries: lines,
		full: head + separator + sentTranscript,
		transcript: sentTranscript
	};
}
/**
* 完整 JSON 调用标记：`{"tool_calls":` 或 `{"tool_call":`（允许空白）。
*
* 🔴 2026-10-04：原先要求对象**以 `{"tool_calls":` 开头**，于是模型把调用写成
* `{"tool_ancestors":["pwsh"],"tool_calls":[…]}`（首个键是别的字段）时 `jsonMarker`
* 永不命中 ⇒ 不进捕获态 ⇒ 整个围栏块被当正文透传 ⇒ 该轮零工具调用、agent loop
* 判定回合完成（现场表现为「停顿」）。更糟的是泄漏正文会进历史，模型下一轮照抄自己，
* 于是从偶发变成持续复现（实测同一会话 turn3/turn4 逐字相同的泄漏块）。
*
* 而下游 `parseToolCallJson` 本来就是宽容的（直接读 `parsed.tool_calls`，
* 不要求它是首键），所以这纯粹是**入口判定**的缺口 —— 能进捕获态就能正确解析。
*
* 现在容忍 `tool_calls` 之前的其它字段：前缀部分限 240 字符，且要求 `{` 之后紧跟一个
* **带引号的键**（而不是任意字符），以免把正文里恰好含 `, "tool_calls":` 的片段
* 误判成调用对象。
*/
const MARKER_RE = /\{\s*(?:"(?:[^"\\]|\\.)*"\s*:[\s\S]{0,240}?)?\s*"tool_calls?"\s*:/;
/**
* 🔴 2026-11-04 **主协议**：`DO:{...}`（与模型自己思考链里的工具调用写法一致）。
*
* 为什么换（用户实测 + 提案）：网页版模型在**思考链**里就是用 `DO:` 写调用的，
* 让它用同一套写法，它不需要在两套语法之间切换 —— 我们原来要求的 ```dsh-tool 围栏
* 对它来说是"另一种方言"，它时不时退回原生标记（DSML）就是我们一直在擦的泄漏。
*
* 判据：**行首**（可带缩进）的 `DO:`，后面必须是 `{`（允许空格）。
* 行首这个约束很重要 —— 正文里偶尔出现的 "DO:"（解释协议时）不会被当成调用。
* 围栏 / XML / DSML 三种**仍然全部支持**（兜底，防模型旧习惯），见 `drain()` 的三路分支。
*/
const DO_MARKER_RE = /(^|\n)[ \t]*(?:LIDOW|DO):[ \t]*(?=\{)/i;
/**
* 行首的**裸单调用** `{"name":…}`。
*
* 为什么需要：`context-feed` 的**末尾预填**会在 prompt 最后写下 `DO:` ——模型于是只续写
* `{"name":"…","arguments":{…}}`，**不带** `DO:` 前缀。不认这个形态，预填就等于白加
* （模型按我们的引导输出了，我们却看不见）。
* 行首限定是关键：正文里出现的 JSON 示例通常有缩进/语言前缀，不会正好顶格 `{"name":`。
*/
const BARE_CALL_RE = /(^|\n)[ \t]*\{\s*"name"\s*:\s*"[^"]*"\s*,\s*"arguments"\s*:/;
/**
* JSON 对象的开头（`{` + 一个带引号的键）。
*
* 用途只有一个：当**裸 JSON**（无围栏）的调用对象前缀比 `HOLD_BACK_CHARS` 窗口还长时，
* 末尾窗口里已经找不到那个 `{`，`partialMarkerSuffixLength` 就判不出该扣留
* ⇒ 半截对象当正文吐出。这里用它给 pending 里的对象开头找一个**锚点**，
* 扣留方式与上面的围栏分支同构。
*
* 要求 `{` 之后是**带引号的键**（不是任意字符），把正文里 `{` 后接散文的情形挡在外面。
*/
const JSON_OBJECT_OPEN_RE = /\{\s*"(?:[^"\\]|\\.)*"\s*:/;
/**
* XML 风格调用标记（实测：思考模式下模型偶尔改用这套标记，形如
* `<tool_calls><invoke name="read"><parameter name="file_path">…</parameter></invoke></tool_calls>`；
* 亦兼容 DeepSeek 自家的 DSML 前缀与 `dsml-` 连字符变体）。
*
* ⚠️ 2026-09-10 实测泄漏样本（真正的乱码来源）：模型把 DSML 前缀写成**重复的全角竖线**，
* 且包裹标签名退化成 `calls`：
*   `<` + `｜｜` + `DSML` + `｜｜` + ` ` + `calls>`
* 旧写法只容忍单个竖线（`[|｜]`），于是 `<` 后吃掉一个 `｜` 就要求紧跟 `DSML`，
* 却撞上第二个 `｜` → 整个标记认不出来 → 不进捕获态 → 原样进正文 → GUI 渲染成乱码。
* 现在竖线按 `+` 容忍（含全角/半角混用），并把 `calls` 也列入包裹标签名。
*/
const WRAPPER_NAMES = "tool_calls|tool_call|function_calls|calls";
/**
* DSML 前缀（竖线段**或** `dsml-` 连字符段），**整组可选**。
*
* 🔴 2026-10-03 修掉一个连踩两次的坑：此前是两个**各自独立**的可选片段
* （`DSML_PREFIX` 自带 `?`，再串一个 `(?:dsml-)?`）。写成 `A? B? invoke` 时，
* `A?` 里的 `?` 会让**整组都能为空** ⇒ "无前缀也匹配 invoke" ⇒ 正文里正常讨论的
* `<invoke>` 被吞（logic-test 守着这条）。**可选性只能写在整个片段的外层**，
* 两个变体必须放进同一个交替里。现在 `stripStrayToolMarkup` 里 `invoke` 用的就是这个
* 片段的**非可选**写法 `DSML_PREFIX_ONLY`。
*
* 另修：`dsml-` 与标签名之间**允许空白**（`<dsml- calls>`）。旧写法只认 `<dsml-calls>`，
* 而模型两种都吐 ⇒ 带空格那种整块原样上屏（144 组合矩阵里 24 个泄漏）。
* ⚠️ 之所以一直没暴露：现有用例只写了无空格形态（`check-dsml-stray.mjs` / `logic-test.mjs`）——
* **测的形态和现场形态不是同一个**。与「0.6.28 思考分支跳过全部四道网」同类。
*/
/**
* DSML 前缀：竖线段或 `dsml-` 连字符段。
*
* ⚠️ 竖线**之间允许空白**：实测形态除了 `<｜｜DSML｜｜`，还有 `<｜ ｜DSML｜｜`（模型把两根竖线
* 拆开写）。旧写法 `[|｜]+\s*DSML` 只认"连续竖线"，于是这种形态整套判据都认不出来
* （解析、剥离、半截 hold-back 三处各写一份口径，改一处没用）。
* 改成 `(?:[|｜]\s*)+` 后统一覆盖：单根、多根、带空格都算。
*/
const DSML_PREFIX_BODY = "(?:[|｜]\\s*)+DSML\\s*[|｜]+\\s*|\\s*dsml-\\s*";
/** 整组可选（前缀可有可无）。 */
const DSML_PREFIX = `(?:${DSML_PREFIX_BODY})?`;
/** 整组**必需**（给"必须有前缀才剥"的场合用，如 `invoke`）。 */
const DSML_PREFIX_ONLY = `(?:${DSML_PREFIX_BODY})`;
const XML_STARTER_RE = new RegExp(`<\\s*${DSML_PREFIX}(${WRAPPER_NAMES}|invoke)\\b|<\\s*${DSML_PREFIX_ONLY}parameter\\b`, "i");
const FENCE_HEAD_RE = /^[ \t]*\n?```[ \t]*\n?/;
/** 捕获态里出现的围栏（含语言名、不要求行首）。 */
const FENCE_ANY_HEAD_RE = /\n?[ \t]*```[ \t]*[a-zA-Z0-9_-]*[ \t]*\n?/;
/**
* 我们自己的调用围栏**开栏**：` ```dsh-tool `（0.6.38）。
*
* ⚠️ **只认带这个语言名的开栏**，绝不能碰裸 ` ``` ` —— 裸围栏是正常回答里的代码块
* （`check-auto-continue` N03 与 `check-tools-section` 各有用例守着）。
* ⚠️ 判据里**不能加"后面不是闭栏"的负向断言**：逐字符分块时开栏先到（JSON 还没来），
* 那条断言会把它误判成闭栏而放行出去 ⇒ 开栏整行漏进正文（实测第 24 字符处）。
* 开栏/闭栏之分交给 `sawCallFence` 记录去分辨，不在这里猜。
*/
const CALL_FENCE_NAME = "dsh-tool";
const CALL_FENCE_OPEN_RE = new RegExp(`\`\`\`[ \\t]*${CALL_FENCE_NAME}[ \\t]*\\n?`, "i");
/**
* 闭栏（可能带语言名）。**只在 sawCallFence 为真时使用** ——
* 那表示开栏已经被剥掉，这个闭栏必定是调用块的另一半。
*
* ⚠️ 闭栏**不能**在 `drain()` 里按"位置"裸判（`/\n?```…$/` 那种）：用户正常回答里的
* 代码块闭栏也会命中，逐字符分块时必现（`check-auto-continue` N03 抓到过）。
*/
const CALL_FENCE_TAIL_RE = /\n?[ \t]*```[ \t]*(?:[a-zA-Z0-9_-]*)[ \t]*\n?$/;
/**
* 剥掉**属于调用块**的围栏（0.6.38）。
*
* ⚠️ 这里可以**无条件剥所有围栏**（包括裸 ``` 和 ```json）：进入本函数的文本都已经
* 确定属于一个调用块 —— 捕获态的 buffer，或紧跟其后残留的部分。
* 那个"不要误伤用户代码块"的约束在**别处**（`drain()` 里对**普通正文**的判据），
* 那里用 `CALL_FENCE_OPEN_RE` + `sawCallFence` 把关。
* 模型也常用 ```json 包裹调用（`logic-test` 有用例守着），那些围栏同样该剥。
*/
function stripCallFence(text) {
	return text.replace(/```[ \t]*[a-zA-Z0-9_-]*[ \t]*\n?/g, "");
}
/**
* 开/收标签前缀（宽容写法）。严格解析与宽容解析**必须共用同一套**，否则会出现
* 「findXmlToolCallEnd 认得出收尾、parseXmlToolCalls 认不出 invoke」→ 整块被降级成正文泄漏。
* 覆盖：`< invoke`（标签名带空白）、单/重复竖线的 DSML 前缀（含全角）、`<dsml-invoke>`。
*/
const TAG_OPEN_PREFIX = `<\\s*${DSML_PREFIX}`;
const TAG_CLOSE_PREFIX = `<\\/\\s*${DSML_PREFIX}`;
const XML_CLOSE_NAMES = `parameter|invoke|${WRAPPER_NAMES}`;
/**
* 归一化 DSML 噪声 → 标准标签。
* 竖线支持**重复与全角**（实测样本是双全角竖线），并连带吃掉其后的空白，
* 让标签名紧跟在 `<` 之后（`<` + 前缀 + ` ` + `invoke` → `<invoke`）。
*/
function normalizeDsml(text) {
	return text.replace(new RegExp(`<(/?)${DSML_PREFIX}`, "gi"), "<$1").replace(/<\s*dsml-\s*/gi, "<").replace(/<\/\s*dsml-\s*/gi, "</");
}
/**
* JSON 调用标记前缀（用于跨包 hold-back 判断）。
* ⚠️ 2026-09 事故：真实分块会把标记切成 `{"tool` + `_calls":[{"name":…` 两半。
* 旧实现比较时多拼了一个引号（`{'{"' + body}`，而 body 已含前引号 → `{""tool`），
* 于是「末尾是潜在前缀」永远判 false → 半截标记被当正文吐出去、后半个再也拼不回完整标记
* → 整个 JSON 泄漏成正文。修复见 partialMarkerSuffixLength。
*/
const JSON_MARKER_STARTERS = ["{\"tool_calls\"", "{\"tool_call\""];
/**
* XML 标记前缀（用于跨包 hold-back 判断）。`calls` 是实测出现的退化包裹名。
*
* ⚠️ `dsml-` 连字符条目必须同时列**带空格**形态（`<dsml- calls>`）：hold-back 判据是
* "逐字符比对 starter 前缀"，少列一种 ⇒ 跨包切分时判不出前缀 ⇒ 半截标记当正文吐出。
* 这条与 dsml- 前缀的修复是同一根因（2026-10-03）。
*/
const XML_MARKER_STARTERS = [
	"<tool_calls",
	"<tool_call",
	"<function_calls",
	"<calls",
	"<invoke",
	"<dsml-tool_calls",
	"<dsml-invoke",
	"<dsml- tool_calls",
	"<dsml- invoke",
	"<dsml- calls"
];
/**
* 判断 text 末尾是否是（可能的）标记前缀 —— 决定是否 hold back。
* @returns 需要保留在缓冲区里的尾部字符数（0 = 无需保留）
*/
function partialMarkerSuffixLength(text) {
	const from = Math.max(0, text.length - 32);
	const raw = text.slice(from);
	const braceAt = raw.lastIndexOf("{");
	const angleAt = raw.lastIndexOf("<");
	const startAt = Math.max(braceAt, angleAt);
	if (startAt === -1) return 0;
	const held = raw.length - startAt;
	const normalized = normalizeDsml(raw.slice(startAt));
	if (normalized.startsWith("{")) {
		if (MARKER_RE.test(normalized)) return 0;
		const body = normalized.replace(/^\{\s*/, "").replace(/\s+/g, "");
		if (JSON_MARKER_STARTERS.some((starter) => starter.startsWith(`{${body}`))) return held;
		if (!normalized.includes("}")) return held;
		return 0;
	}
	if (normalized.startsWith("<")) {
		if (XML_STARTER_RE.test(normalized)) return 0;
		const lower = normalized.toLowerCase().replace(/\s+/g, "");
		if (XML_MARKER_STARTERS.some((starter) => starter.startsWith(lower))) return held;
		const loose = lower.replace(/[|｜]|dsml/g, "");
		if (/^<\/?[a-z_]*$/.test(loose) && XML_MARKER_STARTERS.some((starter) => starter.startsWith(loose))) return held;
		return 0;
	}
	return 0;
}
/** 从 index 0 起抽取一个配平的 JSON 对象；不完整返回 null。 */
function extractBalancedJson(text) {
	if (text[0] !== "{") return null;
	let depth = 0;
	let inString = false;
	let escape = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (escape) {
			escape = false;
			continue;
		}
		if (ch === "\\" && inString) {
			escape = true;
			continue;
		}
		if (ch === "\"") {
			inString = !inString;
			continue;
		}
		if (inString) continue;
		if (ch === "{") depth += 1;
		else if (ch === "}") {
			depth -= 1;
			if (depth === 0) return {
				json: text.slice(0, i + 1),
				end: i + 1
			};
		}
	}
	return null;
}
/** 读取一个 XML 属性值（支持双引号/单引号/裸值）。 */
function readAttr(attrs, name) {
	const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>/]+))`, "i").exec(attrs);
	if (!match) return void 0;
	return match[1] ?? match[2] ?? match[3];
}
/**
* 宽容 JSON 解析。实测场景：模型把 Windows 路径写成 `"D:\apps\DSH"`（单个反斜杠，
* 非法转义），JSON.parse 直接抛错 → 工具调用解析失败、整段标记被当正文吐给用户。
* 先试原样；失败则修补：非法转义补成字面反斜杠、字符串内裸换行转义、去尾逗号。
*/
function parseJsonLenient(text) {
	try {
		return JSON.parse(text);
	} catch {}
	for (const candidate of jsonRepairCandidates(text)) try {
		const parsed = JSON.parse(candidate);
		if (parsed !== void 0) return parsed;
	} catch {}
}
/**
* 依次尝试的修复候选（只在原样解析失败时使用）。顺序有讲究：
*
* 先跑「路径尾反斜杠」启发式（`"…\app.asar\"` 里的 `\"` 是转义引号 → 字符串不终止，
* 必须在切分字符串**之前**修，否则整个字符串范围都会错），再跑字符串级修复。
*
* 字符串级修复的智能规则：若某字符串里出现**非法转义**（如 `\A`），说明模型是「原样写出」
* 未转义的反斜杠 —— 此时该字符串内所有反斜杠都按字面处理，否则 `\resources` 里的 `\r`
* 会被 JSON 当成回车，路径被悄悄改坏（实测用户样本 #2）。
* 若字符串里没有非法转义，则只做保守修补（保留 `\\`、`\"` 等合法转义）。
*/
/**
* 修复「**字符串值里出现未转义的双引号**」——实测最高频的坏法，也是「自动停止」的元凶。
*
* 实测（2026-09-10 23:27:13，deepseek-reasoner）：命令天然写作
*   `Get-ChildItem "$env:USERPROFILE\.dsh" | Select-Object Name`
* 模型把这串里的引号**原样**塞进 JSON 字符串 → `Expected ',' or '}' after property value`
* → 整条调用被丢弃 → 那一轮没有工具调用 → agent loop 认为回合正常结束
* → 用户看到的症状就是「说半句就停了」。
*
* 判据（对 JSON 语法是稳的）：在字符串内部遇到双引号时，向后跳过空白看一个字符 ——
* 只有它还是 `,` `}` `]`（或文本结束）时才说明字符串真的结束；否则该引号是内容里的字面引号。
*
* ⚠️ 冒号必须**按位置**区别对待：`"` 后面跟 `:` 只在「键的位置」才是结构符。
* 若把值里的 `"` + `:` 也当成结束，那么命令内嵌 JSON 时会误判，例如
*   `node -e "const o={"a":1}"`
* 里的 `"a"` 会被当成字符串收尾 → 后面全部错位 → 整条调用照样被丢弃（我第一版就踩了这个洞）。
* 因此这里跟踪「进入字符串时是否处于键位置」（上一结构符是 `{` / `,` / `[`）。
*/
function escapeInnerQuotes(text) {
	let out = "";
	let inString = false;
	let keyPosition = false;
	let lastStructural = "";
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (!inString) {
			if (ch === "\"") {
				inString = true;
				keyPosition = lastStructural === "{" || lastStructural === "," || lastStructural === "[";
				out += ch;
				continue;
			}
			if (!" 	\n\r".includes(ch)) lastStructural = ch;
			out += ch;
			continue;
		}
		if (ch === "\\") {
			out += ch + (text[i + 1] ?? "");
			i += 1;
			continue;
		}
		if (ch === "\"") {
			let j = i + 1;
			while (j < text.length && " 	\n\r".includes(text[j])) j++;
			const next = text[j];
			if (next === "," || next === "}" || next === "]" || next === void 0 || next === ":" && keyPosition) {
				inString = false;
				lastStructural = next === void 0 ? "" : next;
				out += ch;
			} else out += "\\\"";
			continue;
		}
		out += ch;
	}
	return out;
}
/**
* ⚠️ 刻意**不提供**「更激进的猜测」候选（例如把 `"` 后跟 `}` 也一律当内容）。
* 试过，结果是灾难：外层键的收尾引号也会被转义 → 整个载荷被搅坏；
* 而且即使侥幸解析成功，也可能交出一条**被改坏的命令**并真的执行它。
* 嵌套引号（`node -e "console.log({"k":"v"})"`）在原理上无法靠单字符前瞻消歧 ——
* 这种极端用例的正确处置是**拒绝 + 重试**（重试后模型通常会改用更简单的写法），
* 而不是猜。宁可拒绝，也绝不交出坏命令。
*/
function* jsonRepairCandidates(text) {
	const pathTail = (value) => value.replace(/([A-Za-z]:[^"]*?)\\"(?=[,}\]\s])/g, "$1\\\\\"");
	for (const base of [text, ...structuralRepairCandidates(text)]) for (const variant of [base, escapeInnerQuotes(base)]) {
		yield repairJsonText(pathTail(variant), { mode: "smart" });
		yield repairJsonText(variant, { mode: "smart" });
		yield repairJsonText(pathTail(variant), { mode: "conservative" });
		yield repairJsonText(variant, { mode: "conservative" });
	}
}
/**
* 结构性修复候选：模型写的 tool_calls JSON 常有**括号结构错误**（漏写闭合、数组/对象闭合顺序错乱）。
*
* 已覆盖的实测形态：
*  - 每个调用对象少写一个 `}`（2026-09 事故 #4：批量 3 个调用各少一个）
*  - arguments 写成数组、且 `]`/`}` 顺序错乱（2026-09-11 事故 #5：
*    `{"tool_calls":[{"name":"pwsh","arguments":[{…}}]}`  ← args 数组没闭合就写了 `}`）
*  - 外层对象少写收尾 `}`
*
* 做法（rebuildToolCallJson）：栈引导重排 —— 遇到不匹配的闭合符时，**插入缺失的容器闭合**
* 使其匹配。只插入括号，绝不改写字符串内容。配合 parseToolCallJson 的
* 「arguments 数组 → 取唯一元素」解包，这类调用可以完整恢复并执行。
*/
function* structuralRepairCandidates(text) {
	if (!/^\s*\{\s*"tool_calls?"\s*:\s*\[/.exec(text)) return;
	const rebuilt = rebuildToolCallJson(text);
	if (rebuilt && rebuilt !== text) yield rebuilt;
}
/**
* 栈引导的 tool_calls JSON 重排（只在严格解析失败后使用，**只插入括号、绝不改写字符串内容**）。
*
* 规则：
*  1) 正常的开/闭符合配 → 原样输出并弹栈；
*  2) 闭合符与栈顶不匹配 → 在其前**插入**能使它匹配的闭合序列（有上限保护），再正常闭合；
*  3) `,` 出现在 tool_calls 数组的元素层级、而栈顶是未闭合的调用对象 → 先补 `}`
*     （实测形态：批量调用每个元素都少写一个 `}`）；
*  4) 收尾按栈补齐剩余闭合。
*
* ⚠️ 安全闸门：扫描结束时若**仍在字符串内**（流被服务端 60s 上限截断的典型特征）→ 返回 null。
* 此时补括号会得到一条**被截断的命令**并真的执行它 —— 宁可拒绝（→ 重试），也不执行半条命令。
*/
function rebuildToolCallJson(text) {
	if (!/^\s*\{\s*"tool_calls?"\s*:\s*\[/.test(text)) return null;
	let out = "";
	const stack = [];
	let inString = false;
	let escape = false;
	let insertions = 0;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			out += ch;
			if (escape) escape = false;
			else if (ch === "\\") escape = true;
			else if (ch === "\"") inString = false;
			continue;
		}
		if (ch === "\"") {
			inString = true;
			out += ch;
			continue;
		}
		if (ch === "{" || ch === "[") {
			stack.push(ch);
			out += ch;
			continue;
		}
		if (ch === "}" || ch === "]") {
			const want = ch === "}" ? "{" : "[";
			while (stack.length > 0 && stack[stack.length - 1] !== want) {
				if (insertions >= 8) return null;
				out += stack[stack.length - 1] === "{" ? "}" : "]";
				stack.pop();
				insertions += 1;
			}
			if (stack.length === 0) return null;
			stack.pop();
			out += ch;
			continue;
		}
		if (ch === ",") {
			const bracketIndex = stack.indexOf("[");
			if (bracketIndex === 1 && stack.length - bracketIndex - 1 === 1 && stack[stack.length - 1] === "{" && /^\s*\{\s*"name"\s*:/.test(text.slice(i + 1))) {
				out += "}";
				stack.pop();
				insertions += 1;
			}
			out += ch;
			continue;
		}
		out += ch;
	}
	if (inString) return null;
	if (insertions > 8) return null;
	while (stack.length > 0) {
		out += stack[stack.length - 1] === "{" ? "}" : "]";
		stack.pop();
	}
	return out;
}
/**
* 修复常见 JSON 语法问题。
* @param options.mode - `smart`（默认）：字符串内出现非法转义时，把该字符串所有反斜杠按字面
*   处理（模型原样写路径的常态，避免 `\r`/`\n`/`\t` 被误当转义）；
*   `conservative`：只补非法转义，其余原样保留。
*/
function repairJsonText(text, options = {}) {
	const mode = options.mode ?? "smart";
	let out = "";
	let inString = false;
	let buf = "";
	const flushString = () => {
		const raw = buf;
		const body = mode === "smart" && hasInvalidEscape(raw) ? literalizeBackslashes(raw) : escapeInvalidEscapes(raw);
		out += `"${body}"`;
		buf = "";
	};
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (!inString) {
			if (ch === "\"") {
				inString = true;
				buf = "";
				continue;
			}
			out += ch;
			continue;
		}
		if (ch === "\\") {
			const next = text[i + 1];
			if (next === void 0) {
				buf += "\\\\";
				continue;
			}
			buf += ch + next;
			i += 1;
			continue;
		}
		if (ch === "\"") {
			flushString();
			inString = false;
			continue;
		}
		if (ch === "\n") {
			buf += "\\n";
			continue;
		}
		if (ch === "\r") {
			buf += "\\r";
			continue;
		}
		if (ch === "	") {
			buf += "\\t";
			continue;
		}
		buf += ch;
	}
	if (inString) flushString();
	return out.replace(/,(\s*[}\]])/g, "$1");
}
/** 字符串里是否存在「非法转义」（判断模型是否原样写出了未转义的反斜杠）。 */
function hasInvalidEscape(body) {
	for (let i = 0; i < body.length; i++) {
		if (body[i] !== "\\") continue;
		const next = body[i + 1];
		if (next === void 0) return true;
		if (!"\"\\/bfnrtu".includes(next)) return true;
		i += 1;
	}
	return false;
}
/**
* 把「模型原样写出的字符串」按字面语义重新转义。
* 逐字符处理以避免正则的重复加倍：`\\` 保留为一个字面反斜杠、`\"` 保留为转义引号，
* 其余单个反斜杠一律补成 `\\`（关键：让 `\resources` 里的 `\r` 不再变成回车）。
*/
function literalizeBackslashes(raw) {
	let out = "";
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i];
		if (ch !== "\\") {
			out += ch;
			continue;
		}
		const next = raw[i + 1];
		if (next === "\\") {
			out += "\\\\";
			i += 1;
			continue;
		}
		if (next === "\"") {
			out += "\\\"";
			i += 1;
			continue;
		}
		out += "\\\\";
	}
	return out;
}
/** 只把「非法转义」补成字面反斜杠，合法转义原样保留。 */
function escapeInvalidEscapes(body) {
	let out = "";
	for (let i = 0; i < body.length; i++) {
		const ch = body[i];
		if (ch !== "\\") {
			out += ch;
			continue;
		}
		const next = body[i + 1];
		if (next === void 0) {
			out += "\\\\";
			continue;
		}
		if ("\"\\/bfnrtu".includes(next)) {
			out += ch + next;
			i += 1;
			continue;
		}
		out += "\\\\";
	}
	return out;
}
/** 去掉 CDATA 包装并按 JSON 解析值（解析不出就当字符串）。 */
function parseParameterValue(raw, stringAttr) {
	let text = raw.trim();
	const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(text);
	if (cdata) text = cdata[1];
	if (text === "") return "";
	/**
	* 🔴 显式 `string="true"` ⇒ **保持字符串**，不做 JSON 解码。
	*
	* 语义来自 DSML 本身：`string="false"` 表示「值按 JSON 解」，缺省/true 表示「原样当字符串」。
	* 我们缺省仍是"能解析就解析"（兼容既有行为：数字/布尔参数会被 schema 校验需要），
	* 但**显式声明 true 时必须尊重** —— 否则
	*   <parameter name="code" string="true">123</parameter>
	* 会变成数字 123，把「内容就是这几个字符」的字段类型改掉。
	*/
	if (stringAttr !== void 0 && /^(?:true|yes|1)$/i.test(stringAttr.trim())) return text;
	const parsed = parseJsonLenient(text);
	return parsed === void 0 ? text : parsed;
}
/**
* 🔴 0.6.40：剥掉 DSML 的 `<parameter name="arguments">` **包装层**。
*
* ## 为什么必须剥
*
* 真机实测（2026-10-04 20:03，DSH 会话 `8a66f573`）第一次抓到 **DSML 被当成调用执行**：
* 模型写成
* ```
* <｜｜DSML｜｜invoke name="pwsh">
*   <｜｜DSML｜｜parameter name="arguments" string="false">{"command":"node …"}</parameter>
* </｜｜DSML｜｜invoke>
* ```
* `parseParameterValue` 会把那段 JSON **解析成对象**，于是参数表变成
* `{arguments: {command: …}}` ⇒ 执行器报 `missing required property "command"`，
* 而**模型看不懂这条报错**（它并不知道参数被包了一层），下一轮继续写错的。
*
* ⇒ 这一层必须在解析时剥掉，而不是指望模型自己发现。
*
* ## 为什么两种形态都要处理
*
* - **对象**：`parseParameterValue` 已把内文解析成对象（上面那种，最常见）
* - **字符串**：整份 JSON 被当字符串塞进来（值不是对象）⇒ 补一次解析
*
* ⚠️ **只剥"只有一个 `arguments` 键"的情况** —— 多个键时那不是包装层，
* 硬剥会把真的参数名（某个工具恰好有 `arguments` 参数）丢掉。
*
* 两条解析路径（`parseXmlToolCalls` 与 `salvageXmlToolCalls`）**都要走这里** ——
* salvage 是"收尾不全"的兜底，遇到坏形态的概率更高。
*/
function unwrapDsmlArguments(args) {
	const wrapped = args.arguments;
	if (wrapped === void 0) return args;
	if (typeof wrapped === "string") {
		const reparsed = parseJsonLenient(wrapped);
		if (reparsed && typeof reparsed === "object" && reparsed !== null && !Array.isArray(reparsed)) {
			if (Object.keys(args).length === 1) return reparsed;
		}
		return args;
	}
	if (wrapped && typeof wrapped === "object" && !Array.isArray(wrapped)) {
		if (Object.keys(args).length === 1) return wrapped;
	}
	return args;
}
/**
* 解析 XML/DSML 风格的工具调用块（整块文本，可能含多个 invoke）。
* 支持：`<tool_calls>`/`<function_calls>` 包裹、裸 `<invoke>`、`|DSML|` 前缀、
* CDATA 值、属性任意顺序、围栏包裹。
*/
/**
* XML 家族里**最后一个闭合调用块之后**的正文。
*
* 为什么需要它（0.1.82）：XML 捕获态是一直吃到轮末的（`flush` 才结算）。收不到包裹收尾时，
* 整段——包括调用块**之后的正文**——都留在 buffer 里；而 `flush` 只回吐 `calls`，
* 那段正文既不回吐也不计入 rejected ⇒ 回答"凭空中断"，且日志里零线索。
* 这里只负责定位"最后一个 `</invoke>` 家族收尾之后"的部分，交给 flush 剥残片后透出。
* 找不到收尾标签（抢救解析路径）时返回空串 —— 保持旧行为，不猜。
*/
function xmlToolCallTail(block) {
	const text = normalizeDsml(block).replace(FENCE_HEAD_RE, "").replace(/```\s*$/, "");
	const closeRe = new RegExp(`${TAG_CLOSE_PREFIX}invoke\\s*>`, "gi");
	let end = -1;
	let match;
	while ((match = closeRe.exec(text)) !== null) end = match.index + match[0].length;
	return end >= 0 ? text.slice(end) : "";
}
function parseXmlToolCalls(block) {
	const text = normalizeDsml(block).replace(FENCE_HEAD_RE, "").replace(/```\s*$/, "");
	const invokeRe = new RegExp(`${TAG_OPEN_PREFIX}invoke\\b([^>]*)>([\\s\\S]*?)${TAG_CLOSE_PREFIX}invoke\\s*>`, "gi");
	const calls = [];
	let invoke;
	while ((invoke = invokeRe.exec(text)) !== null) {
		const name = readAttr(invoke[1], "name");
		if (!name) continue;
		const body = invoke[2];
		let args = {};
		let sawParam = false;
		const paramRe = new RegExp(`${TAG_OPEN_PREFIX}parameter\\b([^>]*)>([\\s\\S]*?)${TAG_CLOSE_PREFIX}parameter\\s*>`, "gi");
		let param;
		while ((param = paramRe.exec(body)) !== null) {
			const key = readAttr(param[1], "name");
			if (!key) continue;
			sawParam = true;
			args[key] = parseParameterValue(param[2], readAttr(param[1], "string"));
		}
		if (!sawParam) {
			const inner = body.trim();
			if (inner) {
				/**
				* ⚠️ 必须用 `parseJsonLenient`：模型写 Windows 路径（`"D://apps"`）是**非法 JSON 转义**，
				* 用 `JSON.parse` 直接抛 ⇒ 掉进 `_raw` ⇒ 参数全丢、执行器报缺参。
				* 抢救路径一直用的是 lenient，两条路径不能分叉。
				*/
				const parsed = parseJsonLenient(inner);
				if (parsed !== void 0 && parsed && typeof parsed === "object") Object.assign(args, parsed);
				else if (parsed !== void 0) args._raw = parsed;
				else args._raw = inner;
			}
		}
		args = unwrapDsmlArguments(args);
		calls.push({
			id: `call_${randomUUID().replace(/-/g, "").slice(0, 20)}`,
			name,
			arguments: JSON.stringify(args)
		});
	}
	if (calls.length > 0) return calls;
	return salvageXmlToolCalls(text);
}
/**
* 宽容抢救：模型写出的 XML 调用块**收尾不全**时的最后一道网。
*
* 实测泄漏样本（2026-09，正是「一个字符一行」乱码的来源）：
*   `<tool_calls><invoke name="pwsh"><parameter name="command">…</parameter>`
* —— 参数值写完了，但**缺内层 `</invoke>`**（流被服务端上限截断时常见）。此时严格解析
* 认不出 invoke（它的正则要求 `</invoke>` 收尾），于是整块被当正文吐给用户；
* 而 Web GUI 把命令行里的 `$…$` 当 KaTeX 渲染 → 用户看到「一个字符一行 + 弯引号」的乱码。
* （注：只缺最外层 `</tool_calls>` 的情形严格解析本来就能兜住，不是泄漏源。）
*
* 做法：不依赖任何闭合标签，只按「`<invoke name=…>` 开标签 → 下一个开标签或块尾」切段取值。
* ⚠️ 只在**严格解析完全失败**时兜底，因此不会抢占正常路径。
* 宁可能截断也不要泄漏 —— 截断的调用会在下一轮被模型自己纠正。
*/
function salvageXmlToolCalls(text) {
	const invokeStartRe = new RegExp(`${TAG_OPEN_PREFIX}invoke\\b([^>]*)>`, "gi");
	const starts = [];
	let match;
	while ((match = invokeStartRe.exec(text)) !== null) starts.push({
		index: match.index,
		end: invokeStartRe.lastIndex,
		attrs: match[1]
	});
	if (starts.length === 0) return null;
	const calls = [];
	for (let i = 0; i < starts.length; i++) {
		const name = readAttr(starts[i].attrs, "name");
		if (!name) continue;
		const bodyStart = starts[i].end;
		const nextStart = starts[i + 1]?.index ?? text.length;
		const body = text.slice(bodyStart, nextStart);
		calls.push({
			id: `call_${randomUUID().replace(/-/g, "").slice(0, 20)}`,
			name,
			arguments: JSON.stringify(unwrapDsmlArguments(salvageXmlParameters(body)))
		});
	}
	return calls.length > 0 ? calls : null;
}
/** 从残缺的 invoke 内文里取出参数：按开标签切段，值取到下一个开标签或段尾。 */
function salvageXmlParameters(body) {
	const args = {};
	const paramStartRe = new RegExp(`${TAG_OPEN_PREFIX}parameter\\b([^>]*)>`, "gi");
	const found = [];
	let match;
	while ((match = paramStartRe.exec(body)) !== null) {
		const key = readAttr(match[1], "name");
		if (key) found.push({
			start: match.index,
			end: paramStartRe.lastIndex,
			key,
			stringAttr: readAttr(match[1], "string")
		});
	}
	for (let i = 0; i < found.length; i++) {
		let valueEnd = found[i + 1] ? found[i + 1].start : body.length;
		/**
		* 收尾标签之后可能还有正文（`…x</…parameter>这里是正文`）⇒ 值必须在 `</…parameter>` 处截止，
		* 否则协议标记和正文会被塞进工具参数里。
		*/
		/**
		* ⚠️ 前缀**可选**：进到这里的文本已经过 `normalizeDsml`（把 `<｜｜DSML｜｜` 剥成了 `<`），
		* 所以现场更常见的是裸 `</parameter>`。只认带前缀的写法 ⇒ 这条修复等于没做。
		*/
		const closeAt = new RegExp(`<\\/\\s*(?:(?:${DSML_PREFIX_ONLY}))?parameter\\s*>`, "i").exec(body.slice(found[i].end, valueEnd));
		if (closeAt) valueEnd = found[i].end + closeAt.index;
		args[found[i].key] = parseParameterValue(stripXmlClosers(body.slice(found[i].end, valueEnd)), found[i].stringAttr);
	}
	if (found.length === 0) {
		const inner = stripXmlClosers(body).trim();
		if (inner) {
			const parsed = parseJsonLenient(inner);
			if (parsed && typeof parsed === "object") Object.assign(args, parsed);
			else args._raw = inner;
		}
	}
	return args;
}
/** 剥掉值尾部残留的收尾标签与空白。 */
function stripXmlClosers(value) {
	const re = new RegExp(`(?:\\s*${TAG_CLOSE_PREFIX}(?:${XML_CLOSE_NAMES})\\s*>)+\\s*$`, "i");
	return value.replace(re, "");
}
/**
* 判断捕获到的协议块是否**确实是一次工具调用尝试**（而不是正文里恰好提到了 `<invoke>` 这类词）。
* 只用于「解析失败时该丢弃还是该透出」的裁决：
*  - 像调用 → 丢弃 + 告警（绝不泄漏成乱码，交给上层重试）
*  - 不像调用 → 当普通正文透出（绝不吞掉模型正文）
*/
function looksLikeToolCallBlock(mode, raw) {
	if (mode === "json") return MARKER_RE.test(raw);
	const text = normalizeDsml(raw);
	return new RegExp(`${TAG_OPEN_PREFIX}invoke\\b[^>]*\\bname\\s*=`, "i").test(text) || new RegExp(`${TAG_OPEN_PREFIX}parameter\\b[^>]*\\bname\\s*=`, "i").test(text);
}
/**
* 分类失败形态，用于诊断 —— 日志只保留前 400 字符，看不到后半段的坏点，
* 所以必须把「没收全」与「收全了但结构不对」分开，否则永远在猜。
*
*  - `unbalanced`：块没配平/没收全 —— 多半是流被服务端 60s 上限截断，不是模型写错；
*  - `unparsable`：块是完整的，但结构不符（漏括号、引号没转义、形状不对）；
*  - `echo`      ：载荷里裹着转写回声（模型在回放历史，不是在调用）。
*/
function classifyFailure(mode, raw) {
	if (/\[\s*Tool Result\b/i.test(raw)) return "echo";
	if (mode === "json") return extractBalancedJson(raw.replace(FENCE_HEAD_RE, "")) ? "unparsable" : "unbalanced";
	return findXmlToolCallEnd(raw) === -1 ? "unbalanced" : "unparsable";
}
/**
* 从本轮下发的工具定义里收集"每个工具声明了哪些参数"（2026-11-04）。
*
* 用途只有一个：扁平形态（`{"name":"write","file_path":…}`）里把**信封字段**挑出去 ——
* `{"name":"x","meta":{…}}` 会把 `meta` 当参数塞进 arguments（工具 schema 里根本没有它）。
* 判据必须来自**这一轮真的下发的 schema**，不能猜。
*
* 与 `buildToolSignature` 同一套形态判断：标准 JSON Schema 包裹取 `properties` 的键，
* DSH 扁平写法顶层键就是参数名。
* ⚠️ schema 缺失 / 认不出 / 一个参数都没声明 ⇒ **不收录**（解析时保持宽松）。
* 尤其不能把"没声明参数"当成"所有键都非法"——那会把正常的调用清成 `{}`。
*/
function collectToolParamNames(tools) {
	const out = /* @__PURE__ */ new Map();
	for (const tool of tools ?? []) {
		const name = typeof tool?.name === "string" ? tool.name : "";
		if (!name) continue;
		const node = asRecord(tool.parameters);
		if (!node) continue;
		const map = isWrappedSchema(node) ? asRecord(node.properties) : node;
		if (!map) continue;
		const keys = Object.keys(map);
		if (keys.length === 0) continue;
		out.set(name, new Set(keys));
	}
	return out;
}
/** 把解析出的 JSON 转成工具调用请求；非协议形状返回 null。 */
function parseToolCallJson(json, toolParams) {
	const parsed = parseJsonLenient(json);
	if (!parsed || typeof parsed !== "object") return null;
	const raw = Array.isArray(parsed.tool_calls) ? parsed.tool_calls : parsed.tool_call && typeof parsed.tool_call === "object" ? [parsed.tool_call] : typeof parsed.name === "string" || typeof parsed.tool === "string" ? [parsed] : null;
	if (!raw) return null;
	const calls = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object") continue;
		const name = typeof entry.name === "string" ? entry.name : typeof entry.tool === "string" ? entry.tool : "";
		if (!name) continue;
		/**
		* 🔴 2026-11-04（分享链接实证）：模型按协议写的是**扁平**形态 ——
		*   LIDOW:{"name":"write","file_path":"…","content":"…"}
		* 参数**没有**包在 `arguments` 里。旧逻辑只认 `arguments/parameters/args` ⇒
		* 拿到 `{}` ⇒ `write` 被执行、立刻报 missing required property（假失败 + 什么都没干）。
		* 这里补一条：没有那个包装键时，**把除 name/tool 之外的键当参数**（这正是模型的写法）。
		*/
		let args = entry.arguments ?? entry.parameters ?? entry.args;
		if (args === void 0) {
			const extra = { ...entry };
			delete extra.name;
			delete extra.tool;
			delete extra.id;
			delete extra.type;
			/**
			* 🔴 2026-11-04：**只接受这一轮 schema 声明过的键**。
			* 扁平形态里除 name/tool 之外的键并不都是参数 —— 模型会带信封字段
			* （实测：`{"name":"x","meta":{…}}` 的 `meta` 被塞进 arguments，工具报
			* unexpected property）。schema **未知**时保持旧行为（宽松），未知工具名也照常执行。
			*/
			const declared = toolParams?.get(name);
			if (declared) {
				for (const key of Object.keys(extra)) if (!declared.has(key)) delete extra[key];
			}
			args = Object.keys(extra).length > 0 ? extra : {};
		}
		if (Array.isArray(args) && args.length === 1 && args[0] && typeof args[0] === "object" && !Array.isArray(args[0])) args = args[0];
		if (typeof args === "string") {
			if (parseJsonLenient(args) === void 0) args = JSON.stringify({ _raw: args });
		} else try {
			args = JSON.stringify(args ?? {});
		} catch {
			args = "{}";
		}
		calls.push({
			id: `call_${randomUUID().replace(/-/g, "").slice(0, 20)}`,
			name,
			arguments: String(args)
		});
	}
	return calls.length > 0 ? calls : null;
}
/**
* 流尾兜底的 JSON 抢救（比 parseToolCallJson 多退一步）。
*
* 捕获缓冲里可能带着捕获后残留的多余字符（围栏、正文），此时整段 `JSON.parse` 必然失败，
* 但**配平的前缀本身是好的调用** —— 取前缀再解析，别把能救的调用整批丢掉。
* 注意：不配平的截断仍由 structuralRepairCandidates 的安全闸门拒绝（宁可不执行半条命令）。
*/
function parseSalvagedToolCallJson(buffer, toolParams) {
	const text = buffer.replace(FENCE_ANY_HEAD_RE, "").replace(/^\s+/, "");
	const direct = parseToolCallJson(text, toolParams);
	if (direct) return direct;
	const balanced = extractBalancedJson(text);
	if (balanced && balanced.end < text.length) return parseToolCallJson(balanced.json, toolParams);
	return null;
}
/**
* 在捕获缓冲里找 XML 调用块的结束位置（含结束标签）。
* - 包裹式（`<tool_calls>` / `<function_calls>`）：找对应闭合标签
* - 裸 `<invoke>`：找到 `</invoke>` 后继续吞并紧随其后的 invoke 块（同一批调用）
* 返回 -1 表示尚未收全（继续等流）。
*/
function findXmlToolCallEnd(buffer) {
	const text = buffer;
	const wrapper = new RegExp(`<\\s*${DSML_PREFIX}(${WRAPPER_NAMES})\\b`, "i").exec(text);
	const startsWithWrapper = wrapper !== null && wrapper.index === 0;
	const isInvokeStart = (value) => new RegExp(`^\\s*<\\s*${DSML_PREFIX}invoke\\b`, "i").test(value);
	if (startsWithWrapper) {
		const tag = wrapper[1].toLowerCase();
		const match = new RegExp(`<\\/\\s*${DSML_PREFIX}${tag}\\s*>`, "i").exec(text);
		return match ? match.index + match[0].length : -1;
	}
	if (!isInvokeStart(text)) return -1;
	let cursor = 0;
	for (;;) {
		const slice = text.slice(cursor);
		if (!isInvokeStart(slice)) return cursor > 0 ? cursor : -1;
		const match = new RegExp(`<\\/\\s*${DSML_PREFIX}invoke\\s*>`, "i").exec(slice);
		if (!match) return -1;
		cursor += match.index + match[0].length;
		const rest = text.slice(cursor);
		if (isInvokeStart(rest)) continue;
		const stray = new RegExp(`^\\s*<\\/\\s*${DSML_PREFIX}(?:${WRAPPER_NAMES})\\s*>`, "i").exec(rest);
		if (stray) return cursor + stray[0].length;
		const tail = rest.trim();
		if (tail.startsWith("<") && /^<\/?\s*[|｜]?\s*[A-Za-z]{0,14}$/.test(tail)) return -1;
		return cursor;
	}
}
/**
* 剥掉「孤立的工具调用标记残片」。
*
* ⚠️ 2026-09-12 实测泄漏（用户截图里那句 `voke> </ calls>`）：模型把**包裹开始标签写丢**，
* 只留下闭合标签，或者只留下标签的后半截。这些残片不属于回答，但会绕过捕获逻辑
* （识别器只认 `<…invoke` / `<…calls>` 这类**开始**形态）落进正文缓冲，最后被当正文吐出去。
*
* 触发路径是 `flush()`：残片通常很短（`</|DSML|calls>` 只有 16 字符），
* 小于 HOLD_BACK_CHARS 就会被一直 hold 住，流结束时无条件吐出。
*
* 三道规则，从明确到宽松：
*   1. 带 DSML 前缀的孤立闭合标签 —— `</|DSML|calls>` / `</ | DSML | invoke>`
*      （DSML 是 DeepSeek 私有的标记名，正文里不可能正常出现，剥掉零风险）
*   2. 前缀被吃光的退化形态 —— `</ calls>` / `</invoke>`
*   3. 只剩后半截的 —— 独占一行的 `voke>`（`invoke>` 掉了头）
* 正文里正常讨论 XML 时通常写在代码围栏或行内代码里，形态与这三条不同。
*/
function stripStrayToolMarkup(text) {
	if (!text) return text;
	if (!/voke\s*>|calls?\s*>|tool_calls?\s*>|function_calls?\s*>|DSML/i.test(text)) return text;
	return text.replace(new RegExp(`<\\/?\\s*(?:${DSML_PREFIX_ONLY})?(?:${WRAPPER_NAMES})\\s*>|<\\/?\\s*${DSML_PREFIX_ONLY}invoke\\s*>|<\\/?\\s*${DSML_PREFIX_ONLY}parameter\\s*>`, "gi"), "").replace(new RegExp(`(^|\\n)[ \\t]*<\\/?[ \\t]+(?:${WRAPPER_NAMES})[ \\t]*>[ \\t]*(?=\\n|$)`, "gi"), "$1").replace(/(^|\n)[ \t]*(?:in)?voke\s*>\s*(?=\n|$)/gi, "$1");
}
/**
* 切掉可见正文里**残留的 DSML 标记**（完整对 + 未闭合残段 + 半截前缀）。
*
* 🔴 为什么不并进 `stripStrayToolMarkup`：那个函数被**流式过滤器**在缓冲尾巴上高频调用，
* 语义是"只清残片、别动内容"；而这里要的是"整对删掉、残段切到结尾"——两者对半截标记的处理相反。
* 2026-11-03 合并过一次，直接打红了 6 条流式用例（`check-dsml-stray` / `check-dsml-doubled-bars`）。
* 所以分开：流式路径保持原函数不动，**最终正文**再补这一刀。
*/
/**
* 切掉正文里残留的 `DO:{…}` 调用行（**围栏感知**：解释性代码块里的示例不动）。
*
* 正常路径上 `DO:` 在流式捕获阶段就被摘走了（`drain()` 的 `useDo` 分支），
* 这里兜的是两条**兜不住**的路：
*  - 解析失败被 abandon 之后的回吐；
*  - 历史回灌 —— 上一轮残留的 `DO:` 会被模型照抄（和 DSML 同一个坑，2026-11-03 实测）。
*/
function stripDoCalls(text) {
	if (!text || !/LIDOW:|DO:/i.test(text)) return text;
	const ranges = fencedRanges(text);
	const re = /(^|\n)([ \t]*)(?:LIDOW|DO):[ \t]*(?=\{)/gi;
	let out = "";
	let cursor = 0;
	let match;
	while ((match = re.exec(text)) !== null) {
		if (insideFence(match.index, ranges)) continue;
		const cutFrom = match.index + match[1].length;
		const bodyStart = match.index + match[0].length;
		const balanced = extractBalancedJson(text.slice(bodyStart));
		/**
		* 🔴 2026-11-04：`DO` 是英文常用词，正文里完全可能出现 `DO: {"foo": 1}`（解释协议/举例）。
		* 旧实现只要 `DO:` 后面跟了一个配平对象就整行删掉 ⇒ 用户的正文少一截。
		* 判据改成「这个对象真的能解析成工具调用」—— 调用必须带 name/tool，正文示例通常没有。
		*/
		if (balanced && !parseToolCallJson(balanced.json)) continue;
		const after = balanced ? bodyStart + balanced.end : text.length;
		const cutTo = balanced ? after + (/^[ \t]*\r?\n/.exec(text.slice(after))?.[0]?.length ?? 0) : text.length;
		out += text.slice(cursor, cutFrom);
		cursor = cutTo;
		re.lastIndex = cutTo;
	}
	return cursor === 0 ? text : out + text.slice(cursor);
}
/** 读开关：默认 `names`（只留技能名），`off` 原样保留，`all` 整块删掉。 */
function skillsMode() {
	const raw = String(process.env.DSH_WEB_LOGIN_STRIP_SKILLS ?? "").trim().toLowerCase();
	if (raw === "off" || raw === "0" || raw === "keep") return "off";
	if (raw === "all" || raw === "strip") return "all";
	return "names";
}
/** 从目录正文里抠出技能名（`- \`name\`: 描述` 或 `- name: 描述`）。 */
function skillNamesIn(block) {
	const names = [];
	for (const line of block.split("\n")) {
		const matched = /^\s*[-*]\s*`?([A-Za-z0-9][\w.-]*)`?\s*[:：]/.exec(line);
		if (matched) names.push(matched[1]);
	}
	return names;
}
function renderSkillNames(names) {
	if (names.length === 0) return "";
	return `Skills (names only — call the \`skill\` tool with one exact name to load it):\n` + names.join(", ");
}
/**
* 🔴 2026-11-04（用户要求）：**技能目录只留名字**（默认）。
*
* 为什么能压：`/skill-name` 与 `skill(name)` 都不需要那条 200~300 字的描述 —— 名字足以让模型
* 「知道有这个技能」，正文由 `skill` 工具按需加载。原目录 45 条 ≈ 11k 字符，每轮跟着 head 走，
* 既费 token 也稀释格式指令（用户观察：模型更容易漂回 DSML）。只留名字 ≈ 800 字符。
*
* 三种取值（`DSH_WEB_LOGIN_STRIP_SKILLS`）：
*  - 不设 / `names`（默认）：目录压成一行名字；
*  - `off`：原样保留（老行为）；
*  - `all`：整块删掉（模型完全不知道有技能，只能靠用户敲斜杠命令）。
*/
function stripSkillsCatalog(text) {
	if (!text) return text;
	const mode = skillsMode();
	if (mode === "off") return text;
	const compact = (block) => mode === "all" ? "" : renderSkillNames(skillNamesIn(block));
	let out = text;
	out = out.replace(/<available_skills\b[^>]*>([\s\S]*?)<\/available_skills>/gi, (_all, body) => compact(body));
	out = out.replace(/<available_skills\s*\/>/gi, "");
	out = out.replace(/(^|\n)#{1,2}[ \t]*Skills[ \t]*\n([\s\S]*?)(?=\n#{1,2}[ \t]*[A-Z]|$)/gi, (_all, lead, body) => {
		const replacement = compact(body);
		return replacement ? `${lead}${replacement}` : lead;
	});
	out = out.replace(/\n{3,}/g, "\n\n");
	return out;
}
/**
* 切掉**没有标签名**的 DSML 残片（`</｜｜DSML｜｜`、`<｜DSML`）。
*
* 2026-11-04 用户截图：正文里冒出 `</｜｜DSML｜｜parameter></｜｜DSML｜｜` —— 后半截没有标签名，
* `cutDsmlMarkup` 的扫描器要求 `[A-Za-z_]+`，于是它整段留在正文里。
*/
function stripNamelessDsmlFragments(text) {
	if (!/DSML/i.test(text)) return text;
	const masked = maskCodeSpans(text);
	const re = new RegExp(`<\\s*\\/?\\s*(?:${DSML_PREFIX_ONLY})\\s*\\/?>?`, "gi");
	let out = "";
	let cursor = 0;
	let match;
	while ((match = re.exec(masked)) !== null) {
		if (/[a-zA-Z_]/.test(match[0])) continue;
		out += text.slice(cursor, match.index);
		cursor = re.lastIndex;
	}
	return cursor === 0 ? text : out + text.slice(cursor);
}
/**
* 剥掉**站点自己注入的标记块**（`<ds_safety>…</ds_safety>` 这类）。
*
* 2026-11-04 用户实测：网页端把安全分类塞进了正文 ——
*   `<ds_safety>…[判定]…[规则无</ds_safety>Safe`
* 这一轮既没有工具调用也没有正常回答（界面看着就"停下来了"）。判据放宽到 `ds_*` 家族：
* 这类标签是宿主内部产物，任何情况下都不该出现在回答里。
*/
function stripHostMarkers(text) {
	if (!text || !/ds_[a-z]/i.test(text)) return text;
	let out = text;
	out = out.replace(/<ds_[a-z0-9_]+\b[^>]*>[\s\S]*?<\/ds_[a-z0-9_]+>/gi, "");
	out = out.replace(/<ds_[a-z0-9_]+\b[^>]*>[\s\S]*$/i, "");
	out = out.replace(/<\/?ds_[a-z0-9_]+\b[^>]*>/gi, "");
	out = out.replace(/(^|\n)[ \t]*Safe[ \t]*(?=\n|$)/g, "$1");
	return out;
}
function stripResidualDsml(text) {
	if (!text) return text;
	let out = stripHostMarkers(text);
	if (/DSML/i.test(out)) {
		out = stripNamelessDsmlFragments(stripDegenerateMarkup(cutDsmlMarkup(out)));
		out = out.replace(/<\/?\s*[|｜][^<>\n]{0,24}DSML[^<>\n]{0,24}/gi, "");
	}
	return out;
}
/** DSML 标签名（带前缀才算标记；无前缀的 `<invoke>` 是正文里可以讨论的普通 XML）。 */
const DSML_TAG_NAMES = /* @__PURE__ */ new Set([
	...WRAPPER_NAMES.split("|"),
	"invoke",
	"parameter"
]);
/**
* 用**栈配对**切掉 DSML 标记：配对的整段删掉，没闭合的开标签从它切到结尾。
*
* 为什么不用正则一把梭：`DSML_PREFIX_ONLY` 自带 `|` 分支，插进任何模式都得包 `(?:…)`，
* 而"整对删除"还要求开口/闭合**同名配对**——用模板字符串拼三层嵌套正则时，错一处就是静默的
* 过度匹配（实测踩过：`</｜DSML｜tool_calls>` 被截成 `s>`）。这里改成显式扫描，行为可推演。
*/
/**
* 把**代码段**（``` 围栏与 `行内代码`）的内容替换成等长空格，返回掩码文本。
*
* 用途：正文里"解释 DSML 长什么样"时，标记会出现在行内代码或围栏里 —— 那不是残留协议，
* 切掉会把后面的解释一起吞了（实测：整条回答只剩前半句，还留下未闭合围栏）。
* 等长掩码让索引与原文对齐，扫描掩码、按索引切原文。
*/
function maskCodeSpans(text) {
	const chars = text.split("");
	let i = 0;
	while (i < text.length) {
		if (text[i] !== "`") {
			i += 1;
			continue;
		}
		let run = 0;
		while (text[i + run] === "`") run += 1;
		if (run >= 3) {
			const fence = "`".repeat(run);
			const close = text.indexOf(fence, i + run);
			const end = close === -1 ? text.length : close + run;
			for (let k = i; k < end; k += 1) chars[k] = " ";
			i = end;
			continue;
		}
		const closeInline = text.indexOf("`".repeat(run), i + run);
		const end = closeInline === -1 ? i + run : closeInline + run;
		for (let k = i; k < end; k += 1) chars[k] = " ";
		i = end;
	}
	return chars.join("");
}
function cutDsmlMarkup(text) {
	/**
	* ⓪ 结尾只剩**半截前缀**（`<｜DSML`、`<｜｜DSML｜`）—— 扫描器只认完整标签，这条单独处理。
	* 流式路径有 hold-back 兜着，但历史消息/硬切断的文本会原样留在这里。
	*/
	const half = new RegExp(`<\\s*(?:(?:[|｜]\\s*)+DSML[\\s|｜]*|dsml-?\\s*[a-z]*)$`, "i").exec(text);
	if (half) text = text.slice(0, half.index);
	const masked = maskCodeSpans(text);
	const tagRe = new RegExp(`<\\s*(\\/?)\\s*(?:${DSML_PREFIX_ONLY})([A-Za-z_]+)\\b[^>]*>`, "gi");
	const tags = [];
	let match;
	while ((match = tagRe.exec(masked)) !== null) {
		const name = match[2].toLowerCase();
		if (!DSML_TAG_NAMES.has(name)) continue;
		tags.push({
			close: match[1] === "/",
			name,
			start: match.index,
			end: tagRe.lastIndex
		});
	}
	if (tags.length === 0) return text;
	/**
	* 包裹名**等价**：模型常写成 `<prefix tool_calls>` 开、`</prefix calls>` 闭（退化形态）。
	* 严格按字符串配对会把它当成"未闭合" ⇒ 整段切到结尾，把后面的正文一起吃掉。
	*/
	const canonical = (name) => name === "calls" || name === "tool_call" || name === "tool_calls" || name === "function_calls" ? "calls" : name;
	const stack = [];
	const removals = [];
	let cutAt = -1;
	for (const tag of tags) {
		if (!tag.close) {
			stack.push(tag);
			continue;
		}
		let matchedOpen = false;
		for (let i = stack.length - 1; i >= 0; i -= 1) if (canonical(stack[i].name) === canonical(tag.name)) {
			removals.push([stack[i].start, tag.end]);
			stack.length = i;
			matchedOpen = true;
			break;
		}
		/**
		* 🔴 2026-11-04（用户截图）：模型在 `LIDOW:{…}` 之后又粘了三个**闭合标签**
		* （`</…parameter>` / `</…invoke>` / `</…calls>`），而块里根本没有对应的开标签。
		* 旧逻辑对"没配对上的闭标签"什么都不做 ⇒ 三行闭标签原样留在正文里。
		* 它们没有任何语义（协议里不存在孤立的闭标签），直接当残留删掉。
		*/
		if (!matchedOpen) removals.push([tag.start, tag.end]);
	}
	/**
	* 剩下的开标签分两类，处理方式**不同**：
	*  - **块级**（invoke / 包裹名）未闭合 ⇒ 从最早的切到结尾 —— 后面的内容本来都属于这个块；
	*  - **零散 parameter** 未闭合 ⇒ 只删这个标签本身。
	*    实测（2026-11-03）：`第一段话 <前缀parameter …>42 第二段话` 只会命中零散参数标签，
	*    一律"切到结尾"会把 `42 第二段话` 整段吃掉（模型正文里插一个参数标签就丢半条回答）。
	* ⚠️ 不能用 `Math.min(...stack.map(...))`：几万个开标签会抛 RangeError（整轮输出失败）。
	*/
	for (const tag of stack) {
		if (tag.name === "parameter") {
			removals.push([tag.start, tag.end]);
			continue;
		}
		if (cutAt === -1 || tag.start < cutAt) cutAt = tag.start;
	}
	const limit = cutAt === -1 ? text.length : cutAt;
	removals.sort((a, b) => a[0] - b[0]);
	let out = "";
	let cursor = 0;
	for (const [from, to] of removals) {
		if (to <= cursor) continue;
		const startAt = Math.max(from, cursor);
		if (startAt >= limit) break;
		out += text.slice(cursor, startAt);
		cursor = Math.min(to, limit);
	}
	out += text.slice(cursor, limit);
	return out;
}
/**
* 清理**退化形态**（没有完整结构、扫描器认不出的那些）：孤立的 `</calls>`、
* 被吃剩的 `voke>`、无前缀的 `<calls>` 独占一行等。逻辑与旧版一致，只是挪到最后一道。
*/
function stripDegenerateMarkup(text) {
	return text.replace(new RegExp(`<\\/?\\s*(?:${DSML_PREFIX_ONLY})?(?:${WRAPPER_NAMES})\\s*>|<\\/?\\s*${DSML_PREFIX_ONLY}invoke\\s*>`, "gi"), "").replace(new RegExp(`<\\/?\\s*(?:${DSML_PREFIX_ONLY})(?:${WRAPPER_NAMES}|invoke|parameter)\\s*>`, "gi"), "").replace(new RegExp(`(^|\\n)[ \\t]*<\\/?[ \\t]+(?:${WRAPPER_NAMES})[ \\t]*>[ \\t]*(?=\\n|$)`, "gi"), "$1").replace(/(^|\n)[ \t]*(?:in)?voke\s*>\s*(?=\n|$)/gi, "$1");
}
/**
* 调用围栏的语言名。只有它们包着的标记才是**真的调用**；
* 其它语言（`js` / `python` / `text`，以及裸 ```）里出现的协议标记一律当正文示例。
*/
const CALL_FENCE_LANGS = /* @__PURE__ */ new Set([CALL_FENCE_NAME, "lidow"]);
/** 「前文在举例」的语气词。只有命中它，带语言名的围栏才按"示例"处理（见 isNonCallFenceAt）。 */
const EXAMPLE_CUE_RE = /(例如|比如|示例|实例|举例|例子|形如|例[:：]|如下|举个例子|example|e\.g\.)/i;
/**
* 跨分块的 Markdown 围栏状态（2026-11-04）。
*
* ## 为什么必须自己有状态
*
* `ToolCallStreamFilter` 的捕获与围栏**原本完全无关**：模型在 ```js 代码块里写
* `LIDOW:{"name":"x",…}` 解释协议，也会被当成调用**真的执行**。
* 判据需要两件事：① 标记的**绝对偏移**；② 这个偏移落在哪个围栏里 —— 而围栏的开栏/闭栏
* 完全可能落在不同分块里，所以状态必须跨 `push()` 维护。
*
* ⚠️ 判据只看**行首围栏**（最多 3 个空格缩进），与 Markdown 的代码围栏一致；
* 正文里随口的 ``` 不构成围栏。
*/
var MarkdownFenceTracker = class {
	/** 已消费的绝对偏移（等于 `base + buf.length`）。 */
	base = 0;
	buf = "";
	open = null;
	spans = [];
	/** 最近吐出的正文（判断"这个围栏是不是在举例"用，只留尾巴）。 */
	recentText = "";
	feed(text) {
		if (!text) return;
		this.buf += text;
		for (;;) {
			const nl = this.buf.indexOf("\n");
			if (nl === -1) return;
			const line = this.buf.slice(0, nl);
			const start = this.base;
			this.consumeLine(line, start);
			this.buf = this.buf.slice(nl + 1);
			this.base = start + nl + 1;
		}
	}
	consumeLine(line, start) {
		if (!this.open) {
			const opened = /^[ \t]*`{3,}[ \t]*([^\s`]*)/.exec(line);
			if (opened) this.open = {
				start,
				lang: (opened[1] ?? "").toLowerCase()
			};
			return;
		}
		if (/^[ \t]*`{3,}[ \t]*$/.test(line)) {
			this.spans.push({
				start: this.open.start,
				end: start + line.length,
				lang: this.open.lang
			});
			this.open = null;
		}
	}
	/** 已经喂进来的总字符数（= 下一个字符的绝对偏移）。 */
	get offset() {
		return this.base + this.buf.length;
	}
	/** 这个绝对偏移是不是落在**非调用围栏**里（语言不是 dsh-tool/lidow）。 */
	isNonCallFenceAt(offset) {
		let lang;
		for (const span of this.spans) if (span.start < offset && offset < span.end) lang = span.lang;
		if (this.open && offset > this.open.start) lang = this.open.lang;
		if (lang === void 0) return false;
		/**
		* 🔴 **裸围栏（没写语言名）仍按调用围栏处理**。
		*
		* 围栏捕获本来就是"模型不听话、用围栏包调用"时的兜底路径；把裸围栏划成"示例"等于把这条兜底关掉
		* （真调用会被当正文显示、不执行 ⇒ 白跑一轮）。而"举例"几乎总会带语言名（```json / ```js），
		* 那一路才拦。取舍：宁可执行一次真调用，也不要让真调用静默失效。
		*/
		if (lang === "") return false;
		if (CALL_FENCE_LANGS.has(lang)) return false;
		/**
		* 🔴 还要看**前文是不是在举例**。
		*
		* 只看语言名会把 ` ```json ` 包起来的**真调用**当示例（模型非常爱用 ```json 包调用，
		* 这是既有兜底路径的主力形态）⇒ 调用静默不执行、白跑一轮。
		* 判据：只有前文出现「例如 / 示例 / 形如 / example」这类**举例语气**时才算示例。
		* 代价：模型"举例但没写举例语气"仍会执行一次 —— 与"真调用被吞掉"相比，这个代价更小。
		*/
		return EXAMPLE_CUE_RE.test(this.recentText);
	}
};
/**
* 流式工具调用过滤器。
* - 普通正文：立即透传（仅 hold back 末尾少量字符以观测跨包的调用标记）
* - 命中调用标记（JSON 或 XML 两套）：进入捕获态，收全后转成 tool-call 请求，标记本身不外泄
* - 解析失败：把捕获内容当普通正文吐出（降级但可见，绝不静默丢内容）
* - 调用后面的剩余文本继续按普通正文处理（含围栏收尾清理）
*/
var ToolCallStreamFilter = class {
	pending = "";
	capture = null;
	abandoned = null;
	/**
	* ⚠️ **只存不用**（故意的）：历史参数，保留签名以免调用点大改。
	*
	* 不拿它过滤解析出的调用 —— 模型调一个没声明过的工具时，把调用丢掉会让**整轮输出变空**
	* （客户端只看到"模型未返回正文或工具调用"），比让客户端报「未知工具」糟糕得多。
	* 真要收紧工具集，应该在执行器那一层报错，不是在这里静默丢弃。
	*/
	knownTools;
	/**
	* 本次流里**我们剥掉过一个调用围栏的开栏**（0.6.38）。
	*
	* ⇒ 之后出现的闭栏必定是同一个调用块的收尾，可以安全剥掉。
	* ⚠️ 有了这个标记才敢剥闭栏：否则"正文里正常的代码块"会被误伤
	* （`check-auto-continue` N03 / `check-tools-section` 各有用例守着）。
	*/
	sawCallFence = false;
	/** 本次流里命中过 `DO:` 主协议标记（0.6.39 的 `fenced` 统计口径要算上它）。 */
	sawDo = false;
	/**
	* 当前捕获是不是 `DO:` 触发的。
	*
	* 用途只有一个：`DO:` 那一行被摘走之后，**它后面的那个换行也要吃掉** ——
	* 否则正文里会留下一个空行（`"答案\n"` + 残行 `"\n"` ⇒ `"答案\n\n"`，实测）。
	* 围栏形态没有这个问题（闭栏自带边界），所以只在 do 路径上做。
	*/
	captureDo = false;
	/**
	* 本次捕获被摘掉的 **`LIDOW:` / `DO:` 前缀原文**（含缩进与冒号后的空白）。
	*
	* 用途只有一个：解析失败、判定「这不是调用」时把它**原样吐回正文**。
	* `DO` 是英文常用词（`DO: {"foo": 1}` 可能是解释），旧实现把前缀吃掉后只吐 JSON
	* ⇒ 正文里少一截；有了这份原文，非调用形态可以一字不差地还原。
	*/
	captureLabel = "";
	/** 跨分块的围栏状态：用来判断"这个标记是不是只是正文里的代码示例"。 */
	fences = new MarkdownFenceTracker();
	/**
	* 🔴 本次捕获的标记处在**非调用围栏**（语言不是 dsh-tool/lidow）里 ⇒ 不执行，
	* 整块原样当正文吐回（见 `MarkdownFenceTracker`）。
	*/
	captureNonCallFence = false;
	/**
	* `pending` 里被**就地剥掉**的字符数（`stripStrayToolMarkup` 会删掉残片）。
	*
	* 用途：`pending` 必须能还原成"原始流的连续后缀"，否则围栏判据的绝对偏移会漂移。
	* 不变量：`rawSuffixLength === pending.length + pendingDropped`。
	*/
	pendingDropped = 0;
	/** 本轮下发的工具 schema（工具名 → 声明过的参数名）；缺省 = 不知道，保持宽松。 */
	toolParams;
	constructor(knownTools, toolParams) {
		this.knownTools = knownTools;
		this.toolParams = toolParams;
	}
	push(text) {
		const out = {
			text: "",
			calls: []
		};
		if (text) {
			this.fences.feed(text);
			if (this.capture) this.capture.buffer += text;
			else this.pending += text;
		}
		this.drain(out);
		if (out.text) this.fences.recentText = (this.fences.recentText + out.text).slice(-256);
		return out;
	}
	flush() {
		const out = {
			text: "",
			calls: []
		};
		if (this.capture) {
			const captured = this.capture;
			if (this.captureNonCallFence) {
				out.text += this.captureLabel + captured.buffer;
				this.captureLabel = "";
				this.capture = null;
				this.captureNonCallFence = false;
			} else {
				const calls = captured.mode === "xml" ? parseXmlToolCalls(captured.buffer) : parseSalvagedToolCallJson(captured.buffer, this.toolParams);
				if (calls) {
					out.calls.push(...calls);
					if (captured.mode === "xml") out.text += stripStrayToolMarkup(xmlToolCallTail(captured.buffer));
				} else if (captured.mode === "xml" && !new RegExp(`${TAG_OPEN_PREFIX}invoke\\b`, "i").test(normalizeDsml(captured.buffer)))
 /**
				* 捕获里**没有 invoke**（只有 parameter / 包裹标签）⇒ 这不是调用块，而是正文里插了一个
				* 协议标签。此时不能走 `abandoned`（那条路只记录不吐字）⇒ 用户会**丢掉半条回答**。
				* 实测（2026-11-03）：`第一段话 <前缀parameter …>42 第二段话` 只吐出了前半句。
				*/
				out.text += stripResidualDsml(stripStrayToolMarkup(captured.buffer));
				else if (looksLikeToolCallBlock(captured.mode, captured.buffer)) this.abandoned ??= {
					raw: captured.buffer,
					mode: captured.mode,
					reason: classifyFailure(captured.mode, captured.buffer)
				};
				else out.text += this.captureLabel + stripStrayToolMarkup(captured.buffer);
				this.captureLabel = "";
				this.capture = null;
				this.captureNonCallFence = false;
			}
		}
		const tailText = stripStrayToolMarkup(this.pending);
		if (this.sawCallFence) {
			out.text += tailText.replace(CALL_FENCE_TAIL_RE, "");
			this.sawCallFence = false;
		} else out.text += tailText;
		this.pending = "";
		this.pendingDropped = 0;
		/**
		* 流结束：把可见正文里**残留的 DSML**（未闭合标签 / 半截前缀 / 完整对）一次性切掉。
		*
		* 为什么只在 flush：`push()` 是逐块调用的，"切到结尾"会把后面还没到的正常内容也砍掉。
		* ⚠️ `abandoned` 存在时**不切**：那条路的用意就是"解析失败也要让用户看见原始内容"，
		*    把协议标记一起吞掉等于把证据抹了。
		*/
		/**
		* ⚠️ 不要用 `abandoned` 门控：证据由 `out.rejected.raw` 承载，而 `out.text` 是**另一段**
		* 可见正文 —— 一旦整轮里出现过一次解析失败就永久关掉清理，会把后续 DSML 全放上屏。
		*/
		out.text = stripDoCalls(stripResidualDsml(out.text));
		if (this.abandoned) out.rejected = this.abandoned;
		return out;
	}
	/**
	* 捕获结束后的**残行**处理：围栏形态剥闭栏，`DO:` 形态吃掉紧随其后的一个换行。
	* 两种形态都会把 `captureDo` 复位（一次捕获只服务一个标记）。
	*/
	residual(rest) {
		const wasDo = this.captureDo;
		this.captureDo = false;
		return wasDo ? rest.replace(/^[ \t]*\r?\n/, "") : stripCallFence(rest);
	}
	/**
	* 捕获结束：把捕获块**后面**的剩余原文接回 pending。
	*
	* `residual` 可能剥掉闭栏/换行 ⇒ 记下"这批原文里被就地删掉多少字符"，
	* 围栏偏移才不至于漂移（见 `pendingDropped`）。
	*/
	resumeAfterCapture(rest) {
		const tail = this.residual(rest);
		this.pendingDropped = rest.length - tail.length;
		this.pending = tail + this.pending;
	}
	drain(out) {
		for (;;) {
			if (this.capture) {
				const captured = this.capture;
				if (captured.mode === "xml") {
					const end = findXmlToolCallEnd(captured.buffer);
					if (end === -1) {
						if (captured.buffer.length > MAX_CAPTURE_CHARS) {
							if (this.captureNonCallFence) out.text += captured.buffer;
							else if (looksLikeToolCallBlock("xml", captured.buffer)) this.abandoned ??= {
								raw: captured.buffer,
								mode: "xml",
								reason: "oversize"
							};
							else out.text += stripStrayToolMarkup(captured.buffer);
							this.capture = null;
							this.captureNonCallFence = false;
							continue;
						}
						return;
					}
					const block = captured.buffer.slice(0, end);
					if (this.captureNonCallFence) {
						out.text += block;
						this.captureLabel = "";
						this.capture = null;
						this.captureNonCallFence = false;
						this.resumeAfterCapture(captured.buffer.slice(end));
						continue;
					}
					const calls = parseXmlToolCalls(block);
					if (calls) {
						out.calls.push(...calls);
						if (this.sawCallFence || this.sawDo) out.fenced = true;
					} else if (looksLikeToolCallBlock("xml", block)) this.abandoned ??= {
						raw: block,
						mode: "xml",
						reason: "unparsable"
					};
					else out.text += stripStrayToolMarkup(block);
					this.captureLabel = "";
					this.capture = null;
					this.resumeAfterCapture(captured.buffer.slice(end));
					continue;
				}
				const balanced = extractBalancedJson(captured.buffer);
				if (!balanced) {
					if (captured.buffer.length > MAX_CAPTURE_CHARS) {
						if (this.captureNonCallFence) out.text += this.captureLabel + captured.buffer;
						else this.abandoned ??= {
							raw: captured.buffer,
							mode: "json",
							reason: "oversize"
						};
						this.captureLabel = "";
						this.capture = null;
						this.captureNonCallFence = false;
						continue;
					}
					return;
				}
				if (this.captureNonCallFence) {
					out.text += this.captureLabel + balanced.json;
					this.captureLabel = "";
					this.capture = null;
					this.captureNonCallFence = false;
					this.resumeAfterCapture(captured.buffer.slice(balanced.end));
					continue;
				}
				const calls = parseToolCallJson(balanced.json, this.toolParams);
				if (calls) {
					out.calls.push(...calls);
					if (this.sawCallFence || this.sawDo) out.fenced = true;
					this.captureLabel = "";
					this.capture = null;
					this.captureNonCallFence = false;
					this.resumeAfterCapture(captured.buffer.slice(balanced.end));
					continue;
				}
				const head = captured.buffer.slice(0, balanced.end);
				if (looksLikeToolCallBlock("json", head)) this.abandoned ??= {
					raw: head,
					mode: "json",
					reason: "unparsable"
				};
				else out.text += this.captureLabel + head;
				this.captureLabel = "";
				this.capture = null;
				this.captureNonCallFence = false;
				this.resumeAfterCapture(captured.buffer.slice(balanced.end));
				continue;
			}
			const doMarker = DO_MARKER_RE.exec(this.pending);
			const jsonMarker = MARKER_RE.exec(this.pending);
			const bareMarker = BARE_CALL_RE.exec(this.pending);
			const xmlMarker = XML_STARTER_RE.exec(this.pending);
			const doIndex = doMarker?.index ?? -1;
			const jsonIndex = jsonMarker?.index ?? -1;
			const bareIndex = bareMarker?.index ?? -1;
			const xmlIndex = xmlMarker?.index ?? -1;
			const index = [
				doIndex,
				jsonIndex,
				bareIndex,
				xmlIndex
			].filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? -1;
			const useBare = index >= 0 && index === bareIndex;
			const useDo = index >= 0 && index === doIndex;
			const useXml = !useDo && index >= 0 && index === xmlIndex;
			this.fences.offset - (this.pending.length + this.pendingDropped);
			/**
			* ⚠️ **2026-11-04 起恒为 false**：这一版试过"带语言名的围栏 + 前文举例语气 ⇒ 不执行"，
			* 但它与**既有兜底路径**直接冲突 —— 模型非常爱用 ```json 包**真调用**，任何"看起来像举例"的
			* 判据都会把真调用吞掉（静默不执行、白跑一轮）；收紧到只拦明确举例又拦不住。
			* 取舍：**宁可执行一次举例，也不要让真调用静默失效**。
			* 追踪器（`MarkdownFenceTracker`）与下面所有 `captureNonCallFence` 分支都留着，
			* 等有足够真机样本再定阈值；`tests/check-call-prefix.mjs` 有一条用例把这个现状钉住。
			*/
			const inNonCallFence = (_at) => false;
			if (useBare) {
				/**
				* 预填 `DO:` 之后的续写形态：`{` 前只有换行+缩进，直接当调用捕获。
				* 走的是同一条 JSON 解析路径；`captureDo = true` 让它后面的那个换行也被吃掉
				* （与 `DO:` 分支同口径，否则正文里留空行）。
				*/
				const keepNewline = bareMarker && bareMarker[1] ? bareMarker[1].length : 0;
				out.text += this.pending.slice(0, index + keepNewline);
				this.sawDo = true;
				this.captureDo = true;
				this.captureLabel = "";
				this.captureNonCallFence = inNonCallFence(index + keepNewline);
				this.capture = {
					mode: "json",
					buffer: this.pending.slice(index + keepNewline)
				};
				this.pending = "";
				this.pendingDropped = 0;
				continue;
			}
			if (useDo) {
				/**
				* `DO:{…}`：把 `DO:` 前缀连同行首缩进一起**从正文里摘掉**，buffer 从 `{` 开始
				* ⇒ 后面走的还是同一条 JSON 配平 + 解析路径（不用第二套解析器）。
				* 行首那个换行保留（它是正常正文的一部分）。
				*/
				const keepNewline = doMarker && doMarker[1] ? doMarker[1].length : 0;
				const matchLen = doMarker ? doMarker[0].length : 0;
				out.text += this.pending.slice(0, index + keepNewline);
				this.sawDo = true;
				this.captureDo = true;
				this.captureLabel = this.pending.slice(index + keepNewline, index + matchLen);
				this.captureNonCallFence = inNonCallFence(index + keepNewline);
				this.capture = {
					mode: "json",
					buffer: this.pending.slice(index + matchLen)
				};
				this.pending = "";
				this.pendingDropped = 0;
				continue;
			}
			if (index !== -1) {
				const rawHead = this.pending.slice(0, index);
				const head = stripCallFence(rawHead);
				if (head !== rawHead) this.sawCallFence = true;
				out.text += head;
				this.captureLabel = "";
				this.captureNonCallFence = inNonCallFence(index);
				this.capture = {
					mode: useXml ? "xml" : "json",
					buffer: this.pending.slice(index)
				};
				this.pending = "";
				this.pendingDropped = 0;
				continue;
			}
			const strippedPending = stripStrayToolMarkup(this.pending);
			this.pendingDropped += this.pending.length - strippedPending.length;
			this.pending = strippedPending;
			const ownFence = CALL_FENCE_OPEN_RE.exec(this.pending);
			if (ownFence) {
				this.sawCallFence = true;
				out.text += this.pending.slice(0, ownFence.index);
				this.pending = this.pending.slice(ownFence.index);
				return;
			}
			/**
			* 🔴 2026-11-04：`DO:` 前缀可能只到一半（`…\nD` / `…\nDO` / `…\nDO:`）——
			* 这时三路标记都没命中，而 pending 往往很短（≤ HOLD_BACK）⇒ 必须在**早退之前**扣住，
			* 否则半截前缀当正文吐出去，后面补成 `DO:{` 就晚了（DSML 半截前缀踩过同款）。
			* 只在**行首**判：正文里随口的 "D" 不受影响。
			*
			* 🔴 2026-11-04 第二次：主协议改成 `LIDOW:` 后这个正则忘了跟上 —— 只认 `D/DO/DO:`。
			* 于是「长正文 + 分块边界正好落在 `LIDOW`」时，半截前缀被当正文推出去，后面补上的
			* `:{"name":…}` 再也拼不回标记 ⇒ **整条调用上屏、且不执行**（实测已复现）。
			* 现在按 `LIDOW` 的每个前缀 + 大写变体都扣留（`/i` 与 `DO_MARKER_RE` 同口径）。
			*/
			const partialDo = /(?:^|\n)[ \t]*(?:L(?:I(?:D(?:O(?:W)?)?)?)?|D(?:O)?):?[ \t]*$/i.exec(this.pending);
			if (partialDo) {
				const holdFrom = partialDo.index + (partialDo[0].startsWith("\n") ? 1 : 0);
				out.text += this.pending.slice(0, holdFrom);
				this.pending = this.pending.slice(holdFrom);
				return;
			}
			if (this.pending.length <= HOLD_BACK_CHARS) return;
			const openObject = JSON_OBJECT_OPEN_RE.exec(this.pending);
			if (openObject && extractBalancedJson(this.pending.slice(openObject.index)) === null) {
				out.text += this.pending.slice(0, openObject.index);
				this.pending = this.pending.slice(openObject.index);
				return;
			}
			const hold = partialMarkerSuffixLength(this.pending);
			if (hold > 0) {
				out.text += this.pending.slice(0, this.pending.length - hold);
				this.pending = this.pending.slice(this.pending.length - hold);
				return;
			}
			if (this.sawCallFence) {
				const beforeTail = this.pending.replace(CALL_FENCE_TAIL_RE, "");
				if (!/```[ \t]*(?!dsh-tool\b)[a-zA-Z0-9_-]+[ \t]*\n/.test(beforeTail)) {
					out.text += this.pending.replace(CALL_FENCE_TAIL_RE, "");
					this.pending = "";
					this.pendingDropped = 0;
					this.sawCallFence = false;
					return;
				}
				this.sawCallFence = false;
			}
			out.text += this.pending;
			this.pending = "";
			this.pendingDropped = 0;
			return;
		}
	}
};
/**
* 思考通道净化器（0.6.28）。
*
* ## 为什么需要它
*
* 正文通道有四道网（工具调用捕获、`stripStrayToolMarkup`、伪系统标记、
* 免责声明、回声守卫），而思考通道此前是**原样直通**的 —— `adapter.ts` 里
* `if (event.kind === 'thinking') { … ; continue }` 一句 `continue` 跳过了全部过滤。
*
* 后果是双份的，而且第二份更严重：
*  1. 标记原样显示在**网页端的思考区**（用户 2026-10-02：「我从没见过 cuckoo 有 DSML」）；
*  2. 它进了 **DSH 的历史** ⇒ 下一轮被我们当增量**重发** ⇒ 网页端看到的就是正文里的垃圾，
*     并且这团垃圾会**一直留在转写里**，每轮重复（这才是真正让对话看起来不像人的地方）。
*
* ## 与 `ToolCallStreamFilter` 的关键差别
*
* 复用它的**捕获**逻辑（跨包、配平、宽容抢救都是久经考验的），但三处不同：
*  - **不提取调用**：`out.calls` 直接丢掉。思考里出现调用标记时模型还在推理、
*    并没有决定要调 —— 从思考里执行工具是语义错误。
*  - **不报拒绝**：不设 `rejected`。思考里有杂音是常态，报拒绝会触发整步重试，
*    把一次本来正常的续写打断（正文通道必须报，因为丢掉的是真调用）。
*  - **剥离后照常透出**：只把标记本身抹掉，思考的其余部分一个字都不许少。
*
* ## 已知取舍：模型**复盘自己写坏的调用**时，那段 JSON 会被一起吞掉
*
* 现场（2026-10-03 审查）：真机 reasoning 里有 10 处含 `tool_calls` 字面，形如
*     "The tool call got mangled again… Let me retry with a simpler structure:
*      {"tool_calls":[{"name":"read","arguments":{...}}]}"
* 那是模型在**纠错**，那段 JSON 会被这层吞掉 ⇒ 用户看不到它正在纠错。
*
* ⚠️ **试过修，三次都失败，主动放弃**（记录在此避免后人重走）：
*   ① 判"标记前面只有空白（独立成段）" ⇒ 前面说过一句话的**真调用**被判成复盘，
*      标记整块漏进正文 —— 那正是 0.6.28 建立这道网要防的，等于把它拆了；
*   ② 判"紧邻 8 个字符" ⇒ `slice(-8)` 把紧邻的 `\n\n` 截掉，逐字符分块又漏；
*   ③ 判"配平能否解析"（复盘片段带 `{...}` 占位 ⇒ 解析失败）⇒ 判据本身对，
*      但**流未收全时配平必然失败**，于是逐字符分块把真调用整块放行（更糟）。
*
* **决定不修的理由**：这段 JSON 出现在**思考区**不影响功能（思考区显示 JSON 不算乱码），
* 而上面三次尝试都在**真实调用路径**上引入了新风险 —— 净负收益。
* 真要修需要的是"等整段收全再判定"的机制（而非流内判据），那是另一件事，不在本次范围。
*/
var ReasoningSanitizer = class {
	filter = new ToolCallStreamFilter();
	didStrip = false;
	/** 喂一段思考增量，返回**可以上屏**的部分（可能为空串）。 */
	push(text) {
		const out = this.filter.push(text);
		if (out.calls.length > 0) this.didStrip = true;
		const body = stripStrayToolMarkup(out.text);
		if (body !== out.text) this.didStrip = true;
		return body;
	}
	/** 流结束：把扣住没吐的尾巴交出来。 */
	flush() {
		const out = this.filter.flush();
		if (out.calls.length > 0 || out.rejected) this.didStrip = true;
		const body = stripResidualDsml(stripStrayToolMarkup(out.text));
		if (body !== out.text) this.didStrip = true;
		return body;
	}
	/** 是否剥掉过东西（供日志与用例判定，不影响输出）。 */
	get stripped() {
		return this.didStrip;
	}
};
/**
* 剥离模型模仿的「系统标记」（`<ds_system>…</ds_system>` / `<system>…</system>`）。
*
* 实测（deepseek-web）：模型会在正文里吐出成串的伪系统标记，**模仿它见过的协议格式**。
* 这与「转写回声」是同一类问题，但形态是 XML 标签而不是 `[Tool Result]` 行，
* 所以单独一层处理。围栏代码块内不剥（正常回答可能讨论这些标记）。
*
* ## 标签清单（只列**有现场证据**的，不做通配）
*
* ⚠️ 刻意**不用** `<[a-z_]+>` 这种通配：用户的正常回答可能就是一段讨论这些标签的文档，
* 通配会把它们一起吃掉。每加一个名字都要有现场 + 穷搜证据。
*
* | 标签 | 现场 |
* | --- | --- |
* | `ds_system` | 2026-09-11：一条正文里 13 个 `<ds_system>Tool result for call_1a2b3c</ds_system>`，调用 ID 还是字母递增编造的（1a2b3c→4d5e6f→7a8b9c…） |
* | `system` | 同批现场 |
* | `ide_result_status` | 2026-09-12（会话 `15ac4c56`）：正文里冒出 `<ide_result_status>Tool ran without output or errors</ide_result_status>`。⚠️ 该串在**DSH 的 `app.asar`（0 处）、全部已装插件（0 处）、`~/.dsh` 全树（0 处）**里都搜不到，且会话日志里**只出现在模型的输出字段**（212 条 `tool/result`、用户消息、系统消息里一处都没有）→ 判定是**模型自己编的**，不是 DSH 提供的 |
*
* @returns 剥离后的文本；`stripped` = 是否剥掉了至少一个标记（用于日志/告警）。
*/
const IMITATED_MARKER_TAGS = [
	"ds_system",
	"system",
	"ide_result_status"
];
/**
* 需要「正文够长」才剥的**跨行**标记。
*
* `tool_result`（2026-09-13 现场，会话 `15ac4c56` 记录 `[1480]`）：模型把 SSH 插件一次
* 读取工具的结果**整段复述**进正文，形如
*   `<tool_result>Path: …` + 换行 + `<path>…</path>` + 换行 + `<type>file</type>` + 换行 + `<content>` …
* 它比 `ds_system` 那批更「可讨论」——用户正在开发**产出它的那个插件**，正常回答里
* 可能出现简短示例。所以要求正文 ≥ 120 字才剥：真实回声是整份文件（实测那处上千字），
* 随口举例不会有那么长。围栏代码块内同样不剥。
*/
const LONG_MARKER_TAGS = [{
	tag: "tool_result",
	minBody: 120
}];
const LONG_MARKER_ALT = LONG_MARKER_TAGS.map((entry) => entry.tag).join("|");
/** 跨行闭合形态（`[\s\S]` 而不是逐行匹配 —— 真实回声的正文是跨行的）。 */
const LONG_CLOSED_MARKER_RE = new RegExp(`<(${LONG_MARKER_ALT})\\b[^>]*>([\\s\\S]*?)<\\/\\1>`, "g");
/** 跨行未闭合形态（流被截断在标记中间）。 */
const LONG_OPEN_MARKER_RE = new RegExp(`<(${LONG_MARKER_ALT})\\b[^>]*>([\\s\\S]*)$`, "g");
function minBodyFor(tag) {
	return LONG_MARKER_TAGS.find((entry) => entry.tag === tag)?.minBody ?? 0;
}
/**
* 代码围栏区间（成对的 ``` 或 ~~~）。
* 跨行替换没法像逐行处理那样顺手跟踪 inFence，所以先算出区间再判断命中点是否落在里面。
*/
function fencedRanges(text) {
	const marks = [];
	const re = /^[ \t]*(?:```|~~~)/gm;
	let match;
	while ((match = re.exec(text)) !== null) marks.push(match.index);
	const ranges = [];
	for (let i = 0; i + 1 < marks.length; i += 2) ranges.push([marks[i], marks[i + 1]]);
	return ranges;
}
function insideFence(index, ranges) {
	return ranges.some(([from, to]) => index >= from && index < to);
}
/** 任一伪标记的开头是否出现（快速退出用，省掉对每段正文跑逐行循环）。 */
function hasImitatedMarker(text) {
	if (IMITATED_MARKER_TAGS.some((tag) => text.includes(`<${tag}`))) return true;
	return LONG_MARKER_TAGS.some((entry) => text.includes(`<${entry.tag}`));
}
/**
* 闭合形态 `<tag …>…</tag>`：用**反向引用**要求首尾同名，
* 避免 `<a>…</b>` 这种错配被当成一对连内容一起吃掉。
*/
const CLOSED_MARKER_RE = new RegExp(`<(${IMITATED_MARKER_TAGS.join("|")})\\b[^>]*>[\\s\\S]*?</\\1>`, "g");
/** 未闭合形态：流在标记中间被截断 —— 半截标记同样是垃圾。 */
const OPEN_MARKER_RE = new RegExp(`<(${IMITATED_MARKER_TAGS.join("|")})\\b[^>]*>[\\s\\S]*$`, "g");
var SystemMarkerStreamFilter = class {
	pending = "";
	captured = "";
	tag = "";
	fence = "";
	fenceSize = 0;
	limit = 1048576;
	push(text) {
		this.pending += text;
		return this.drain(false);
	}
	flush() {
		return this.drain(true);
	}
	drain(final) {
		let out = "", stripped = false;
		const names = [...IMITATED_MARKER_TAGS, ...LONG_MARKER_TAGS.map((x) => x.tag)];
		const opener = new RegExp("<(" + names.join("|") + ")\\b[^>]*>");
		while (this.pending.length) {
			const nl = this.pending.indexOf("\n");
			if (nl < 0 && !final) {
				if (this.fence === "" && !this.tag && !this.pending.includes("<") && !/^[ \t]{0,3}[`~]/.test(this.pending)) {
					out += this.pending;
					this.pending = "";
				}
				break;
			}
			let line = nl < 0 ? this.pending : this.pending.slice(0, nl + 1);
			this.pending = nl < 0 ? "" : this.pending.slice(nl + 1);
			if (!this.tag) {
				const mark = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
				if (this.fence) {
					out += line;
					if (mark && mark[1][0] === this.fence && mark[1].length >= this.fenceSize && !line.slice(mark[0].length).trim()) this.fence = "";
					continue;
				}
				if (mark) {
					this.fence = mark[1][0];
					this.fenceSize = mark[1].length;
					out += line;
					continue;
				}
			}
			while (line) {
				if (!this.tag) {
					const match = opener.exec(line);
					if (!match) {
						out += line;
						break;
					}
					out += line.slice(0, match.index);
					this.tag = match[1];
					this.captured = match[0];
					line = line.slice(match.index + match[0].length);
				}
				const close = "</" + this.tag + ">";
				const at = line.indexOf(close);
				if (at < 0) {
					this.captured += line;
					line = "";
					break;
				}
				this.captured += line.slice(0, at + close.length);
				line = line.slice(at + close.length);
				const openEnd = this.captured.indexOf(">") + 1;
				const bodySize = this.captured.length - openEnd - close.length;
				const long = LONG_MARKER_TAGS.find((x) => x.tag === this.tag);
				if (!long || bodySize >= long.minBody) stripped = true;
				else out += this.captured;
				this.captured = "";
				this.tag = "";
			}
		}
		if (this.pending.length + this.captured.length > this.limit) throw new Error("系统标记缓冲超过 1 MiB，拒绝静默截断正文");
		if (final && this.tag) {
			const long = LONG_MARKER_TAGS.find((x) => x.tag === this.tag);
			const bodySize = this.captured.length - this.captured.indexOf(">") - 1;
			if (!long || bodySize >= long.minBody) stripped = true;
			else out += this.captured;
			this.captured = "";
			this.tag = "";
		}
		return {
			text: out,
			stripped
		};
	}
};
function stripSystemMarkers(text) {
	if (!hasImitatedMarker(text)) return {
		text,
		stripped: false
	};
	const ranges = fencedRanges(text);
	let strippedLong = false;
	text = text.replace(LONG_CLOSED_MARKER_RE, (match, tag, body, offset) => {
		if (String(body).length < minBodyFor(String(tag))) return match;
		if (insideFence(offset, ranges)) return match;
		strippedLong = true;
		return "";
	}).replace(LONG_OPEN_MARKER_RE, (match, tag, body, offset) => {
		if (String(body).length < minBodyFor(String(tag))) return match;
		if (insideFence(offset, ranges)) return match;
		strippedLong = true;
		return "";
	});
	let out = "";
	let inFence = false;
	let stripped = strippedLong;
	let i = 0;
	while (i < text.length) {
		const lineEnd = text.indexOf("\n", i);
		const line = lineEnd === -1 ? text.slice(i) : text.slice(i, lineEnd + 1);
		const trimmed = line.trim();
		if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) inFence = !inFence;
		if (!inFence) out += line.replace(CLOSED_MARKER_RE, () => {
			stripped = true;
			return "";
		}).replace(OPEN_MARKER_RE, () => {
			stripped = true;
			return "";
		});
		else out += line;
		i = lineEnd === -1 ? text.length : lineEnd + 1;
	}
	return {
		text: out,
		stripped
	};
}
/**
* DeepSeek 网页端在**每一轮回复末尾**自动追加的免责声明（不是模型回答的一部分）。
*
* 实测（2026-09-11，27 个 DSH 会话里命中 43 处，形态唯一）：
*   `本回答由 AI 生成，内容仅供参考，请仔细甄别`
* 它会以 SSE 增量形式到达，甚至被拆成「 AI」「 生成」「，」「内容」这样的小包。
*
* 为什么必须剥掉：
*   - 它卡在两条回答中间（自动续写的缝就在它后面），用户会以为「模型怎么突然插了这句话」；
*   - 结尾是「甄别」这种汉字 → `looksMidSentence` 恒为真 → **每一轮都被误判成「句中被截」**，
*     于是无限触发自动续写（续写轮又追加一遍声明，再被判成截断……）。
*/
const WEB_DISCLAIMER = "本回答由 AI 生成，内容仅供参考，请仔细甄别";
/**
* 一次性剥离网页端免责声明（非流式）。
*
* 轮末残余必须用它再过一遍：`BoilerplateFilter` 的流式扣留只管它**收到**的文本，
* 而过滤器扣住的最后 ≤24 个字符还没经过它 —— 声明恰好 23 字，实测就整段从尾巴漏出去
* （会话 `6c0dbc47` 里它是一个只有单个 delta 的独立 text 块，跟在工具调用后面）。
*/
function stripWebDisclaimer(text) {
	if (!text.includes(WEB_DISCLAIMER)) return {
		text,
		stripped: false
	};
	return {
		text: text.split(WEB_DISCLAIMER).join(""),
		stripped: true
	};
}
/**
* 轮末收尾：把三层缓冲扣住的残余按**真实顺序**吐净，并补跑只作用于上屏前的两道清理。
*
* ⚠️ 为什么不能只把三层 flush 结果拼起来：
*   - 吐净顺序必须是流水线**反序**（越深的层扣住的文本越早）—— 否则最后几段文字前后颠倒；
*   - 浅层（过滤器）扣住的字符**从没经过**「剥声明」这一层，而声明就爱待在最后几个字符里；
*   - 同理，伪系统标记也可能整段藏在尾巴里。
* 轮末没有后续输入了，所以这里可以直接做一次性替换，不需要流式扣留。
*
* `cleanMarkers`（2026-09-13，审计 N03）：是否在**这里**用无状态的 `stripSystemMarkers`
* 补剥伪系统标记。streamImpl 现在传 `false` —— 因为它已经用有状态的
* `SystemMarkerStreamFilter` 处理残余了，两遍都跑只会重复劳动；
* 默认 `true` 保留原语义，供单测与其它调用方使用。
*/
function drainTextPipeline(filter, boilerplate, guard, cleanMarkers = true) {
	const tailGuarded = guard.flush();
	const tailBoiled = boilerplate.flush();
	const tail = filter.flush();
	const dedisclaimered = stripWebDisclaimer(tailGuarded.text + tailBoiled.text + tail.text);
	return {
		text: (cleanMarkers ? stripSystemMarkers(dedisclaimered.text) : {
			text: dedisclaimered.text,
			stripped: false
		}).text,
		echoed: tailGuarded.echoed,
		disclaimers: boilerplate.count + (dedisclaimered.stripped ? 1 : 0),
		calls: tail.calls,
		rejected: tail.rejected,
		fenced: tail.fenced
	};
}
/**
* 流式剥离网页端免责声明。
*
* 逐包调用：命中即整段丢弃。
*
* ⚠️ 扣留策略必须是「**恒定扣住最后 |声明|-1 个字符**」，不能只扣「声明的前缀」：
* 声明会被 SSE 切成任意小包（实测有「 AI」「 生成」「，」「内容」这种），
* 一旦切点落在声明中间，前半截已经不是「前缀」了 —— 只扣前缀就会把它放出去，
* 后半截到齐时再也拼不回来（2026-09-11 实测漏过一次）。
* 扣 22 个字符的代价是上屏延迟 22 字，肉眼不可见。
*/
var BoilerplateFilter = class {
	pending = "";
	hits = 0;
	stripped = false;
	holdChars = 22;
	push(text) {
		this.pending += text;
		let out = "";
		for (;;) {
			const at = this.pending.indexOf(WEB_DISCLAIMER);
			if (at !== -1) {
				out += this.pending.slice(0, at);
				this.pending = this.pending.slice(at + 23);
				this.hits += 1;
				this.stripped = true;
				continue;
			}
			const hold = Math.min(this.pending.length, this.holdChars);
			out += this.pending.slice(0, this.pending.length - hold);
			this.pending = this.pending.slice(this.pending.length - hold);
			return {
				text: out,
				stripped: this.stripped
			};
		}
	}
	flush() {
		const rest = this.pending;
		this.pending = "";
		return {
			text: rest,
			stripped: this.stripped
		};
	}
	/** 本次流剥掉了几处声明（用于留痕）。 */
	get count() {
		return this.hits;
	}
};
/**
* 转写格式标记 —— 也就是 `serializePrompt` 写进 prompt 的那套行首标记。
*
* 模型会**照着 prompt 里的转写格式模仿**，把工具结果 / 系统标记当回答吐出来。
* 这与「工具调用标记泄漏」是**两个独立的泄漏源**：`ToolCallStreamFilter` 只防后者。
*
* 实测（2026-09-10，deepseek-web / deepseek-reasoner）可见正文里出现：
*   `[Tool Result for call_xxx]` + 真实工具输出 + `[status: running]`
* 以及成串的 `User: …` / `Assistant: …` 转写行。
* 2026-09-11 补：还有一种更隐蔽的形态 —— 给回声行加 `Assistant: ` 前缀
* （`Assistant: [Tool Result for call_xxx]`），必须按「行内含转写标记」判，见 ECHO_INLINE_SIGNATURES。
*/
const ECHO_SIGNATURES = [
	/^\[\s*Tool Result\b/i,
	/^\[\s*status\s*:\s*[a-z_]+\s*\]$/i,
	/^\[\s*(?:System|Assistant)\s*\]$/i
];
/** 转写轮次行：单行可能只是正文，成串出现才是回声。 */
const ECHO_TURN_RE = /^(?:User|Assistant)\s*:/;
/**
* 转写特征出现在**行内任意位置**（不要求行首）。
*
* 实测（2026-09-11 17:07，install-plugin 工作区）：模型输出的回声长这样 ——
*   `Assistant: [Tool Result for call_7b1a7d39a2e54bc0b8f1]`
*   `direct ERR fetch failed`
* 它给回声加了 `Assistant: ` 前缀，于是行首不再匹配 ECHO_SIGNATURES，
* 被当成「正文里偶尔出现的 User: 字样」放行（还顺带把后面那行也带了出来）。
* 所以只要一行里**含有**这些标记，就当回声处理。
*/
/**
* 行内转写特征 —— **拆成强弱两档**，因为两者的可信度完全不同。
*
* 弱档：模型在**正常回答里引用一次**工具结果当证据是很常见的写法。
*   实测（2026-09-16 17:35，1ceshi 工作区会话 e17f4ccf）：它正是在正文里引 `[Tool Result …]`
*   来证明 `subagent_fork` 的继承范围与文档不符 —— 旧判据"行内命中即从该行起砍到结尾"把
*   整段回答（问题项 4、5 + 结论）一起吞了，用户只看到"话说到一半就停了"。
*   ⇒ 单独出现**不足以判定**是回声：只扣住，等后文再看（见 TranscriptEchoGuard.heldKind）。
*
* 强档：`truncated]` / `Assistant truncated` / `[N chars omitted]` 是 **prompt 自己的截断占位符**，
*   正常回答几乎不会引用它们 ⇒ 仍按回声立即处理
*   （实测 2026-09-11 17:2x：会话超长后模型原样复读这些占位符）。
*/
const ECHO_INLINE_WEAK_SIGNATURES = [
	/\[\s*Tool Result\b/i,
	/\[\s*status\s*:/i,
	/\[\s*(?:System|Assistant)\s*\]/i
];
const ECHO_INLINE_STRONG_SIGNATURES = [
	/\[\s*truncated\s*\]/i,
	/assistant\s+truncated/i,
	/\[\s*\d+\s*chars?\s+omitted\s*\]/i
];
[...ECHO_INLINE_WEAK_SIGNATURES, ...ECHO_INLINE_STRONG_SIGNATURES];
/**
* 行内弱特征行被扣住后，还要看到几行**普通内容**才敢判它是正文。
*
* 取 2：真回声紧跟着的还是转写内容（行首标记 / 轮次行 / 又一处引用），两行都干净就基本不是回放。
*/
const WEAK_HOLD_LINES = 2;
/** 扣住的行最多再缓冲几行就强制放行（防止"只有空行"时无限期扣住）。 */
const MAX_HELD_TAIL = 6;
/** 光秃秃的 `Assistant:` / `User:`（冒号后没有内容）—— 模型正在起一行假转写。 */
const ECHO_BARE_TURN_RE = /^(?:User|Assistant)\s*:\s*$/;
/** 回声标记的**半截前缀**（流在行中间被截断时出现）——同样是垃圾，不能上屏。 */
const ECHO_PREFIXES = [
	"[tool result",
	"[status:",
	"[system]",
	"[assistant]"
];
/** 该行是否是某个回声标记的开头片段。 */
function looksLikeEchoPrefix(line) {
	const t = line.trim().toLowerCase();
	return t.length > 0 && ECHO_PREFIXES.some((p) => p.startsWith(t));
}
/**
* 逐行守卫：命中回声特征后，**从该行起全部丢弃**。
*
* 为什么这样设计：
*  - 回声几乎总出现在末尾（模型在「续写转写」），前面才是真回答 → 截断比整段丢弃更保内容；
*  - 围栏代码块内不判定 —— 正常回答里也可能引用这些标记（比如讨论本插件时）；
*  - 逐行缓冲、保留末尾未完成的半行 → 流式下也不会先把垃圾推给用户再吞回去。
*/
var TranscriptEchoGuard = class {
	pending = "";
	inFence = false;
	/**
	* 已扣住、尚未判定的一行（等后文决定它是回声还是正文）。
	* 两种来源：转写轮次行（`User:` / `Assistant:` 后有内容）、行内弱特征行（正文里引用了一次 `[Tool Result …]`）。
	*/
	heldLine = null;
	heldKind = null;
	/** 弱特征行之后已看到的**非空白**普通行数（够 `WEAK_HOLD_LINES` 行仍无回声 → 判为正文、放行）。 */
	heldSeen = 0;
	/**
	* 扣住期间**后续行也要缓冲**，否则它们会抢在被扣的那行之前上屏（顺序错乱）。
	* 放行时按原顺序一次性吐出；判回声时整段丢弃。
	*/
	heldTail = [];
	fired = false;
	/**
	* @returns `text` = 可以安全上屏的部分；`echoed` = 本轮是否出现过回声（那部分已被丢弃）。
	*/
	push(text) {
		if (this.fired) return {
			text: "",
			echoed: true
		};
		this.pending += text;
		let out = "";
		for (;;) {
			const nl = this.pending.indexOf("\n");
			if (nl === -1) break;
			const line = this.pending.slice(0, nl + 1);
			this.pending = this.pending.slice(nl + 1);
			const verdict = this.classify(line);
			if (verdict === "echo") {
				this.fired = true;
				this.pending = "";
				this.heldLine = null;
				this.heldKind = null;
				this.heldTail = [];
				return {
					text: out,
					echoed: true
				};
			}
			if (verdict === "turn" || verdict === "weak") {
				if (this.heldLine !== null) {
					this.fired = true;
					this.pending = "";
					this.heldLine = null;
					this.heldKind = null;
					this.heldTail = [];
					return {
						text: out,
						echoed: true
					};
				}
				this.heldLine = line;
				this.heldKind = verdict;
				this.heldSeen = 0;
				continue;
			}
			if (this.heldLine !== null) {
				this.heldTail.push(line);
				const blank = line.trim() === "";
				if ((this.heldKind === "turn" ? !blank : !blank && ++this.heldSeen >= WEAK_HOLD_LINES) || this.heldTail.length >= MAX_HELD_TAIL) {
					out += this.heldLine;
					for (const held of this.heldTail) out += held;
					this.heldLine = null;
					this.heldKind = null;
					this.heldTail = [];
				}
				continue;
			}
			out += line;
		}
		return {
			text: out,
			echoed: false
		};
	}
	flush() {
		if (this.fired) return {
			text: "",
			echoed: true
		};
		let out = "";
		if (this.heldLine !== null) {
			out += this.heldLine;
			for (const held of this.heldTail) out += held;
			this.heldLine = null;
			this.heldKind = null;
			this.heldTail = [];
		}
		const rest = this.pending;
		this.pending = "";
		if (rest && (this.classify(rest) === "echo" || looksLikeEchoPrefix(rest))) {
			this.fired = true;
			return {
				text: out,
				echoed: true
			};
		}
		return {
			text: out + rest,
			echoed: false
		};
	}
	classify(line) {
		const t = line.trim();
		if (t.startsWith("```") || t.startsWith("~~~")) {
			this.inFence = !this.inFence;
			return "fence";
		}
		if (this.inFence) return "plain";
		for (const re of ECHO_SIGNATURES) if (re.test(t)) return "echo";
		if (/^\]?\s*truncated\s*\]?\s*$/i.test(t)) return "echo";
		for (const re of ECHO_INLINE_STRONG_SIGNATURES) if (re.test(t)) return "echo";
		if (ECHO_BARE_TURN_RE.test(t)) return "echo";
		if (ECHO_TURN_RE.test(t)) {
			for (const re of ECHO_INLINE_WEAK_SIGNATURES) if (re.test(t)) return "echo";
			return "turn";
		}
		for (const re of ECHO_INLINE_WEAK_SIGNATURES) if (re.test(t)) return "weak";
		return "plain";
	}
};
/**
* 自动续写的用户指令（流被截后，适配器自动发起新请求让模型接着写——
* 等价于用户手动说「继续」，但无需用户参与、且文本无缝拼接进同一条回答）。
*/
const CONTINUE_INSTRUCTION = "继续：请从你上一条回复的结尾处无缝接着往下写——不要重复任何已输出的内容，不要加「好的」「以下是」之类的开场白，不要重新组织语言；如果上一条回复停在句子中间，就从那个断点直接把句子写完并继续。";
/**
* 「把工具程序写成了正文」时的纠正指令（比自动续写更强的措辞 —— 续写是"接着写"，
* 这个是"你刚才那一轮等于什么都没做，请重新发一次"）。
*
* 为什么需要（2026-09-17 11:00 现场，见 protocol.ts 里 looksLikeUnexecutedToolProgram 的说明）：
* 染神 preset 注入了 PTC 说明（"所有动作必须通过 run_code 写 TypeScript 程序"），
* 模型于是把 run_code 的 code 直接贴进正文；这一轮零工具调用 ⇒ agent loop 判定回合结束
* ⇒ 界面上看起来"它停下来了"。加这一轮纠正后，模型有机会把同一段程序改发成工具调用。
*
* 措辞要点：① 点破"写出来 ≠ 执行了"；② 给出唯一被接受的形态；③ 明确对抗 PTC 措辞 ——
* 否则模型会继续把系统提示里那句"写出 TypeScript 程序"当成"写进正文"的许可。
*/
const TOOL_CALL_RETRY_INSTRUCTION = "你刚才把要执行的程序写进了正文文本。写在正文里的代码不会被执行 —— 这一轮因此没有发生任何工具调用。\n请把同一段程序作为工具调用重新发出：只输出一个 JSON 对象，前后不要有任何其它文字：\n{\"tool_calls\":[{\"name\":\"<工具名>\",\"arguments\":{...}}]}\n即使系统提示要求你写 TypeScript 程序来完成动作，那个程序也必须放进工具调用的 arguments 里，不能直接写在正文中 —— 只有作为工具调用发出，它才会真的被执行。";
//#endregion
//#region src/context-feed.ts
/**
* 上下文投喂方式 —— 每轮到底给网页端发什么。
*
* 两种模式（2026-09-14 加，用户可切换）：
*
*   full    每轮重发全量 prompt（默认）。
*           webapi 每次 completion 都发 `parent_message_id: null`，每条消息都是会话里的
*           根消息、没有父链 —— 服务端按消息树回溯上下文时回溯到空，**拿不到任何历史**。
*           所以历史必须由我们自己每轮重发。DSH 的适配器契约本来就是无状态的
*           （每轮把完整 messages 交给我们），这个模式最稳、行为和 0.1.61 及以前完全一致。
*
*   chained 链式投喂：只发**增量**，并把 `parent_message_id` 指向上一轮 assistant 的
*           message_id，让服务端自己按链维护上下文。
*           依据（读参考实现 + 抓真实帧，不是推理）：浏览器就是这么干的 ——
*           参考实现里的 `nextParentMessageId = history?.parentMessageId ?? finalAssistantMessageId`
*           `interceptor/request-augmentation.ts` 里 `isFirstMessage = parent_message_id === null`
*           ⇒ 只有会话第一条的 parent 是 null，之后每轮都把上一条消息 id 当 parent 发上去。
*           本轮 assistant 的 id 来自 SSE 首帧 `event: ready`
*           （`{"request_message_id":1,"response_message_id":2,...}`，实测样本见
*           `.workbuddy/tmp/shortq-r1-2026-09-14T04-17-41.sse`）。
*
* ⚠️ chained 的代价（必须知道，所以默认不开）：
*   模型能看到的工具协议、系统提示、历史，全都在**链首那条消息**里；一旦服务端侧
*   把早期上下文丢掉（长会话/超窗），模型就没有协议可依 —— 可能直接不按 JSON 发工具调用。
*   本模块的对策是"能省则省、一有不确定就退回全量"：见 decideFeed 的判据。
*
* 本文件是**纯逻辑 + 一点设置读写**，不依赖 webapi，方便直接测（tests/check-context-feed.mjs）。
*/
/** 默认每轮重发全量 —— 与 0.1.61 及以前的行为一致，不改动既有用户。 */
/**
* 默认投喂模式：**链式**（2026-11-03 改）。
*
* 为什么从 `full` 改过来：全量模式每轮都发 `parent_message_id: null` 的**根消息**；
* 一旦它落进一个**已经有内容**的网页端会话里，网页端会把它渲染成「同一条消息的多个版本」
* —— 界面上就是「修改 / 重新生成」+ `n / n` 翻页（用户实测截图：`4 / 7`）。
* 而且 DSH 每轮都会替换式改写运行时快照 ⇒ 链经常要重开 ⇒ 全量模式下几乎**每轮**都长这样。
* 链式模式只发增量 + 指向上一条 assistant，网页端看到的就是正常的一问一答。
*
* ⚠️ 全量仍然保留（面板可切）：它换来的是"服务端不留上下文"，代价就是上面那个分叉外观；
* 现在 `needsFreshSession` 会把"根消息落进复用会话"这条也拦下来，见那里的注释。
*/
const DEFAULT_CONTEXT_MODE = "chained";
function normalizeContextMode(value) {
	return value === "full" || value === "chained" ? value : void 0;
}
/** 设置页展示用（纯文本，别写 markdown 星号）。 */
const CONTEXT_MODE_HINT = "链式投喂：之后每轮只发新增内容，并把上一条回答挂到父消息上，让服务端自己维护上下文 —— 请求体小得多、也更像真人连续对话。代价是工具协议只存在于链首那条消息里，一旦服务端把早期上下文丢掉，模型可能不按约定格式发工具调用；本插件遇到任何不确定会自动退回全量重发。每轮全量：最稳，行为和以前完全一致（网页端会看到每条消息都带着完整提示词）。";
/**
* 这条条目是不是「续写/纠正轮」的指令。
*
* 续写轮（`adapter.ts` 在回答被截断或模型把工具程序写进正文时自动发起）是**故意**把
* 上一轮的半截回答当输入再发一遍的：`Assistant: 半截回答` + `User: <续写指令>` ——
* 模型据此从断点接着写。所以那种"回声"不能剔（剔了它就从零重写一遍）。
* 判据用的是**插件自己的常量**（单一来源在 `protocol.ts`），不猜文案。
*/
function isContinuationCue(entry) {
	const text = String(entry ?? "").trim();
	return text === `User: 继续：请从你上一条回复的结尾处无缝接着往下写——不要重复任何已输出的内容，不要加「好的」「以下是」之类的开场白，不要重新组织语言；如果上一条回复停在句子中间，就从那个断点直接把句子写完并继续。` || text === `User: 你刚才把要执行的程序写进了正文文本。写在正文里的代码不会被执行 —— 这一轮因此没有发生任何工具调用。
请把同一段程序作为工具调用重新发出：只输出一个 JSON 对象，前后不要有任何其它文字：
{"tool_calls":[{"name":"<工具名>","arguments":{...}}]}
即使系统提示要求你写 TypeScript 程序来完成动作，那个程序也必须放进工具调用的 arguments 里，不能直接写在正文中 —— 只有作为工具调用发出，它才会真的被执行。`;
}
/**
* 这条条目是不是「模型回声」。
*
* 主机的消息列表里既有用户消息也有**助手消息**（＝我们上一轮从服务端流下来的那段回复）；
* `serializePromptParts` 把它们统一转写成 `Assistant: …` / `User: …` 这样的条目。
* 增量投喂只需要发"服务端还没见过的"内容，而 `Assistant:` 那些条目服务端自己刚说过 ——
* 2026-10-01 用户截图反馈：「总是把模型上一句回答的结果，加到下一句当提示词，完全没必要」。
*/
function isAssistantTranscriptEntry(entry) {
	return typeof entry === "string" && /^\s*Assistant:/.test(entry);
}
/**
* 两个条目序列**从哪个下标开始不一样**（完全相同则返回较短的公共长度）。
*
* 用途：链没续上时（`not-appended`）算"服务端还没见过的部分"从哪里开始。
*/
function firstDifference(prev, next) {
	const shared = Math.min(prev.length, next.length);
	for (let i = 0; i < shared; i += 1) if (prev[i] !== next[i]) return i;
	return shared;
}
/**
* 这一轮要不要**换一个干净会话**。
*
* 🔴 2026-09-30 实测的坑（用户报"换个窗口聊天就把上下文清理一次"）：
* 重开链时发的是 `parent_message_id: null`（根消息）；如果那时用的还是**复用来的**会话，
* 就等于往一个**已经有内容**的网页端会话里又塞了一个根 —— 网页端把它渲染成同一条消息的
* 多个兄弟版本（带「修改 / 重新生成」入口和 `n / n` 翻页），而那条消息恰好是我们那份巨大的
* 提示词 ⇒ 界面上看起来就是"同一段提示词被改了好几遍、上下文被清了一次"。
* 触发重开链的原因很多（`FeedReason` 那几种：换窗口导致历史不是严格追加、head 变了、
* 会话轮换、同一步重试……），日常使用里**经常**走到。
*
* 判据：**要发根消息 + 当前会话是复用来的 ⇒ 换新会话**。重开链的语义本来就是"从干净上下文
* 重新开始"，那就该配一个干净会话（旧会话交回给它自己的清理）。
* 本来就是新会话（`reused === false`）时**不重复换**，否则每轮都白建一个。
*/
function needsFreshSession(feed, reused, mode, hasPromptParts = true, allowRestartSwap = currentFreshSessionOnRestart()) {
	/**
	* 🔴 2026-11-03 改：**全量模式也要拦** —— 但 2026-11-04 起它不需要走"换会话"这条路了。
	*
	* 旧方案是"根消息落进已有内容的会话 ⇒ 换一个新会话"。那会每轮多建一个会话
	* （`+2 请求/轮`），而请求密度本身就是风控敏感项。
	* 现在 `decideFeed` 在全量模式下会把 `parent_message_id` 指向上一条 assistant
	* （`FeedInput.lastAssistantId`）⇒ 只要会话非空，就**没有根消息**，这里自然不需要拦。
	* 真的没有上一条 assistant（空会话/首轮失败）时发根消息是正确的，也不该换会话。
	*
	* 所以下面这条只在**链式模式**下仍然有效：重开链发根消息时是否换新会话。
	*/
	if (mode !== "chained" && !(feed.parentMessageId === null && reused)) return false;
	if (!hasPromptParts) return false;
	if (!allowRestartSwap) return false;
	return feed.parentMessageId === null && reused;
}
/**
* ⚠️ 默认值只有**这一个来源**：初始值、`resetFreshSessionOnRestart()` 都读它。
*
* 为什么强调（2026-10-01 自己踩的）：第一版把 `reset…()` 里的 `false` 写成了**字面量**，
* 与声明处的默认值成了两个来源 —— 于是"把默认改成 true"这个变异**跑不出红**
* （用例先 reset 就把变异抹掉了），守卫形同虚设。同义多源必须收敛成一处。
*/
let freshSessionOnRestart = false;
/** 取当前设置（即时生效，无需重启）。 */
function currentFreshSessionOnRestart() {
	return freshSessionOnRestart;
}
/** 设置（设置页保存时立刻生效，无需重启）。 */
function applyFreshSessionOnRestart(value) {
	freshSessionOnRestart = value === true;
	return freshSessionOnRestart;
}
/**
* 会话复用上限：链式模式下**不按轮数轮换**。
*
* 🔴 2026-09-30 用户报"链式还没结束就已经清理了，当然网页版上面不会有上下文"：
* 全量模式下按 `sessionReuseTurns`（默认 20）轮换是对的 —— 每轮都是根消息，会话只是"壳"，
* 换一个不丢任何东西。但**链式模式下会话就是链的载体**：轮换 = 定期把上下文清掉，
* 模型那边真的会断。所以链式模式下上限取 ∞，要清只有两条明路：
* 面板的「立即清理」，或者链断了（换窗口/head 变了/失败退役）时自动换新。
*
* ⚠️ `maxTurns <= 0` 是用户**显式**关掉复用（每次新会话）⇒ 不改写他，链式下自然也用不上。
*/
function effectiveReuseLimit(maxTurns, mode) {
	if (!(maxTurns > 0)) return maxTurns;
	return mode === "chained" ? Number.POSITIVE_INFINITY : maxTurns;
}
/**
* 本轮能不能接着链往下发（替代旧的"严格前缀"判据，2026-10-01）。
*
* ## 旧判据为什么会毁掉整个链式投喂
*
* 旧实现要求**严格前缀**：`prev[i] === next[i]` 对全部 i 成立。只要有**一条**被改写，
* 整条链就作废 ⇒ `parent=null` ⇒ 网页端出现同层根消息（「修改 / 重新生成」+ `n / n`），
* 或者（0.6.10~0.6.21）直接换一个新会话。
*
* 而实测 DSH **每一轮**都会重写它自己注入的那条运行时快照，原话就在会话日志里：
*   `Current runtime context. This snapshot supersedes earlier runtime-context snapshots.`
* —— 它是**替换式**的（位置不变、内容每轮变），所以"严格前缀"在 DSH 下几乎每轮都失败。
*
* ## 新判据（够严，但不至于被一条注入打穿）
*
* 1. **必须真的变长** —— 长度没增长时说不清是"重发"还是"历史被截断/压缩"，保守退回；
* 2. **链尾仍在原位**（`next[prev.length-1] === prev[prev.length-1]`）——
*    这条同时挡住了两种真正危险的情况：整体重写、以及在中途**插入/删除**条目
*    （那会让增量切错位置、漏掉内容）。
*
* 满足这两条时，中间的差异只可能是**原位替换**（就是那条运行时快照），
* 而增量按 `next.slice(prev.length)` 切出来的正好是**真正的新内容** —— 长度对齐，
* 被替换的那条不会挤进增量里。
*/
function canExtendChain(prev, next) {
	if (next.length <= prev.length) return false;
	return next[prev.length - 1] === prev[prev.length - 1];
}
/**
* 末尾**禁令提醒**（用户 2026-11-04 的提案，也是本轮的正解）。
*
* 用户的观察很准：prompt 最后一行永远是 `User: …` / `[Tool Result …]` ——**紧挨着**
* 模型要吐字的位置。格式要求原本只写在最前面的固定头里（几万字符之外），越到后面越容易失效
* （表现为退回网页端原生标记）。这条提醒就是"把禁令搬到它鼻子底下再说一遍"。
*
* 措辞原则（三条都踩过坑）：
*  - **短**：这是近因位，太长就稀释了；
*  - **不写标记字面量**：写样例等于教它怎么写（`check-bundle` 的
*    「host 提示词不再写出私有标记字面量」守着这条）；
*  - **先说要什么，再说不要什么**：模型对"该写什么"的遵守率高于"别写什么"。
*/
const PRIME_TEXTS = {
	reminder: "[Tool protocol] A tool call is exactly one line: LIDOW:{\"name\":\"…\",\"arguments\":{…}}. Do not emit DSML (the web model's delimiter-wrapped tag dialect), XML or HTML tags — they are not executed and render as garbage. No tool needed ⇒ do not write that line.",
	dsml: "<｜｜DSML｜｜calls>",
	off: ""
};
function currentProtocolPrime() {
	const raw = String(process.env.DSH_WEB_LOGIN_PROTOCOL_PRIME ?? "").trim().toLowerCase();
	if (raw === "off" || raw === "dsml") return raw;
	return "reminder";
}
/** 只给**真的要模型产出工具调用**的请求加预填（内部请求没有 entries）。 */
function applyPrime(decision, input) {
	if (input.prime !== true) return decision;
	const prime = PRIME_TEXTS[currentProtocolPrime()];
	if (!prime) return decision;
	if (!Array.isArray(input.entries) || input.entries.length === 0) return decision;
	const prompt = decision.prompt;
	if (!prompt) return decision;
	const tail = prompt.endsWith("\n") ? "" : "\n";
	return {
		...decision,
		prompt: `${prompt}${tail}${prime}`
	};
}
function decideFeed(input) {
	return applyPrime(decideFeedInner(input), input);
}
function decideFeedInner(input) {
	const full = input.full;
	if (input.mode !== "chained") return {
		prompt: full,
		parentMessageId: input.reused && typeof input.lastAssistantId === "number" ? input.lastAssistantId : null,
		next: void 0,
		reason: "mode-full"
	};
	const head = input.head;
	const entries = input.entries;
	if (typeof head !== "string" || !Array.isArray(entries)) return {
		prompt: full,
		parentMessageId: null,
		next: void 0,
		reason: "no-parts"
	};
	/** 没有可用的链（= 这个网页端会话的第一条消息）⇒ 只能发根消息，这是唯一合法的情况。 */
	const detach = (reason) => ({
		prompt: full,
		parentMessageId: null,
		next: {
			head,
			entries: entries.slice(),
			sessionId: input.sessionId,
			accountKey: input.accountKey
		},
		reason
	});
	/**
	* 「链还在，但这一轮不能只发增量」⇒ 重发全量，但仍**挂在链尾**。
	*
	* 🔴 这是 2026-10-01 用户明确要求的取舍：**宁可多发一次，也绝不发根消息**。
	* 旧实现这里一律 `parentMessageId: null` —— 网页端会把这条渲染成**同层的另一条消息**
	* （「修改 / 重新生成」+ `n / n` 翻页），用户看到的就是"聊着聊着分叉了"。
	* 挂在链尾的代价只是服务端上下文里多一段重复历史（多花一点 token），
	* 而分叉是**结构性**的坏：它会永久破坏"一个窗口一条对话线"这个形态。
	*
	* 🔴 2026-10-02 补：**头没变时不再重发固定头**。
	* 走到这里说明链还在（同一个网页端会话、同一个账号）⇒ 那条会话的**首条消息**里
	* 已经把固定头给过了，重发它是纯粹的重复。而它就是"重发一大段"里的**那一大段**
	* （system + 协议指令 + 工具目录，实测约 **6.35 万字符**）。
	* 用户在网页端看到的现象（同一段 Tool Calling Protocol 出现两次）就是它。
	* ⚠️ 只有 `head-changed` 必须重发头（新头没给过），所以那条路径**不**走这个优化。
	*/
	const replay = (reason, options = {}) => {
		return {
			prompt: replayPrompt(options),
			parentMessageId: chain.parentId,
			next: {
				head,
				entries: entries.slice(),
				sessionId: input.sessionId,
				accountKey: input.accountKey
			},
			reason
		};
	};
	/**
	* 重发时到底发哪一段。**按代价从小到大试，第一个可用的就用**，全都不行才退回整份。
	*
	* 🔴 2026-10-02 第二轮的现场（用户报"我只说了『哇哦帅气』，发出去的提示词怎么这么长"）：
	*    `not-appended` 走这条路时发的是**整份历史**，而历史里全是 `Assistant: …` 条目 ——
	*    也就是**模型自己刚说过的那段回答**。于是：① 5 个字的输入发出去 40193 字符；
	*    ② 网页端的用户气泡里赫然是"上一句回答 + 我的新消息"，看着就像"我把答案喂给它让它复述"。
	*    增量路径**早就有**"剔掉模型回声"这条规则（0.6.17 为同样的投诉加的），**这条路没走它** ——
	*    当时注释还写着"只在增量里剔"，理由站在"全量是从零重述"那边；但 replay 根本不是从零重述：
	*    链还在（同会话、同账号），该会话里什么都有。所以这里必须按**同一套网**来。
	*
	* 四档（每档都要求"非空且不超预算"）：
	*   ① 从**第一个分歧点**起的条目（剔回声）—— 最小，通常就是这一句新消息；
	*   ② 整份条目（剔回声）—— 分歧点算不出来时退一步，至少不再把模型的话喂回去；
	*   ③ `transcript`（0.6.32：省掉固定头）；
	*   ④ 整份 `full` —— 什么都算不出来时的兜底。
	* ⚠️ 头**变了**时只有 ④ 合法（新头从没发过）。
	*/
	const replayPrompt = ({ headUnchanged = false, from }) => {
		if (headUnchanged) {
			const budget = Number.isFinite(input.maxChars) ? input.maxChars : Number.POSITIVE_INFINITY;
			const usable = (text) => text.trim().length > 0 && text.length <= budget;
			if (from !== void 0 && from < entries.length) {
				const tail = entries.slice(from);
				const withoutEcho = tail.filter((line) => !isAssistantTranscriptEntry(line));
				const tailText = (withoutEcho.length > 0 ? withoutEcho : tail).join("\n\n");
				if (usable(tailText)) return tailText;
			}
			const noEcho = entries.filter((line) => !isAssistantTranscriptEntry(line)).join("\n\n");
			if (usable(noEcho)) return noEcho;
			if (typeof input.transcript === "string" && usable(input.transcript)) return input.transcript;
		}
		return full;
	};
	if (!input.reused) return detach("new-session");
	const chain = input.chain;
	if (!chain) return detach("no-chain");
	if (chain.sessionId !== input.sessionId) return detach("session-changed");
	if (chain.accountKey !== input.accountKey) return detach("account-changed");
	if (chain.head !== head) return replay("head-changed");
	if (!canExtendChain(chain.entries, entries)) return replay("not-appended", {
		headUnchanged: true,
		from: firstDifference(chain.entries, entries)
	});
	const appended = entries.slice(chain.entries.length);
	const meaningful = appended.some((line) => isContinuationCue(line)) ? appended : appended.filter((line) => !isAssistantTranscriptEntry(line));
	const echoDropped = meaningful.length > 0 ? appended.length - meaningful.length : 0;
	const delta = (meaningful.length > 0 ? meaningful : appended).join("\n\n");
	if (delta.trim().length === 0) return replay("empty-delta");
	const cap = input.maxChars;
	if (typeof cap === "number" && Number.isFinite(cap) && cap > 0 && delta.length > cap) return replay("delta-too-long");
	return {
		prompt: delta,
		parentMessageId: chain.parentId,
		next: {
			head,
			entries: entries.slice(),
			sessionId: input.sessionId,
			accountKey: input.accountKey
		},
		reason: "chained",
		...echoDropped > 0 ? { echoDropped } : {}
	};
}
let currentMode = DEFAULT_CONTEXT_MODE;
/** 取当前生效的模式（即时生效，无需重启）。 */
function currentContextMode() {
	return currentMode;
}
/** 设置当前模式（设置页保存时立刻生效，无需重启）。 */
function applyContextMode(mode) {
	currentMode = mode;
	return currentMode;
}
function contextModeSettingsPath() {
	return join(resolveDshHome(), "web-login", "context-feed.json");
}
function readContextModeSetting() {
	try {
		const file = contextModeSettingsPath();
		if (!existsSync(file)) return void 0;
		return normalizeContextMode(JSON.parse(readFileSync(file, "utf8"))?.contextMode);
	} catch {
		return;
	}
}
function writeContextModeSetting(mode) {
	const file = contextModeSettingsPath();
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, JSON.stringify({ contextMode: mode }, null, 2) + "\n", "utf8");
}
//#endregion
//#region src/browser-login.ts
/**
* 浏览器登录（CDP 版）—— 用**系统里真实的 Edge/Chrome** 当登录窗口。
*
* 为什么需要它（2026-09-11 DSH 更新后的架构变化）：
*   DSH 把插件宿主从 Electron **主进程**挪到了 **utility 进程**（实测 `process.type === 'utility'`）。
*   utility 进程里 `require('electron')` 拿不到 `BrowserWindow` / `session`（那是主进程专属 API），
*   于是原来「插件自己开一个 BrowserWindow 登录」的做法直接炸在 `session.fromPartition` 上。
*   而且新架构也没有给插件暴露任何「开窗口 / 开外部 URL」的通用服务
*   （`desktopRuntime` 只有 openTerminal / pickDirectory / openProfileCreateWindow 这类专用接口）。
*
* 做法：拉起一个**可见的真实浏览器**（独立 profile 目录 + 远程调试端口），用 CDP 读：
*   - `localStorage.userToken`（网页端的真实 token，AppKit 包装 `{"value":"…"}` → 解包）
*   - `Storage.getCookies`（cookie 串，免去 DPAPI 解密）
*   - `Network.*` 事件里的 `/api/*` 真实请求头（authorization / x-hif-* / x-client-*）
*   - `navigator.userAgent`（后续 API 请求要用同一个 UA）
* 优点：真实浏览器不会被网页端判「使用环境异常」；也不依赖任何 Electron API。
*
* 踩坑记录（都已在代码里规避）：
*   1) **必须用 `--remote-debugging-port=0`**：Windows 保留了大量端口区间
*      （实测 8792-9897、10001-10100… 全被排除），硬编码端口会 `bind()` 失败（WSAEACCES 10013），
*      Chromium 报 "Cannot start http server for devtools"。端口 0 由系统分配，然后把真实端口
*      写进 `<profile>/DevToolsActivePort`（第一行端口、第二行 ws 路径）。
*   2) 未登录时 `localStorage.userToken` 是 `{"value":null,"__version":"0"}` ——
*      解包必须把 null 当空值，不能把字符串 "null" 当 token。
*   3) 用**独立 profile**（`<DSH_HOME>/web-login/browser-profile`）：既避免和用户正在用的浏览器
*      抢单实例（同 user-data-dir 会转发给已有实例、调试端口根本不起来），也让登录态可复用。
*/
/** 找系统里可用的 Chromium 系浏览器（Edge 优先：Windows 必装）。 */
function findSystemBrowser$1() {
	const pf = process.env.ProgramFiles || "C:\\Program Files";
	const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
	const local = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
	const candidates = process.platform === "win32" ? [
		{
			name: "Microsoft Edge",
			path: join(pf86, "Microsoft", "Edge", "Application", "msedge.exe")
		},
		{
			name: "Microsoft Edge",
			path: join(pf, "Microsoft", "Edge", "Application", "msedge.exe")
		},
		{
			name: "Google Chrome",
			path: join(pf, "Google", "Chrome", "Application", "chrome.exe")
		},
		{
			name: "Google Chrome",
			path: join(pf86, "Google", "Chrome", "Application", "chrome.exe")
		},
		{
			name: "Google Chrome",
			path: join(local, "Google", "Chrome", "Application", "chrome.exe")
		}
	] : process.platform === "darwin" ? [{
		name: "Google Chrome",
		path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
	}, {
		name: "Microsoft Edge",
		path: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
	}] : [
		{
			name: "Google Chrome",
			path: "/usr/bin/google-chrome"
		},
		{
			name: "Chromium",
			path: "/usr/bin/chromium"
		},
		{
			name: "Chromium",
			path: "/usr/bin/chromium-browser"
		},
		{
			name: "Microsoft Edge",
			path: "/usr/bin/microsoft-edge"
		}
	];
	for (const candidate of candidates) try {
		if (existsSync(candidate.path)) return candidate;
	} catch {}
	return null;
}
/** 启动参数（纯函数，便于单测）：**必须**带 `--remote-debugging-port=0`。 */
function buildBrowserArgs(profileDir, url) {
	return [
		"--remote-debugging-port=0",
		"--remote-debugging-address=127.0.0.1",
		`--user-data-dir=${profileDir}`,
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-sync",
		"--no-service-autorun",
		"--disable-background-mode",
		url
	];
}
/**
* 只给 **headless 请求代理**追加的启动参数（0.7.3）。
*
* ## 为什么需要 `--no-sandbox`
*
* headless Chrome 在 Linux 上默认要 sandbox，而 Linux 上跑浏览器的人只有两种：
* root（容器 / CI runner）或没有 user namespace 权限的普通用户 —— **两种都起不来**。
* 症状伪装成「浏览器调试端口未就绪」（等满 25s 拿不到 `DevToolsActivePort`），
* 看起来像超时、实际是启动失败 ⇒ **别去调大那个超时**，那只会掩盖真问题。
*
* ## 为什么只给传输层
*
* sandbox 是浏览器里跑第三方网页代码时的进程隔离。**登录窗口会加载 DeepSeek 的真实页面、
* 用户还在里面手动输密码** —— 关掉它的 sandbox 才是真正扩大攻击面。
* 传输层只请求 `about:blank` + 发 HTTP、**不加载任何第三方页面**，
* 所以关掉它的 sandbox 换来的收益（Linux/CI 可用）大于代价。
*
* ⚠️ 若哪天登录窗口也要在 Linux 上跑，应在这里按 `headless` 判定，
* **而不是把 flag 挪进 `buildBrowserArgs`**（那会连带关掉登录窗口的）。
*/
function transportExtraArgs() {
	return ["--no-sandbox"];
}
/** 解析 `<profile>/DevToolsActivePort`：第一行是端口；容忍 CRLF 与附带内容。 */
function parseDevToolsActivePort(text) {
	const first = String(text ?? "").split(/\r?\n/)[0]?.trim();
	if (!first) return void 0;
	const port = Number(first);
	return Number.isInteger(port) && port > 0 && port < 65536 ? port : void 0;
}
/** 从 CDP 的 cookie 列表拼出请求用的 cookie 串（只取 deepseek 域）。纯函数。 */
function buildCookieHeader(cookies) {
	return (cookies ?? []).filter((cookie) => cookie && typeof cookie.name === "string" && String(cookie.domain ?? "").includes("deepseek")).map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
}
/**
* 浏览器**指纹头**的名字判据 —— 只有"浏览器行为的一部分、且可跨请求复用"的才收。
*
* 这个判据**只能有一处**：原先它在 `browser-login.ts`（CDP 路径）和 `login.ts`
* （旧的 webRequest 路径）各写了一遍，收的还只有 `x-*`。两份一旦漂移，
* "同一账号用不同路径登录、指纹就不一样"，而且不会有任何报错。
*/
const FINGERPRINT_HEADER_RE = /^(?:x-|sec-ch-ua|sec-fetch-)/;
const FINGERPRINT_HEADER_EXACT = /* @__PURE__ */ new Set([
	"priority",
	"accept",
	"accept-language"
]);
/**
* 逐请求**现算**的头 —— 收进快照就是 bug：下一轮用旧值会把当前登录态盖掉。
*
* ⚠️ `accept-encoding` 是**故意**收在外面的，理由不是"不该收"而是"收了会坏"：
* 它是浏览器的解压能力声明，服务端可能据此回 `zstd`，而 Node 侧的 `fetch`（undici）
* 不保证能解 —— 一旦解不开，SSE 会**静默变成乱码**（不是报错，是内容全错）。
* 宁可少一个头，也不要静默坏掉。将来若要收，必须先验证整条解压链。
*/
const PER_REQUEST_HEADERS = /* @__PURE__ */ new Set([
	"x-ds-pow-response",
	"x-hif-dliq",
	"x-hif-leim",
	"authorization",
	"cookie",
	"content-type",
	"content-length",
	"host",
	"connection",
	"transfer-encoding",
	"accept-encoding",
	"origin",
	"referer",
	"user-agent"
]);
/**
* 从浏览器请求头里挑出可复用的**指纹头**（纯函数，便于单测）。
*
* 为什么重要（2026-10-02 核对真实捕获）：
* 旧规则只留 `x-*`，于是浏览器**自动加**的那一批全被丢掉 ——
* `sec-ch-ua` / `sec-ch-ua-mobile` / `sec-ch-ua-platform`、`sec-fetch-dest/mode/site`、
* `priority`。这些是"是不是真浏览器"最表层、最容易被看到的一批信号，
* 而丢掉它们的代价是零成本就能避免的。
*
* ⚠️ 顺序必须保留：**头的顺序本身就是指纹**。`Object.entries` 按插入顺序遍历，
* 而调用方是按浏览器给的顺序建这个对象的 ⇒ 收出来的 `out` 就是浏览器的相对顺序。
*/
function pickExtraHeaders(headers) {
	const out = {};
	for (const [key, value] of Object.entries(headers ?? {})) {
		const lower = key.toLowerCase();
		if (PER_REQUEST_HEADERS.has(lower)) continue;
		if (!FINGERPRINT_HEADER_RE.test(lower) && !FINGERPRINT_HEADER_EXACT.has(lower)) continue;
		out[lower] = String(value);
	}
	return out;
}
/** 极简 CDP 客户端：只需 send + 事件监听。 */
var CdpClient = class {
	socket;
	nextId = 0;
	pending = /* @__PURE__ */ new Map();
	listeners = [];
	opened = false;
	url;
	constructor(url) {
		this.url = url;
	}
	/**
	* 建连（审计 F15）。
	*
	* 三处旧问题：① 只监听 open/error，**close 不结算** → 建连时对端关闭会一直等到超时；
	* ② 超时后 socket 仍可能在之后 open —— 成为一条**没人持有的孤立连接**；
	* ③ error/超时后没有主动释放 socket。现在统一走 `finish()`：只结算一次、清掉定时器与监听，
	* 失败时顺便 `this.close()` 把 socket 收掉。
	*/
	async connect(timeoutMs = 1e4) {
		const WebSocketCtor = globalThis.WebSocket;
		if (typeof WebSocketCtor !== "function") throw new Error("当前 Node 没有全局 WebSocket，无法使用 CDP");
		const socket = new WebSocketCtor(this.url);
		this.socket = socket;
		await new Promise((resolve, reject) => {
			let settled = false;
			const finish = (error) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				socket.removeEventListener("open", onOpen);
				socket.removeEventListener("error", onFail);
				socket.removeEventListener("close", onClosed);
				if (error) {
					this.close();
					reject(error);
				} else {
					this.opened = true;
					resolve();
				}
			};
			const onOpen = () => finish();
			const onFail = () => finish(/* @__PURE__ */ new Error("CDP 连接失败"));
			const onClosed = () => finish(/* @__PURE__ */ new Error("CDP 建连时连接被关闭"));
			const timer = setTimeout(() => finish(/* @__PURE__ */ new Error("CDP 连接超时")), timeoutMs);
			socket.addEventListener("open", onOpen);
			socket.addEventListener("error", onFail);
			socket.addEventListener("close", onClosed);
		});
		socket.addEventListener("close", () => this.close());
		socket.addEventListener("error", () => this.close());
		socket.addEventListener("message", (event) => {
			let message;
			try {
				message = JSON.parse(String(event.data));
			} catch {
				return;
			}
			if (typeof message.id === "number") {
				const item = this.pending.get(message.id);
				if (!item) return;
				this.pending.delete(message.id);
				clearTimeout(item.timer);
				if (message.error) item.reject(/* @__PURE__ */ new Error(`CDP 错误 ${message.error.code ?? ""}: ${message.error.message ?? ""}`));
				else item.resolve(message.result);
				return;
			}
			if (message.method) for (const listener of this.listeners) try {
				listener(message.method, message.params);
			} catch {}
		});
	}
	onEvent(listener) {
		this.listeners.push(listener);
	}
	send(method, params = {}, timeoutMs = 15e3) {
		if (!this.opened) return Promise.reject(/* @__PURE__ */ new Error("CDP 未连接"));
		const id = ++this.nextId;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(/* @__PURE__ */ new Error(`CDP ${method} 超时`));
			}, timeoutMs);
			this.pending.set(id, {
				resolve,
				reject,
				timer
			});
			try {
				this.socket.send(JSON.stringify({
					id,
					method,
					params
				}));
			} catch (error) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}
	close() {
		this.opened = false;
		for (const item of this.pending.values()) {
			clearTimeout(item.timer);
			item.reject(/* @__PURE__ */ new Error("CDP 已关闭"));
		}
		this.pending.clear();
		this.listeners = [];
		const socket = this.socket;
		this.socket = void 0;
		try {
			if (socket && socket.readyState < 2) socket.close();
		} catch {}
	}
};
const DEFAULT_TIMEOUT_MS = 3e5;
const DEFAULT_PROFILE_DIR = join(process.env.DSH_HOME || join(homedir(), ".dsh"), "web-login", "browser-profile");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/**
* 探一次 CDP 的 HTTP 端点。
*
* ⚠️ 每次请求都要有**自己的**超时（审计 F15）：旧写法只有外层循环的 deadline，
* 一次请求挂住就再也回不到循环条件上，"deadline"形同虚设。
*/
async function cdpJson(port, endpoint, signal) {
	const bounded = signal ? AbortSignal.any([signal, AbortSignal.timeout(2e3)]) : AbortSignal.timeout(2e3);
	const res = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
		signal: bounded,
		redirect: "error"
	});
	if (!res.ok) {
		await res.body?.cancel().catch(() => {});
		throw new Error("CDP HTTP 请求失败");
	}
	return await res.json();
}
/**
* 这个 target 是不是 chat.deepseek.com 的页面。
*
* 用 `origin` **严格相等**，不用 `includes`（审计 F15）：`includes('deepseek.com')` 会命中
* `chat.deepseek.com.evil.example` 这类域名，也会命中深链页/其它子域，可能选错 target。
*/
/** R7：本插件最近一次拉起的浏览器子进程（clearBrowserLoginProfile 清理失败时杀它重试）。 */
let lastSpawnedChild;
/**
* `openWebWindow` 拉起的网页版窗口（2026-11-04）。
*
* 为什么要单独记：那个窗口是 `detached: true` 的，不记引用就**没人能杀它**
* （退出/清 profile 时 `lastSpawnedChild` 可能指向别的进程）。
* 同时用它挡住重复点击：同一个 profile 再点一次不再 spawn 第二个标签页/实例，
* 直接回报"已打开"。
*/
let lastWebWindowChild;
/** 这个子进程还活着吗（`killed` 之后 exitCode 可能暂时仍是 null）。 */
function childAlive(child) {
	return !!child && child.exitCode === null && child.signalCode === null && child.killed !== true;
}
function isDeepSeekPage(target) {
	try {
		return target?.type === "page" && new URL(String(target.url)).origin === "https://chat.deepseek.com";
	} catch {
		return false;
	}
}
/** 等 CDP 的 HTTP 端点可用，返回调试端口。 */
async function waitForDebugPort(profileDir, child, timeoutMs, signal) {
	const portFile = join(profileDir, "DevToolsActivePort");
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (signal?.aborted) return void 0;
		if (child.exitCode !== null) return void 0;
		try {
			const port = parseDevToolsActivePort(readFileSync(portFile, "utf8"));
			if (port) try {
				await cdpJson(port, "/json/version", signal);
				return port;
			} catch {}
		} catch {}
		await sleep(300);
	}
}
/** 找到 chat.deepseek.com 的页面 target（等 SPA 起来）。 */
async function findPageTarget$1(port, timeoutMs, signal) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (signal?.aborted) return null;
		try {
			const targets = await cdpJson(port, "/json/list", signal);
			const page = Array.isArray(targets) ? targets.find((t) => isDeepSeekPage(t)) : void 0;
			if (page?.webSocketDebuggerUrl) return page;
		} catch {}
		await sleep(400);
	}
	return null;
}
/**
* 完整流程：拉起真实浏览器 → CDP 抓凭证。
* 成功时返回可直接落盘的 WebAuth；失败时给出分类原因。
*/
/**
* 页面里执行的自动登录脚本（0.6.14）。
*
* 它是**字符串**：要在页面上下文里跑，不能引用本文件的任何符号。
* 必须等数美 SDK 就绪再取 `deviceId`（拿不到就明说），拿到后直接 POST 登录接口。
* 成功后顺手把 token 按网页端的格式写回 `localStorage.userToken` ——
* 这样主流程原有的"轮询 localStorage → 抓 cookie/指纹头"那段**一行都不用改**。
*/
function buildAutoLoginExpression(email, password) {
	return `(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    let deviceId = null;
    try {
      if (window.SMSdk && window.SMSdk.ready) {
        deviceId = await Promise.race([
          new Promise((res) => window.SMSdk.ready(() => res(window.SMSdk.getDeviceId ? window.SMSdk.getDeviceId() : null))),
          wait(15000).then(() => null),
        ]);
      }
    } catch (e) { deviceId = null; }
    if (!deviceId) return { ok: false, stage: 'sdk', error: '数美设备指纹 SDK 没就绪，拿不到 device_id' };
    let resp, text;
    try {
      resp = await fetch('/api/v0/users/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: ${JSON.stringify(email)},
          mobile: '',
          password: ${JSON.stringify(password)},
          area_code: '',
          device_id: deviceId,
          os: 'web',
        }),
      });
      text = await resp.text();
    } catch (e) {
      return { ok: false, stage: 'request', error: '登录请求发不出去：' + String(e) };
    }
    let json = null;
    try { json = JSON.parse(text); } catch (e) {}
    const data = (json && json.data) || {};
    const user = (data.biz_data && data.biz_data.user) || null;
    if (!user || !user.token) {
      const code = data.biz_code;
      const msg = data.biz_msg || '';
      const why = code === 11 || msg === 'RISK_DEVICE_DETECTED' ? '被风控判定为可疑设备' : msg || '服务端没返回 token';
      return { ok: false, stage: 'login', bizCode: code, bizMsg: msg, error: '登录没成功：' + why };
    }
    try {
      localStorage.setItem('userToken', JSON.stringify({ value: user.token, __version: '0' }));
    } catch (e) {}
    return { ok: true, stage: 'ok', bizCode: data.biz_code, bizMsg: data.biz_msg || '' };
  })()`;
}
/**
* 自动登录一步（在页面里跑脚本，成功与否都返回结果，不抛）。
* 失败时**只记录原因**，调用方退回"等用户手动登录"。
*/
async function tryAutoLogin(cdp, credentials) {
	try {
		const value = await cdp.send("Runtime.evaluate", {
			expression: buildAutoLoginExpression(credentials.email, credentials.password),
			awaitPromise: true,
			returnByValue: true,
			userGesture: true
		});
		if (value?.exceptionDetails) return {
			ok: false,
			error: `页面里报错：${value.exceptionDetails.text ?? ""}`
		};
		const result = value?.result?.value;
		if (!result) return {
			ok: false,
			error: "页面没有返回结果"
		};
		return result.ok ? { ok: true } : {
			ok: false,
			error: result.error ?? "登录没成功"
		};
	} catch (error) {
		return {
			ok: false,
			error: `自动登录调用失败：${error?.message ?? error}`
		};
	}
}
async function browserLogin(options = {}) {
	const browser = findSystemBrowser$1();
	if (!browser) return {
		ok: false,
		reason: "no-browser",
		message: "没有找到 Edge/Chrome。请改用「用我的默认浏览器登录」+ 手动粘贴 Token。"
	};
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const profileDir = options.profileDir ?? DEFAULT_PROFILE_DIR;
	const pollIntervalMs = options.pollIntervalMs ?? 1200;
	const progress = options.onProgress ?? (() => {});
	try {
		mkdirSync(profileDir, { recursive: true });
	} catch {}
	progress(`正在启动 ${browser.name}（独立 profile，不会影响你日常浏览器的登录态）……`);
	let child;
	try {
		child = spawn(browser.path, buildBrowserArgs(profileDir, `${DS_BASE}/`), {
			stdio: "ignore",
			detached: false
		});
		lastSpawnedChild = child;
	} catch (error) {
		return {
			ok: false,
			reason: "spawn-failed",
			message: `启动 ${browser.name} 失败：${error?.message ?? error}`
		};
	}
	let spawnError;
	child.on("error", (error) => {
		spawnError = error;
		progress(`${browser.name} 启动失败（异步错误）：${error?.message ?? error}`);
	});
	await new Promise((resolve) => setTimeout(resolve, 300));
	if (spawnError) {
		try {
			child.kill();
		} catch {}
		return {
			ok: false,
			reason: "spawn-failed",
			message: `启动 ${browser.name} 失败：${spawnError.message}`
		};
	}
	const cleanupBrowser = () => {
		try {
			child.kill();
		} catch {}
	};
	const port = await waitForDebugPort(profileDir, child, 25e3, options.signal);
	if (!port) {
		cleanupBrowser();
		return {
			ok: false,
			reason: "no-debug-port",
			message: `${browser.name} 起来了但调试端口不可用（可能被安全软件拦截）。请改用「用我的默认浏览器登录」+ 手动粘贴 Token。`
		};
	}
	const page = await findPageTarget$1(port, 2e4, options.signal);
	if (!page) {
		cleanupBrowser();
		return {
			ok: false,
			reason: "no-page",
			message: `${browser.name} 里没找到 chat.deepseek.com 页面。`
		};
	}
	const cdp = new CdpClient(page.webSocketDebuggerUrl);
	try {
		await cdp.connect();
	} catch (error) {
		cleanupBrowser();
		return {
			ok: false,
			reason: "cdp-failed",
			message: `连接浏览器调试接口失败：${error?.message ?? error}`
		};
	}
	let extraHeaders = {};
	let apiUserAgent = "";
	cdp.onEvent((method, params) => {
		if (method !== "Network.requestWillBeSent" && method !== "Network.requestWillBeSentExtraInfo") return;
		const url = String(params?.request?.url ?? "");
		const headers = (method === "Network.requestWillBeSentExtraInfo" ? params?.headers : params?.request?.headers) ?? {};
		if (!url.includes("/api/")) return;
		const lower = {};
		for (const [key, value] of Object.entries(headers)) lower[key.toLowerCase()] = String(value);
		if (lower["user-agent"]) apiUserAgent = lower["user-agent"];
		if (Object.keys(extraHeaders).length === 0) extraHeaders = pickExtraHeaders(lower);
	});
	await cdp.send("Runtime.enable").catch(() => {});
	let autoLoginError;
	if (options.credentials) {
		progress("正在用已保存的邮箱密码自动登录…");
		const auto = await tryAutoLogin(cdp, options.credentials);
		if (auto.ok) progress("自动登录成功，正在读取 cookie 与指纹头……");
		else {
			autoLoginError = auto.error;
			progress(`自动登录没成功（${auto.error}），请在窗口里手动登录…`);
		}
	}
	await cdp.send("Network.enable").catch(() => {});
	progress("浏览器已打开：请在其中登录 DeepSeek（手机号/邮箱/扫码均可）。登录成功后会自动捕获，无需复制粘贴。");
	const deadline = Date.now() + timeoutMs;
	let lastNotice = 0;
	try {
		while (Date.now() < deadline) {
			if (options.signal?.aborted) {
				cdp.close();
				cleanupBrowser();
				return {
					ok: false,
					reason: "aborted",
					message: "已取消登录。"
				};
			}
			if (child.exitCode !== null || child.killed) {
				cleanupBrowser();
				return {
					ok: false,
					reason: "browser-closed",
					message: "浏览器已关闭，登录已取消。需要的话再点一次「浏览器窗口登录」即可。"
				};
			}
			let token = "";
			let pageUserAgent = "";
			try {
				const value = await cdp.send("Runtime.evaluate", {
					expression: "String(localStorage.getItem('userToken') || '')",
					returnByValue: true
				});
				token = unwrapStoredToken(String(value?.result?.value ?? ""));
				const ua = await cdp.send("Runtime.evaluate", {
					expression: "navigator.userAgent",
					returnByValue: true
				});
				pageUserAgent = String(ua?.result?.value ?? "");
			} catch {}
			if (token) {
				progress("已捕获 token，正在读取 cookie 与指纹头……");
				let cookie = "";
				let cookieMeta = [];
				try {
					const raw = (await cdp.send("Storage.getCookies", {}))?.cookies ?? [];
					cookie = buildCookieHeader(raw);
					cookieMeta = pickCookieMeta(raw, (domain) => String(domain ?? "").includes("deepseek"));
				} catch {}
				const auth = {
					token,
					cookie,
					hifDliq: String(extraHeaders["x-hif-dliq"] ?? ""),
					hifLeim: String(extraHeaders["x-hif-leim"] ?? ""),
					wasmUrl: "",
					userAgent: apiUserAgent || pageUserAgent,
					...Object.keys(extraHeaders).length > 0 ? { extraHeaders } : {},
					...cookieMeta.length > 0 ? { cookieMeta } : {},
					capturedAt: (/* @__PURE__ */ new Date()).toISOString(),
					unverified: true
				};
				cdp.close();
				cleanupBrowser();
				return {
					ok: true,
					auth,
					message: `已从 ${browser.name} 捕获登录态（token + ${cookie ? "cookie + " : ""}指纹头）`,
					...autoLoginError ? { autoLoginError } : {}
				};
			}
			if (Date.now() - lastNotice > 3e4) {
				lastNotice = Date.now();
				progress(`等待登录中……（还剩约 ${Math.ceil((deadline - Date.now()) / 6e4)} 分钟；已在浏览器里登录的话下一步就会自动读取）`);
			}
			await sleep(pollIntervalMs);
		}
		cdp.close();
		return {
			ok: false,
			reason: "timeout",
			browserLeftOpen: true,
			...autoLoginError ? { autoLoginError } : {},
			message: `等了 ${Math.round(timeoutMs / 6e4)} 分钟没读到登录态。浏览器窗口保留着，登录完成后可以再点一次「浏览器窗口登录」（profile 复用，不用重新登录）。`
		};
	} finally {
		cdp.close();
	}
}
async function openWebWindow(options = {}) {
	const browser = options.browser ?? findSystemBrowser$1();
	if (!browser) return {
		ok: false,
		error: "没找到系统浏览器（Edge/Chrome）"
	};
	/**
	* 🔴 重复点击不许再 spawn：同一 profile 再开一次会让网页端多出标签页/实例，
	* 而那个进程又不在 `lastSpawnedChild` 里 ⇒ 退出清理杀不掉。
	*/
	if (childAlive(lastWebWindowChild)) return {
		ok: true,
		browser: browser.path,
		alreadyOpen: true
	};
	const args = buildBrowserArgs(options.profileDir ?? DEFAULT_PROFILE_DIR, options.url ?? `https://chat.deepseek.com/`);
	let child;
	try {
		child = options.spawnBrowser?.(browser.path, args) ?? spawn(browser.path, args, {
			detached: true,
			stdio: "ignore"
		});
	} catch (error) {
		return {
			ok: false,
			error: String(error?.message ?? error)
		};
	}
	lastWebWindowChild = child;
	/**
	* ⚠️ spawn 的失败大多是**异步**到达的（ENOENT / EACCES / 被安全软件拦截）。
	* 不挂 'error' 监听时它不是被 catch 接住，而是变成**未捕获异常** —— 会把整个 DSH 宿主
	* 带崩，而这里的真实语义只是"网页版窗口没打开"（同 F14，见 browserLogin 里的同一处修法）。
	* 等一小会儿把异步错误收上来，再如实回报，别在没打开时也让用户看到"✅ 已打开"。
	*/
	let spawnError;
	child.on("error", (error) => {
		spawnError = error;
	});
	await new Promise((resolve) => setTimeout(resolve, 300));
	if (spawnError) {
		try {
			child.kill();
		} catch {}
		if (lastWebWindowChild === child) lastWebWindowChild = void 0;
		return {
			ok: false,
			error: `启动 ${browser.name} 失败：${spawnError.message}`
		};
	}
	child.unref();
	return {
		ok: true,
		browser: browser.path
	};
}
function clearBrowserLoginProfile(profileDir = DEFAULT_PROFILE_DIR) {
	/**
	* ⚠️ 网页版窗口（`openWebWindow` 拉起的那个）用的是**同一个** profile 目录：
	* 不先杀掉它，Windows 上 `rmSync` 必 EBUSY（连带登录态清不掉），其他平台上则会
	* "清完了但那个窗口还开着"。所以**无条件先杀**，再清目录。
	*/
	try {
		lastWebWindowChild?.kill();
	} catch {}
	lastWebWindowChild = void 0;
	try {
		rmSync(profileDir, {
			recursive: true,
			force: true
		});
		return true;
	} catch {
		try {
			lastSpawnedChild?.kill();
		} catch {}
		try {
			rmSync(profileDir, {
				recursive: true,
				force: true
			});
			return true;
		} catch {
			return false;
		}
	}
}
//#endregion
//#region src/page-session.ts
/** 大小写不敏感地取一个头（请求头的键大小写在真实链路里不保证）。 */
function headerValue(rawHeaders, name) {
	const wanted = name.toLowerCase();
	for (const [key, value] of Object.entries(rawHeaders)) if (key.toLowerCase() === wanted) return String(value ?? "");
	return "";
}
/**
* 按网页端自己的格式包装 token。
*
* 依据 `browser-login.ts` 写回页面时用的就是这一层包装（`{"value":…,"__version":"0"}`），
* 而 `login.ts` 读的时候也解这一层 —— 两边必须一致，否则页面读出来是空串。
*/
function wrapUserToken(token) {
	return JSON.stringify({
		value: token,
		__version: "0"
	});
}
/**
* 从一次真实请求的头里抽出可以写回页面的会话值。
*
* **纯函数** —— 用例直接断言产物，不去断源码位置。
* 没有任何可写的值 ⇒ 返回空数组（调用方据此跳过安装，不发多余的 CDP 调用）。
*/
function pageSessionFromHeaders(rawHeaders) {
	const writes = [];
	const authorization = headerValue(rawHeaders, "authorization");
	const bearer = /^Bearer\s+(.+)$/i.exec(authorization.trim());
	const token = bearer ? bearer[1].trim() : "";
	if (token) writes.push({
		key: "userToken",
		value: wrapUserToken(token)
	});
	const hifLeim = headerValue(rawHeaders, "x-hif-leim").trim();
	if (hifLeim) writes.push({
		key: "hif_leim_cached",
		value: JSON.stringify(hifLeim)
	});
	return writes;
}
/**
* 生成页面内执行的安装脚本（**纯函数产物**）。
*
* 三件事，缺一不可：
* 1. 逐个写（单个键失败不能拖垮其余的）；
* 2. **读回来核对** —— 写进去不等于真的生效（隐私设置/存储被禁用时会静默丢弃）；
* 3. 把结果 JSON 化返回，让 Node 侧能按 `verified` 判断，而不是假定成功。
*
* ⚠️ 返回的字符串里**不含反引号**：它会被嵌进 `browser-transport.ts` 的模板字符串里，
* 一个反引号就会提前终止外层字符串（那边已有同类注释踩过这个坑）。
*/
function buildSessionInstallExpression(writes, cookies = []) {
	return "(function(){var origin=\"\";try{origin=String(location.origin);}catch(e){}var wrongOrigin=(!origin||origin===\"null\"||origin===\"about:blank\");var writes=" + JSON.stringify(writes) + ";var cookies=" + JSON.stringify(cookies) + ";var written=[],failed=[],cookiesWritten=0;if(!wrongOrigin){for(var c=0;c<cookies.length;c++){try{document.cookie=cookies[c]+\"; path=/\";cookiesWritten++;}catch(e){}}}for(var i=0;i<writes.length;i++){try{localStorage.setItem(writes[i].key,writes[i].value);written.push(writes[i].key);}catch(e){failed.push(writes[i].key);}}var verified={};for(var j=0;j<written.length;j++){try{verified[written[j]]=localStorage.getItem(written[j]);}catch(e){verified[written[j]]=null;}}return JSON.stringify({written:written,failed:failed,verified:verified,origin:origin,wrongOrigin:wrongOrigin,cookiesWritten:cookiesWritten,cookiesTotal:cookies.length});})()";
}
/**
* 解析页面脚本的返回值。
*
* 🔴 解析失败**不抛错**，而是返回一个 empty 结果：调用方（传输层）在请求路径上，
* 一个诊断性质的安装失败不该让整次请求挂掉。但 `written` 为空 + `failed` 为空
* 这种"什么都没发生"的形态必须能被调用方看见（否则又是一次静默失败）。
*/
function parseSessionInstallResult(raw) {
	const empty = {
		written: [],
		failed: [],
		verified: {}
	};
	if (typeof raw !== "string" || !raw) return empty;
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return empty;
	}
	if (!parsed || typeof parsed !== "object") return empty;
	return {
		written: Array.isArray(parsed.written) ? parsed.written.map(String) : [],
		failed: Array.isArray(parsed.failed) ? parsed.failed.map(String) : [],
		verified: parsed.verified && typeof parsed.verified === "object" ? parsed.verified : {}
	};
}
/**
* 按原值核对一次（独立出来是为了让 `mismatched` 一定有值可判，
* 而不是解析时拿不到原值就只能空着）。
*/
function diffSessionWrites(report, writes) {
	const mismatched = [];
	for (const write of writes) {
		if (!report.written.includes(write.key)) continue;
		if (report.verified[write.key] !== write.value) mismatched.push(write.key);
	}
	return mismatched;
}
/**
* 这次请求该不该把登录态装进页面？**纯函数** —— 把"瞬时失败后必须重试"这条语义
* 固定下来，而不是留在调用点的 if 条件里（那块代码已经因此错过一次）。

* 判据：
* - `writes` 为空 ⇒ 不装（这条请求压根没有可写的值，比如不带 `Authorization` 的内部请求）；
* - 与上次**成功**的签名相同 ⇒ 不装（幂等，别每次请求都重载页面）；
* - 正在装同一个签名 ⇒ 不装（挡并发重复安装/重载）；
* - 其余 ⇒ 装。
*
* 🔴 关键点：签名只在**成功**后写入 ⇒ 上次失败（比如页面没停在站点 origin、
* localStorage 是 opaque origin）这次仍会重试。若把"尝试中"与"装成了"混成一个槽，
* 一次瞬时失败就会变成这条浏览器会话**永远不再重试**。
*/
function shouldInstallPageSession(slot, signature, writeCount) {
	if (writeCount === 0) return false;
	if (slot.signature === signature) return false;
	if (slot.installing === signature) return false;
	return true;
}
/**
* 完整流程：该不该装 → 装 → 读回来核对 → 重载 + 重装绑定。
*
* 🔴 `slot.signature` **只在装成功后**写入 ⇒ 一次瞬时失败下次仍会重试。
* 这条语义**由本函数持有**，调用点不再自己拼 if 条件与置位顺序。
*
* 0.9.1 的教训：当时是在调用点"**尝试前先置位**"，于是一次 `ensureSiteOrigin`
* 超时（页面没停在站点 origin ⇒ localStorage 是 opaque origin、一条都写不进去）
* 就让整条浏览器会话**永远不再重试** —— 又是一次静默失败。
* 把顺序从调用点搬进这个被测函数，才不会下次又被写回去。
*/
async function runPageSessionInstall(slot, writes, effects) {
	const signature = JSON.stringify(writes);
	if (!shouldInstallPageSession(slot, signature, writes.length)) return {
		attempted: false,
		installed: false
	};
	slot.installing = signature;
	try {
		const applied = await effects.install(writes);
		if (applied.written.length === 0) effects.warn("登录态一条都没写进传输层页面 —— 页面会显示未登录、站点自己的心跳起不来（本次请求本身不受影响，下次请求会重试）");
		for (const key of applied.mismatched) effects.warn(`登录态 ${key} 写进去后读回来不一致（被静默丢弃了）`);
		if (applied.written.length === 0) return {
			attempted: true,
			installed: false
		};
		slot.signature = signature;
		if (!await effects.afterInstall()) effects.warn("重载后回调通道没能重新建立 —— 本次请求可能会失败（这不是凭证问题）");
		return {
			attempted: true,
			installed: true
		};
	} catch (error) {
		effects.warn(`装载页面登录态失败：${error?.message ?? error}`);
		return {
			attempted: true,
			installed: false
		};
	} finally {
		slot.installing = void 0;
	}
}
/**
* 把会话装进传输层页面的 localStorage。
*
* `Runtime.evaluate` 用 `returnByValue: true` 拿回脚本的返回值。
* 装完**必须重载页面**（由调用方做）—— 站点 JS 是在启动时读 `userToken` 的，
* 不重载它不会发现自己"已登录"，装进去也白装。
*/
async function installPageSessionViaCdp(cdp, writes) {
	if (writes.length === 0) return {
		written: [],
		failed: [],
		verified: {},
		mismatched: []
	};
	const report = parseSessionInstallResult((await cdp.send("Runtime.evaluate", {
		expression: buildSessionInstallExpression(writes),
		returnByValue: true
	}))?.result?.value);
	return {
		...report,
		mismatched: diffSessionWrites(report, writes)
	};
}
//#endregion
//#region src/browser-transport.ts
/**
* 浏览器代理传输层 —— 当官方 DSH 桌面端拿不到 `electron.net.fetch` 时，
* 用系统里的 Edge/Chrome 进程当请求出口，让 TLS/HTTP2 指纹与真实浏览器一致。
*
* 机制：启动一个 headless 浏览器（独立 profile），通过 CDP 在页面上下文里调用 `fetch()`，
* 请求实际从浏览器网络栈发出。响应通过 `Runtime.addBinding` 建立的回调分块传回 Node，
* 再包装成标准 `Response`（含 ReadableStream）交给插件。
*
* 为什么不用 electron.net.fetch：官方 DSH 把插件跑成 ELECTRON_RUN_AS_NODE=1 的 Node 子进程，
* require('electron') 拿不到 net.fetch。本模块是绕过这个限制的后备方案。
*/
/** 暴露给测试/诊断：找系统浏览器。 */
const findSystemBrowser = findSystemBrowser$1;
const BINDING_NAME = "__dshBrowserTransportCallback";
/** 传输层 profile 的**根**目录；真正的 profile 在它下面按账号分。 */
const PROFILE_ROOT = join(process.env.DSH_HOME || join(homedir(), ".dsh"), "web-login", "transport-profile");
/**
* 传输层浏览器 profile 目录：**按账号分，且跨启动保留**。
*
* ## 为什么以前是错的（2026-11-15 改）
*
* 以前只有一个固定目录 `transport-profile`，而且每次启动都 `rename` 成
* `.stale-<ts>` 再 `rm -rf`、重建空目录 ⇒ **每重启一次 DSH 就换一台"新设备"**。
*
* 真实浏览器不是这样的：**一个 profile 对应一个稳定的数美 `device_id`**，几个月都不变。
* 频繁"换设备"本身就是最容易被识别的特征之一 —— 它比换 IP 更可疑，因为正常用户没有理由
* 每天换电脑。`NIyueeE/ds-free-api` 为此专门写了「一个浏览器 profile = 一个 device_id，
* 不要把同一个值复用到多个账号」。
*
* ## 为什么按账号分
*
* 同一个 profile 被多个账号轮换使用 ⇒ 上游把这几个账号关联成"同一台设备上的农场"。
* 按账号分目录后，每个账号各自有一台"固定的设备"，与「一账号一 device_id」对齐。
* 切换账号本来就会 `restart`（见 MEMORY「换号必然 restart」），所以换目录不会额外打断什么。
*
* ⚠️ 目录名要 sanitize：账号 ID 可能来自邮箱，带 `@` `/` 之类会把目录写到别处去。
*/
function transportProfileDir(accountId) {
	const safe = String(accountId ?? "").trim().replace(/[^A-Za-z0-9._-]/g, "_").replace(/^[._]+/, "_").slice(0, 80);
	return join(PROFILE_ROOT, safe || "_anonymous");
}
/**
* 传输层页面应该站在的 origin。**故意不 import `webapi.ts` 的 `DS_BASE`**：
* 依赖方向是 `webapi → browser-transport`，反向 import 会形成循环
* （`browser-login.ts` 里那种写法能跑，是因为只在函数内用；这里为了不给自己埋雷就本地定义）。
* ⚠️ 两者必须相等 —— 由 `tests/check-browser-transport.mjs` 的一条用例守着。
*/
const TRANSPORT_SITE_ORIGIN = "https://chat.deepseek.com";
/**
* 🔴 **禁止头名 —— 在页面里 `fetch()` 时浏览器会静默忽略它们。**
*
* 这不是"我们发得不好"，是 Fetch 规范写死的：这些头由浏览器自己决定，
* 脚本设了也**不报错、直接丢**（`Cookie` / `Origin` / `Referer` / `Host` /
* `Content-Length` / `Connection` 都在名单里）。
*
* ## 为什么必须知道这件事（2026-10-14 发现）
*
* `webapi.ts` 把 cookie 塞进 `headers.cookie`，而传输层是把 headers **原样交给页面里的
* `fetch`** ⇒ 走浏览器传输层时 **cookie 一个都没发出去**，一直只靠 `Authorization`。
* 同一个插件在 undici 回退路径上是**能发 cookie 的**（那是 Node，不受禁止头约束）
* ⇒ 两条传输路径的行为不一致，而浏览器路径是 0.7.0 起的默认路径。
*
* 正确做法见 `cookiesForCdp()`：走 CDP 的 `Network.setCookie`（它不受禁止头约束，
* 而且**支持 httpOnly** —— 页面 JS 自己也写不了那几个真正决定登录态的 cookie）。
*/
const FORBIDDEN_PAGE_HEADERS = /* @__PURE__ */ new Set([
	"cookie",
	"origin",
	"referer",
	"host",
	"connection",
	"content-length",
	"transfer-encoding"
]);
/**
* 把请求头拆成"页面能发的"与"必须另行安装的"。
*
* `Origin` / `Referer` **不在这里补** —— 它们同样是禁止头，唯一正确的做法是
* **让页面站在目标站点自己的 origin 上**（见 `ensureSiteOrigin()`）。
* 这也是 2026-10-14 之前最实在的一个"不像真浏览器"的点：
* 传输层启动在 `about:blank`，于是每个请求的 `Origin` 都不是站点的。
*/
function splitBrowserFetchHeaders(input) {
	const headers = {};
	const stripped = [];
	let cookieHeader = "";
	for (const [key, value] of Object.entries(input)) {
		const lower = key.toLowerCase();
		if (!FORBIDDEN_PAGE_HEADERS.has(lower)) {
			headers[key] = value;
			continue;
		}
		stripped.push(key);
		if (lower === "cookie") cookieHeader = value;
	}
	return {
		headers,
		stripped,
		cookieHeader
	};
}
/** 按 `;` 拆 cookie 头。**用第一个 `=` 切分**：值里可能含 `=`（base64 padding 很常见）。 */
function parseCookieHeader(cookieHeader) {
	const out = [];
	for (const part of String(cookieHeader ?? "").split(";")) {
		const sep = part.indexOf("=");
		if (sep < 0) continue;
		const name = part.slice(0, sep).trim();
		const value = part.slice(sep + 1).trim();
		if (!name) continue;
		out.push({
			name,
			value
		});
	}
	return out;
}
/**
* 转成 CDP `Network.setCookie` 的参数。用 `url` 而不是 `domain`：
* Chromium 会据此推导 domain/path/secure，少一处自己猜错的机会。
*/
function cookiesForCdp(cookieHeader, url) {
	return parseCookieHeader(cookieHeader).map((cookie) => ({
		name: cookie.name,
		value: cookie.value,
		url,
		path: "/"
	}));
}
let activeSession;
let launchPromise;
const requests = /* @__PURE__ */ new Map();
/** 下一次启动是否要重建 profile（见 `requestTransportProfileReset`）。 */
let profileResetRequested = false;
/** 本进程已重建过几次 —— 连续换设备本身也是一种模式，所以有上限。 */
let profileResetDone = 0;
const PROFILE_RESET_MAX = 2;
/**
* 上一个 transport 浏览器是否真的退出了。
*
* 不靠"谁调了 cleanup"记账，而是直接订阅 `exit` 事件：进程退出是**唯一**能保证
* 文件句柄已放开的事件。`cleanup` 只是顺手把这里复位，好让下一次 `kill` 不被提前
* 判定为"已经在退出了"。
*/
let exitState = "none";
let settleExit = () => {};
/**
* 等到上一个浏览器退出为止（有上限）。
*
* 超时不算失败：调用方接着尝试改名，最坏情形是改名也失败、保留旧目录继续启动 ——
* 那仍然比"整个传输层起不来"好。这里不抛错是刻意的，别改成 throw。
*/
async function waitForPreviousTransportExit() {
	if (exitState !== "exiting") return;
	await Promise.race([new Promise((resolve) => {
		const timer = setTimeout(resolve, TRANSPORT_EXIT_GRACE_MS);
		const done = settleExit;
		settleExit = () => {
			clearTimeout(timer);
			done();
		};
	}), new Promise((resolve) => setTimeout(resolve, TRANSPORT_RECLAIM_TIMEOUT_MS))]);
}
function systemBrowserAvailable() {
	if (process.env.DSH_NO_BROWSER_TRANSPORT === "1") return false;
	return findSystemBrowser() !== null;
}
const TRANSPORT_EXIT_GRACE_MS = 3e3;
/**
* 回收旧传输层浏览器的总等待预算。
*
* 卡住的情形是 Windows 上"目录里还有被占用的文件"：`taskkill` 给出了强杀信号，
* 但浏览器要逐个进程退出，句柄才真的放开。3 秒够用完整体退出的浏览器走完，
* 又不至于把每次冷启动拖慢到用户能察觉。
*/
const TRANSPORT_RECLAIM_TIMEOUT_MS = 3e3;
/**
* 结束一个 transport 浏览器进程**连同它的子进程**。
*
* 🔴 为什么不能只 `child.kill()`（2026-10-17，Windows 实测）：
*   headless 浏览器是多进程的（主进程 + GPU/renderer/utility/network 若干），
*   Windows 的 `TerminateProcess` **不级联**后代进程。主进程一死，剩下的子进程就
*   成了孤儿 —— 它们仍持有 `--user-data-dir` 下文件的独占句柄，于是下一次启动时
*   "删旧 profile"必然 `EPERM`/`EBUSY`。Linux/macOS 上退出信号能走到整棵进程树，
*   这个问题不显形，所以只有 Windows 要单独走 `taskkill /T`。
*
* 同步执行：调用点都在 `cleanup()` 这类不允许 await 的地方。`taskkill` 找不到进程
* 时会返回非 0，忽略即可（进程本来就已经没了）。
*/
function killTransportTree(pid) {
	if (typeof pid !== "number" || pid <= 0) return;
	if (process.platform !== "win32") return;
	try {
		execFile("taskkill", [
			"/PID",
			String(pid),
			"/T",
			"/F"
		], { windowsHide: true }, () => {});
	} catch {}
}
/**
* 清空 transport profile 并重建。
*
* 🔴 为什么不是一句 `rmSync(profileDir, { recursive: true, force: true })`：
*   Windows 上删除目录要求**目录本身和目录里每一个文件**都能被删除。只要上一次的
*   浏览器还活着（哪怕只是残留的 GPU 进程），`rmSync` 就会抛 `EPERM`，而它的
*   `force: true` 只吞"文件不存在"，不吞 `EPERM`。插件因此**每次启动都失败**，
*   而失败原因（"上一次的进程还在"）跟现象（"清理失败"）看起来毫无关系。
*
* 改成"先改名、再删旧名"：改名只要求父目录可写，不碰被占用的文件，所以在
* "文件被锁"这种最常见的卡点上仍然能成功；旧目录改名后用 `best-effort` 删除，
* 删不掉就随它去（下次启动还会再试）。
*
* 连改名都做不到（父目录本身被锁）时**保留旧目录继续启动**：浏览器启动时会复用
* 已有的 user-data-dir，虽然带上了上一次的残渣，但比"整个传输层起不来"好得多 ——
* 后者会让所有依赖它的请求一起失败。
*/
/**
* 准备传输层 profile 目录。
*
* 🔴 `reset` **默认 false** —— 正常路径上**保留**既有 profile，让 `device_id` 跨启动稳定
* （见 `transportProfileDir` 的说明）。只有「保留的 profile 起不来」或「设备已被风控标记」
* 时才传 true 清空重建，那是自愈，不是常规路径。
*/
async function prepareTransportProfile(profileDir, waitForReclaim, reset = false) {
	if (reset && existsSync(profileDir)) {
		await waitForReclaim();
		let retired;
		try {
			retired = `${profileDir}.stale-${Date.now()}`;
			renameSync(profileDir, retired);
		} catch {
			retired = void 0;
		}
		if (retired) try {
			rmSync(retired, {
				recursive: true,
				force: true
			});
		} catch {}
	}
	try {
		mkdirSync(profileDir, { recursive: true });
	} catch (error) {
		throw new Error(`创建 transport profile 失败：${error?.message ?? error}`);
	}
}
/** 等 profile 里的 DevToolsActivePort 出现并返回端口。 */
async function waitForTransportDebugPort(profileDir, child, timeoutMs = 25e3) {
	const portFile = join(profileDir, "DevToolsActivePort");
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		/**
		* 🔴 **不要**因为 launcher 进程退出就放弃（PR #19 的实测洞察，2026-10-15 报告）。
		*
		* Windows 上 `msedge.exe --headless` 可能把启动**交接给已有实例后自身退出**，
		* 而浏览器仍在、`DevToolsActivePort` 稍后才写出来。旧写法一看 `exitCode !== null`
		* 就返回 undefined ⇒ 上层报「调试端口未就绪」⇒ 传输层整个不可用（现象看起来像超时，
		* 实际是启动成功却被判失败）。
		* ⇒ 这里只靠**端口文件 + 截止时间**判定，launcher 的死活不参与。
		*/
		try {
			const port = parseDevToolsActivePort(readFileSync(portFile, "utf8"));
			if (port) try {
				if ((await fetch(`http://127.0.0.1:${port}/json/version`, {
					signal: AbortSignal.timeout(2e3),
					redirect: "error"
				})).ok) return port;
			} catch {}
		} catch {}
		await new Promise((r) => setTimeout(r, 300));
	}
}
/** 找一个可用的 page target（启动时就带着站点 URL，见 `transportBrowserArgs`）。 */
async function findPageTarget(port, timeoutMs = 2e4) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const page = (await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2e3) })).json()).find((t) => t.type === "page" && t.webSocketDebuggerUrl);
			if (page) return page;
		} catch {}
		await new Promise((r) => setTimeout(r, 400));
	}
	return null;
}
/**
* 🔴 0.6.42：处理页面内 PoW 求解的回传（格式 `requestId + ':ok:' + 答案` 或 `':err:' + 原因`）。
*
* ⚠️ **用 `indexOf` 找分隔符、不是 split** —— 错误消息里可能含 `:`（如 "solve code=0"），
* split 会把后半截丢掉；也**不能**用 `payload.split(':')` 后取 `[1]`。
*/
function handlePowBindingEvent(payload) {
	const sep = payload.indexOf(":");
	if (sep < 0) return;
	const requestId = payload.slice(0, sep);
	const rest = payload.slice(sep + 1);
	const state = powRequests.get(requestId);
	if (!state) return;
	const kindSep = rest.indexOf(":");
	const kind = kindSep < 0 ? rest : rest.slice(0, kindSep);
	const value = kindSep < 0 ? "" : rest.slice(kindSep + 1);
	if (kind === "ok") state.onAnswer(Number(value));
	else state.onError(value || "unknown");
}
function handleBindingEvent(payload) {
	let msg;
	try {
		msg = JSON.parse(payload);
	} catch {
		return;
	}
	const requestId = msg?.requestId;
	if (!requestId) return;
	const state = requests.get(requestId);
	if (!state) return;
	switch (msg.type) {
		case "headers":
			if (state.streamStarted) return;
			state.streamStarted = true;
			state.resolveHeaders(msg.status ?? 200, msg.statusText ?? "", msg.headers ?? {});
			break;
		case "chunk": {
			const arr = msg.chunk;
			if (Array.isArray(arr) && state.controller) try {
				state.controller.enqueue(new Uint8Array(arr));
			} catch {}
			break;
		}
		case "done":
			if (state.controller) try {
				state.controller.close();
			} catch {}
			requests.delete(requestId);
			break;
		case "error":
			if (state.controller) try {
				state.controller.error(new Error(String(msg.error ?? "浏览器请求失败")));
			} catch {}
			if (!state.streamStarted) state.rejectHeaders(new Error(String(msg.error ?? "浏览器请求失败")));
			requests.delete(requestId);
	}
}
/**
* 等页面站到目标站点 origin 上；不对就导航过去。
*
* ## 为什么这件事是必须的（2026-10-14）
*
* 2026-10-14 之前传输层启动在 **`about:blank`**（`buildBrowserArgs(profileDir, 'about:blank')`），
* 于是每个请求都是"从 `about:blank` 发出、打到 chat.deepseek.com 的跨源请求"：
*  - `Origin` 不是站点 origin（`Origin` 是**禁止头**，脚本补不了，只能靠页面自己在那个 origin 上）；
*  - `Referer` 缺失；
*  - `Sec-Fetch-Site` 是 `cross-site` 而不是同源的 `same-origin`。
*
* 这三样都是站点风控能直接看到的东西，而**真实浏览器里发这个请求的页面就站在
* chat.deepseek.com 上**。所以"更像真浏览器"最实在的一步，就是让页面站过去。
*
* ⚠️ 用轮询 `location.origin` 而不是监听 `Page.loadEventFired`：
* 事件可能在我们挂上监听器之前就发完了（CDP 事件没有重放），轮询没有这个竞态。
* 超时**不抛错** —— 拿不到站点 origin 时退回旧行为，总比整个传输层起不来好。
*/
async function ensureSiteOrigin(cdp, timeoutMs = 2e4) {
	const wanted = new URL(TRANSPORT_SITE_ORIGIN).origin;
	const deadline = Date.now() + timeoutMs;
	let navigated = false;
	while (Date.now() < deadline) {
		try {
			const result = await cdp.send("Runtime.evaluate", {
				expression: "location.origin",
				returnByValue: true
			});
			if (String(result?.result?.value ?? "") === wanted) return true;
			if (!navigated) {
				navigated = true;
				await cdp.send("Page.enable").catch(() => {});
				await cdp.send("Page.navigate", { url: `${TRANSPORT_SITE_ORIGIN}/` }).catch(() => {});
			}
		} catch {}
		await new Promise((r) => setTimeout(r, 300));
	}
	return false;
}
/**
* 重载后等页面重新可执行（`document.readyState` 到 interactive/complete）。
*
* 为什么必须等：装完登录态要**重载页面**才能生效（站点 JS 是在**启动时**
* 读 `localStorage.userToken` 的，不重载它不会发现自己已登录），
* 而重载期间执行上下文会被销毁 —— 这时代 `Runtime.evaluate` 发请求
* 会拿到 "Cannot find context with specified id" 这类错。
*
* ⚠️ 不抛错、返回 boolean：等不到也让请求照常发出去（卡住不动的代价更大）。
*/
async function waitForPageReady(cdp, timeoutMs = 8e3) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const result = await cdp.send("Runtime.evaluate", {
				expression: "document.readyState",
				returnByValue: true
			});
			const state = String(result?.result?.value ?? "");
			if (state === "interactive" || state === "complete") return true;
		} catch {}
		await new Promise((r) => setTimeout(r, 200));
	}
	return false;
}
/**
* 页面重载后**重新注册**绑定通道，并验证它在新文档里真的可用。
*
* 🔴 为什么不能省：`Runtime.addBinding` 注册的绑定在**导航之后是否自动重现**，
* 取决于 Chrome 版本 —— 这件事不能假定。绑定丢了的话，页面脚本会以
* `__dshBrowserTransportCallback is not defined` 直接抛错，
* 而调用方只会看到"请求莫名其妙失败"，极难归因。
*
* 所以这里注册完还要**问一次 `typeof`**，而不是假定成功
* （重复注册在部分版本会报错 —— 已被 `catch` 吃掉，不影响结果）。
*/
async function reinstallPageBindings(cdp) {
	await cdp.send("Runtime.enable").catch(() => {});
	await cdp.send("Runtime.addBinding", { name: BINDING_NAME }).catch(() => {});
	await cdp.send("Runtime.addBinding", { name: POW_BINDING }).catch(() => {});
	try {
		const expression = `JSON.stringify([typeof globalThis[${JSON.stringify(BINDING_NAME)}],typeof globalThis[${JSON.stringify(POW_BINDING)}]])`;
		const result = await cdp.send("Runtime.evaluate", {
			expression,
			returnByValue: true
		});
		const kinds = JSON.parse(String(result?.result?.value ?? "null"));
		return Array.isArray(kinds) && kinds.every((kind) => kind === "function");
	} catch {
		return false;
	}
}
/**
* 用 CDP 装 cookie —— 这是唯一**真的能发出去**的通道。
*
* `Network.setCookie` 不受"禁止头"约束，而且能写 **httpOnly** cookie
* （那几个往往才是真正决定登录态的）。单条失败不致命：cookie 与
* `Authorization` 是两条独立的凭证，缺一条不该把整轮打掉。
*/
async function installCookiesViaCdp(cdp, cookieHeader, requestUrl) {
	if (!cookieHeader) return 0;
	let origin;
	try {
		origin = new URL(requestUrl).origin;
	} catch {
		return 0;
	}
	const cookies = cookiesForCdp(cookieHeader, `${origin}/`);
	if (cookies.length === 0) return 0;
	await cdp.send("Network.enable").catch(() => {});
	let installed = 0;
	for (const cookie of cookies) try {
		const result = await cdp.send("Network.setCookie", cookie);
		if (result === void 0 || result?.success !== false) installed += 1;
	} catch {}
	return installed;
}
/**
* 传输层浏览器的启动参数（**纯函数**，所以用例可以直接断言它，而不用去断源码位置）。
*
* 两个不能省的要点：
*  1. **启动 URL 是站点自己**（`TRANSPORT_SITE_ORIGIN`），不是 `about:blank`。
*     这是"Origin/Referer/Sec-Fetch-* 像不像真浏览器"的唯一正解 ——
*     `Origin` 是禁止头，脚本补不了，只能靠页面真的站在那个 origin 上。
*  2. `--no-sandbox` 只在这里加（来自 `transportExtraArgs()`）。
*     Linux 上 headless Chrome 要 sandbox，而 CI runner / 容器是 root ⇒ 起不来。
*     ⚠️ **绝不能**加进 `buildBrowserArgs` —— 那个函数登录窗口也在用，
*     登录窗口要加载真实页面、用户在里面手动输密码，关它的 sandbox 才是真的扩大攻击面。
*     理由详见 `browser-login.ts: transportExtraArgs()` 的注释。
*/
function transportBrowserArgs(profileDir, userAgent) {
	return [
		...buildBrowserArgs(profileDir, `${TRANSPORT_SITE_ORIGIN}/`),
		...transportExtraArgs(),
		"--headless=new",
		"--disable-dev-shm-usage",
		"--allow-insecure-localhost",
		"--disable-blink-features=AutomationControlled",
		"--disable-web-security",
		"--disable-features=IsolateOrigins,site-per-process",
		...userAgent ? [`--user-agent=${userAgent}`] : []
	];
}
/**
* 传输层页面的 UA：**当前账号捕获的那份真实 UA**（与请求头里的完全一致）。
*
* 为什么不给兜底值：编一个"看起来像 Edge"的 UA 比留空更假 —— 留空时页面还是 Headless UA
* （会被站点看见），但那种状态本来就发不出请求（没有账号就没有请求）。
*/
function transportPageUserAgent() {
	try {
		const id = activeAccountId();
		const account = id ? listAccounts().find((item) => item.id === id) : void 0;
		return String(account?.userAgent ?? "").trim() || void 0;
	} catch {
		return;
	}
}
async function launchBrowserTransport() {
	if (activeSession) return activeSession;
	if (launchPromise) return launchPromise;
	launchPromise = (async () => {
		const browser = findSystemBrowser();
		if (!browser) throw new Error("未找到 Edge/Chrome，无法启动浏览器代理传输层");
		const profileDir = transportProfileDir(activeAccountId());
		const userAgent = transportPageUserAgent();
		/**
		* 起一次浏览器并等到可用的页面。
		*
		* `reset` 只用于**自愈**（第一次带保留 profile 起不来时清空再来一遍）——
		* 代价是这个账号会换一个 device_id，所以常规路径上必须是 false。
		*/
		const startOnce = async (reset) => {
			await prepareTransportProfile(profileDir, waitForPreviousTransportExit, reset);
			const child = spawn(browser.path, transportBrowserArgs(profileDir, userAgent), {
				stdio: "ignore",
				detached: false
			});
			let spawnError;
			child.on("error", (err) => {
				spawnError = err;
			});
			await new Promise((r) => setTimeout(r, 300));
			const abortLaunch = () => {
				killTransportTree(child.pid);
				try {
					child.kill();
				} catch {}
			};
			if (spawnError) {
				abortLaunch();
				throw new Error(`启动浏览器失败：${spawnError.message}`);
			}
			const port = await waitForTransportDebugPort(profileDir, child);
			if (!port) {
				abortLaunch();
				throw new Error("浏览器调试端口未就绪");
			}
			const page = await findPageTarget(port);
			if (!page) {
				abortLaunch();
				throw new Error("浏览器里没有可用页面");
			}
			return {
				child,
				page
			};
		};
		const forceReset = consumeProfileReset();
		let started;
		try {
			started = await startOnce(forceReset);
		} catch (firstError) {
			if (forceReset) throw firstError;
			console.warn(`[deepseek-web] 保留的浏览器 profile 起不来（${firstError?.message ?? firstError}），清空后重建一次 —— 这个账号会换一个 device_id`);
			started = await startOnce(true);
		}
		const { child, page } = started;
		const abortLaunch = () => {
			killTransportTree(child.pid);
			try {
				child.kill();
			} catch {}
		};
		const cdp = new CdpClient(page.webSocketDebuggerUrl);
		try {
			await cdp.connect();
		} catch (error) {
			abortLaunch();
			throw new Error(`连接 CDP 失败：${error?.message ?? error}`);
		}
		await cdp.send("Runtime.enable").catch(() => {});
		await cdp.send("Runtime.addBinding", { name: BINDING_NAME }).catch((error) => {
			throw new Error(`addBinding 失败：${error?.message ?? error}`);
		});
		await cdp.send("Runtime.addBinding", { name: POW_BINDING }).catch(() => {});
		if (!await ensureSiteOrigin(cdp).catch(() => false)) console.warn(`[deepseek-web] 传输层页面没能停在 ${TRANSPORT_SITE_ORIGIN} 的 origin 上，本次请求的 Origin/Referer 会与真实浏览器不一致`);
		cdp.onEvent((method, params) => {
			if (method === "Runtime.bindingCalled") {
				const name = String(params?.name ?? "");
				if (name === BINDING_NAME) handleBindingEvent(String(params?.payload ?? ""));
				else if (name === POW_BINDING) handlePowBindingEvent(String(params?.payload ?? ""));
			}
		});
		const cleanup = () => {
			try {
				cdp.close();
			} catch {}
			killTransportTree(child.pid);
			try {
				child.kill();
			} catch {}
			activeSession = void 0;
			launchPromise = void 0;
			if (exitState === "exiting") {
				exitState = "exited";
				settleExit();
			}
		};
		child.on("exit", cleanup);
		exitState = "exiting";
		settleExit = () => {};
		return {
			browser,
			child,
			cdp,
			cleanup,
			pageSession: {}
		};
	})();
	try {
		activeSession = await launchPromise;
	} catch (error) {
		launchPromise = void 0;
		throw error;
	}
	launchPromise = void 0;
	return activeSession;
}
/** 会话失效：收掉它，下一次请求会重新拉起（关停与"坏掉了"走同一条路，避免两份实现）。 */
function invalidateTransportSession() {
	activeSession?.cleanup();
	activeSession = void 0;
	launchPromise = void 0;
}
/**
* 请求**下次启动传输层时重建 profile**（= 换一个数美 `device_id`）。
*
* 只有一个正当用途：上游明确回了 `RISK_DEVICE_DETECTED`（biz_code=11）——
* 那是**设备级**判定，换账号没有意义（新号会立刻继承同一台"可疑设备"），
* 唯一有效的是换一台设备。
*
* 🔴 为什么不自动反复重建：连续换设备同样是一种模式（正常用户不会一天换十台电脑）。
* 所以有次数上限，超了就只记日志、不再自动重建。
*/
function requestTransportProfileReset(reason) {
	if (profileResetDone >= PROFILE_RESET_MAX) {
		console.warn(`[deepseek-web] 本进程已重建过 ${PROFILE_RESET_MAX} 次浏览器 profile，不再自动重建（原因：${reason}）`);
		return false;
	}
	if (profileResetRequested) return true;
	profileResetRequested = true;
	console.warn(`[deepseek-web] 下次启动传输层时会重建浏览器 profile（设备身份重置）—— 原因：${reason}`);
	invalidateTransportSession();
	return true;
}
/** 取出并清除"重建 profile"的请求（自愈计数在这里增加）。 */
function consumeProfileReset() {
	if (!profileResetRequested) return false;
	profileResetRequested = false;
	profileResetDone++;
	return true;
}
async function shutdownBrowserTransport() {
	invalidateTransportSession();
}
/**
* 探针：读传输层页面此刻的**本地**状态（`location` / `readyState` / `localStorage.userToken`）。
*
* 🔴 只走本机 CDP，**不发任何网络请求** —— 保活心跳绝不能自己造出"对站点的固定周期流量"。
* 没有会话、或探测失败，一律返回 `null`（调用方按"不可用"处理）。
*/
/**
* 页面里当前的 `userToken`（本地 CDP 读，不发任何网络请求）。
*
* 🔴 为什么需要它：站点在页面启动/重载后会**刷新** `localStorage.userToken` ——
* 我们手里那一份立刻变成"旧 token"，服务端会回 `Authorization Failed (invalid token)`。
* 实测（2026-11-04）：探活 11:28:31 通过，重启后 1 分钟内就变成 invalid token。
*/
async function readPageUserToken(timeoutMs = 1500) {
	return (await (async () => {
		let timer;
		try {
			return await Promise.race([readTransportPageState().catch(() => null), new Promise((resolve) => {
				timer = setTimeout(() => resolve(null), timeoutMs);
				timer.unref?.();
			})]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	})())?.userToken ?? "";
}
async function readTransportPageState() {
	const session = activeSession;
	if (!session) return null;
	try {
		const result = await session.cdp.send("Runtime.evaluate", {
			expression: "JSON.stringify((function(){try{var raw=localStorage.getItem('userToken');var t=raw;try{var p=JSON.parse(raw);if(p&&typeof p==='object')t=p.value;}catch(e){}return {url:location.href,readyState:document.readyState,userToken:(t===null||t===undefined)?'':String(t)};}catch(e){return {url:location.href,readyState:'',userToken:''};}})())",
			returnByValue: true
		});
		const parsed = JSON.parse(result?.result?.value ?? "null");
		if (!parsed || typeof parsed !== "object") return null;
		return {
			url: String(parsed.url ?? ""),
			readyState: String(parsed.readyState ?? ""),
			userToken: String(parsed.userToken ?? "")
		};
	} catch {
		return null;
	}
}
/**
* 页面未登录时用：把登录态槽的**签名作废**，让下一次请求按既有流程重装。
*
* 为什么不在心跳里直接重装：重装需要凭据，而凭据来自"那一次请求自己"
* （`pageSessionFromHeaders(rawHeaders)`）。心跳里再去取账号等于多开一条凭据通路，
* 还得处理"取到的是哪个号"。作废签名最省、也最不容易写错。
*/
/**
* 传输层页面**是否已登出**（站点把我们踢到 `/sign_in` / `/login`）。
*
* 🔴 2026-11-04 用户实测：页面停在 `chat.deepseek.com/sign_in`（"登录信息已失效，请重新登录"），
* 请求照样发出去 —— 打在一个**匿名页面**上，站点既不回数据也不关连接，我们一路等到超时，
* 界面上就是"深度求索中，用时 4 分 53 秒"，而且账号看起来一直掉。
* 判据只用 `location.href`（本地 CDP，不发网络请求）；读不到就返回 `false`（按"没登出"处理，
* 不能因为探针失败把人挡住）。
*/
async function transportPageLoggedOut(timeoutMs = 1500) {
	const state = await Promise.race([readTransportPageState().catch(() => null), new Promise((resolve) => {
		setTimeout(() => resolve(null), timeoutMs).unref?.();
	})]);
	if (!state) return false;
	return isLoggedOutUrl(String(state.url ?? ""));
}
/** 纯函数版判据（便于单测）：URL 落在登录页就说明站点已把我们踢出去。 */
function isLoggedOutUrl(url) {
	if (!url) return false;
	return /\/(sign_in|signin|login|sign_up)\b/i.test(url);
}
function markTransportPageSessionStale() {
	const session = activeSession;
	if (!session) return;
	session.pageSession.signature = void 0;
}
/** 页面被导航走时用：把页面带回站点 origin（本地动作，不发业务请求）。 */
async function navigateTransportToSite() {
	const session = activeSession;
	if (!session) return false;
	return ensureSiteOrigin(session.cdp).catch(() => false);
}
/** 页面上下文里的辅助函数名（把 base64 还原成字节）。 */
const B64_HELPER = "__dshB64ToBytes";
/** 页面上下文里的辅助函数名（把序列化过的 parts 重建成 FormData）。 */
const FORMDATA_HELPER = "__dshRebuildFormData";
/** 页面里用到的两个小工具（随每次 evaluate 一起注入，保持无状态）。 */
const PAGE_HELPERS = `
  const ${B64_HELPER} = (b64) => {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  };
  const ${FORMDATA_HELPER} = (parts) => {
    const form = new FormData();
    for (const p of parts) {
      if (p.t === 'text') form.append(p.name, p.value);
      else form.append(p.name, new File([${B64_HELPER}(p.b64)], p.filename, { type: p.type }));
    }
    return form;
  };
`;
/**
* 把 Node 侧的请求体转成"能在页面里重建它"的表达式。
*
* 🔴 0.6.20 的第一版只支持 string / Uint8Array / ArrayBuffer，遇到 FormData 直接抛
* "暂不支持" —— 而**图片上传走的就是 FormData（multipart）**（见 `webapi.uploadImageFile`），
* 于是"切到浏览器代理传输层之后图片全传不上去"（2026-10-01 用户报，报错文案就来自这里）。
*
* 0.6.24：FormData / Blob 都按**字节**搬过去，在页面里重建。
* 细节：
*  - 用 **base64** 而不是 JSON 数组传字节（体积约为 1/2.4，CDP 消息不至于被图片撑爆）；
*  - 用 `new File(...)` 而不是 `new Blob(...)` —— 必须保住 **filename**，
*    服务端是按**文件名后缀**判图片类型的（见 protocol.ts 的说明）；
*  - 语言无关地遍历 FormData 的 entry：`TextPart` 原样作为字段，其余一律当文件。
*/
async function bodyToPageInit(body) {
	if (body === void 0 || body === null) return "undefined";
	if (typeof body === "string") return JSON.stringify(body);
	if (body instanceof Uint8Array) return `${B64_HELPER}(${JSON.stringify(Buffer.from(body).toString("base64"))})`;
	if (body instanceof ArrayBuffer) return `${B64_HELPER}(${JSON.stringify(Buffer.from(new Uint8Array(body)).toString("base64"))})`;
	if (typeof FormData !== "undefined" && body instanceof FormData) {
		const raw = [];
		body.forEach((value, name) => {
			raw.push([name, value]);
		});
		const parts = [];
		for (const [name, value] of raw) {
			if (typeof value === "string") {
				parts.push({
					t: "text",
					name,
					value
				});
				continue;
			}
			const blob = value;
			const b64 = Buffer.from(new Uint8Array(await blob.arrayBuffer())).toString("base64");
			parts.push({
				t: "file",
				name,
				filename: blob.name || name || "blob",
				type: blob.type || "application/octet-stream",
				b64
			});
		}
		return `${FORMDATA_HELPER}(${JSON.stringify(parts)})`;
	}
	if (typeof Blob !== "undefined" && body instanceof Blob) {
		const b64 = Buffer.from(new Uint8Array(await body.arrayBuffer())).toString("base64");
		return `new Blob([${B64_HELPER}(${JSON.stringify(b64)})], { type: ${JSON.stringify(body.type || "application/octet-stream")} })`;
	}
	throw new Error("浏览器代理传输层不支持的请求体类型（支持 string / Uint8Array / ArrayBuffer / FormData / Blob）");
}
/**
* 生成「用页面里最新的 `x-hif-leim` 覆盖请求头」的页面脚本（**纯函数产物**）。
*
* ## 为什么必须这么做
*
* `x-hif-leim` 是**短期令牌**：真实客户端从 `hif-leim.deepseek.com/query` 取，
* 按响应头 `x-hif-ttl`（默认 **600 秒**）续取；取不到就不带这个头。
* 而登录流程抓到的是**那一刻的快照** —— 登录 10 分钟之后它就是过期值，而且永远不换。
* 带着「一个过期、且从不刷新」的风控令牌，比不带更像非官方客户端。
*
* ## 为什么不自己轮询
*
* 页面里的站点 JS 本来就在按 TTL 刷新 `localStorage.hif_leim_cached`（`page-session.ts`
* 把 `userToken` 写回页面的初衷就是让站点应用真的跑起来）。直接读它 = **复用官方的轮询
* 结果**：零额外请求、零额外往返，也不需要自己造一个「每 N 秒一次」的定时器
* —— 固定周期本身就是一个可识别的模式（见 MEMORY「别自己造模式」）。
*
* ## 约定
*
* - 只改 `headersVar` 里已有的同名键（大小写不敏感）；没有就新增一个小写键。
* - 读不到 / 解析失败 / 页面里是空串 ⇒ **一个字节都不改**（沿用调用方给的值）。
*   真实客户端轮询失败时同样只是不带新值，不会把旧值换成另一个旧值。
* - 整体包在 IIFE + try 里：这段脚本**不许**让请求本身失败。
* - ⚠️ 产物里**不能有反引号**：它会被嵌进 `createBrowserFetch` 的模板字符串。
*/
function buildFreshHifScript(headersVar) {
	const h = headersVar;
	return "(function(){try{var raw=localStorage.getItem(\"hif_leim_cached\");if(!raw)return;var fresh=raw.charAt(0)==='\"'?JSON.parse(raw):raw;if(!fresh)return;var hit=false;for(var k in " + h + "){if(k.toLowerCase()===\"x-hif-leim\"){" + h + "[k]=fresh;hit=true;}}if(!hit)" + h + "[\"x-hif-leim\"]=fresh;}catch(e){}})()";
}
const POW_BINDING = "__dshPowSolveResult";
/**
* 🔴 0.6.42：**在浏览器页面上下文里解 PoW**，而不是在 Node 里。
*
* ## 为什么必须挪
*
* DeepSeek 的 `/api/v0/chat/create_pow_challenge` 会返回一个 `sha3_wasm_bg.*.wasm`，
* 客户端必须自己调用 `wasm_solve` 求出一个答案。**在 Node 里 `WebAssembly.instantiate`
* 求这个答案，是整条链路上最容易被风控识别的特征** ——
* `xiaoY233/DeepSeek-Free-API` 的 Disclaimers 把它列为明确的封号触发条件：
* > Challenge Solving Patterns: Automated challenge solving detected
*
* 官方网页端自己是在**页面上下文**里解的（wasm 由页面脚本加载、答案随正常请求发出）。
* 我们已经有 CDP 会话（`Runtime.addBinding` + `Runtime.evaluate`），
* 于是可以让**官方自己的 wasm 在官方自己的页面里跑** ——
* 发出的请求形态与真人在浏览器里完全一致。
*
* ## 为什么这条一定可行（不是猜测）
*
* ① 传输层本来就跑在真实页面里（`createBrowserFetch` 的每个请求都是 `Runtime.evaluate`）；
* ② wasm 的地址有白名单（`checkedWasmUrl`：仅 `*.deepseek.com`、`.wasm` 结尾）
*    ⇒ 在同源页面里 `fetch` 它必然同源、CORS 不会拦；
* ③ 页面已经有我们的 binding 通道 ⇒ 答案回传不需要新机制。
*
* ## 判据
*
* 页面里必须真的**算出了有限数**才算成功 ——
* 绝不接受"wasm 加载失败就退回 Node 侧悄悄算"（那等于这个改动没发生，
* 却给了我们"已经改好了"的错觉）。
*/
async function solvePowInPage(input) {
	const session = await launchBrowserTransport();
	const requestId = `pow_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
	return await new Promise((resolve, reject) => {
		let settled = false;
		const finish = (fn) => {
			if (settled) return;
			settled = true;
			powRequests.delete(requestId);
			fn();
		};
		powRequests.set(requestId, {
			onAnswer: (value) => {
				if (!Number.isFinite(value) || value <= 0) {
					finish(() => reject(/* @__PURE__ */ new Error(`页面内 PoW 返回了非法答案：${String(value)}`)));
					return;
				}
				finish(() => resolve(Math.floor(value)));
			},
			onError: (message) => finish(() => reject(/* @__PURE__ */ new Error(`页面内 PoW 失败：${message}`)))
		});
		const expression = `
      (async () => {
        const report = (v) => ${POW_BINDING}(${JSON.stringify(requestId)} + ':ok:' + String(v));
        const fail = (m) => ${POW_BINDING}(${JSON.stringify(requestId)} + ':err:' + String(m));
        try {
          const resp = await fetch(${JSON.stringify(input.wasmUrl)});
          if (!resp.ok) { fail('wasm HTTP ' + resp.status); return; }
          const bytes = await resp.arrayBuffer();
          const { instance } = await WebAssembly.instantiate(bytes, { wbg: {} });
          const e = instance.exports;
          if (typeof e.wasm_solve !== 'function' || typeof e.__wbindgen_export_0 !== 'function' || !e.memory) {
            fail('PoW WASM exports missing'); return;
          }
          const enc = new TextEncoder();
          const cBytes = enc.encode(${JSON.stringify(input.challenge)});
          const pBytes = enc.encode(${JSON.stringify(String(input.salt) + "_" + String(input.expireAt) + "_")});
          const cP = e.__wbindgen_export_0(cBytes.length, 1) >>> 0;
          const pP = e.__wbindgen_export_0(pBytes.length, 1) >>> 0;
          new Uint8Array(e.memory.buffer).set(cBytes, cP);
          new Uint8Array(e.memory.buffer).set(pBytes, pP);
          const sp = e.__wbindgen_add_to_stack_pointer(-16);
          e.wasm_solve(sp, cP, cBytes.length, pP, pBytes.length, Number(${JSON.stringify(String(input.difficulty))}));
          const dv = new DataView(e.memory.buffer);
          const code = dv.getInt32(sp, true);
          const answer = dv.getFloat64(sp + 8, true);
          e.__wbindgen_add_to_stack_pointer(16);
          if (code === 0 || !Number.isFinite(answer) || answer <= 0) { fail('solve code=' + code); return; }
          report(answer);
        } catch (err) { fail(err && err.message ? err.message : String(err)); }
      })()
    `;
		session.cdp.send("Runtime.evaluate", {
			expression,
			awaitPromise: false,
			userGesture: true
		}).catch((error) => {
			const state = powRequests.get(requestId);
			if (state) state.onError(error?.message ?? String(error));
		});
	});
}
const powRequests = /* @__PURE__ */ new Map();
function createBrowserFetch() {
	return async (input, init) => {
		const session = await launchBrowserTransport();
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const method = init?.method ?? "GET";
		const rawHeaders = {};
		if (init?.headers) {
			if (init.headers instanceof Headers) init.headers.forEach((value, key) => {
				rawHeaders[key] = value;
			});
			else if (Array.isArray(init.headers)) for (const [key, value] of init.headers) rawHeaders[key] = value;
			else for (const [key, value] of Object.entries(init.headers)) rawHeaders[key] = String(value);
		}
		const { headers, cookieHeader } = splitBrowserFetchHeaders(rawHeaders);
		if (cookieHeader) {
			if (await installCookiesViaCdp(session.cdp, cookieHeader, url) === 0) console.warn("[deepseek-web] cookie 一条都没装进传输层浏览器，本次请求会缺少 cookie 凭证");
		}
		await runPageSessionInstall(session.pageSession, pageSessionFromHeaders(rawHeaders), {
			install: (writes) => installPageSessionViaCdp(session.cdp, writes),
			afterInstall: async () => {
				await session.cdp.send("Page.reload", {}).catch(() => {});
				await waitForPageReady(session.cdp);
				return await reinstallPageBindings(session.cdp);
			},
			warn: (message) => console.warn(`[deepseek-web] ${message}`)
		});
		const bodyExpr = await bodyToPageInit(init?.body);
		const requestId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
		const headersPromise = new Promise((resolve, reject) => {
			const state = {
				resolveHeaders: (status, statusText, respHeaders) => {
					const stream = new ReadableStream({
						start: (controller) => {
							state.controller = controller;
						},
						cancel: () => {
							requests.delete(requestId);
						}
					});
					resolve(new Response(stream, {
						status,
						statusText,
						headers: respHeaders
					}));
				},
				rejectHeaders: reject,
				streamStarted: false
			};
			requests.set(requestId, state);
		});
		const expression = `
      (async () => {
        ${PAGE_HELPERS}
        const requestId = ${JSON.stringify(requestId)};
        try {
          const hdr = ${JSON.stringify(headers)};
          // 🔴 见 buildFreshHifScript 的说明：别用登录快照当 hif 令牌。
          ${buildFreshHifScript("hdr")}
          const init = {
            method: ${JSON.stringify(method)},
            headers: hdr,
            // 🔴 cookie 已经由 CDP 的 Network.setCookie 装进这个 profile 了；
            // same-origin 是同源默认值，生产里页面就在站点 origin 上、本来就会带上。
            // 显式写 include 是为了不让"页面 origin 变了"这类改动悄悄把 cookie 弄丢。
            // ⚠️ 这段注释在**模板字符串内部**，所以一个反引号都不能有（会提前终止字符串）。
            credentials: 'include',
            body: ${bodyExpr},
          };
          const requestInit = init.body === undefined
            ? { method: init.method, headers: init.headers, credentials: init.credentials }
            : init;
          const resp = await fetch(${JSON.stringify(url)}, requestInit);
          ${BINDING_NAME}(JSON.stringify({
            requestId,
            type: 'headers',
            status: resp.status,
            statusText: resp.statusText,
            headers: Object.fromEntries(resp.headers.entries()),
          }));
          const reader = resp.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              ${BINDING_NAME}(JSON.stringify({ requestId, type: 'done' }));
              break;
            }
            ${BINDING_NAME}(JSON.stringify({ requestId, type: 'chunk', chunk: Array.from(value) }));
          }
        } catch (error) {
          ${BINDING_NAME}(JSON.stringify({ requestId, type: 'error', error: String(error) }));
        }
      })()
    `;
		session.cdp.send("Runtime.evaluate", {
			expression,
			awaitPromise: false,
			userGesture: true
		}).catch((error) => {
			const state = requests.get(requestId);
			if (state && !state.streamStarted) {
				state.rejectHeaders(/* @__PURE__ */ new Error(`evaluate 失败：${error?.message ?? error}`));
				requests.delete(requestId);
			}
		});
		return await headersPromise;
	};
}
//#endregion
//#region src/webapi.ts
/**
* DeepSeek 网页版 (chat.deepseek.com) API 客户端：
* PoW SHA3 WASM 求解 + chat_session 生命周期 + /chat/completion SSE 流式解析。
*
* 协议依据（2026 年多个活跃逆向实现交叉验证）：
*   POST /api/v0/chat/create_pow_challenge  {target_path} → data.biz_data.challenge
*   POST /api/v0/chat_session/create        {}            → data.biz_data.chat_session.id
*   POST /api/v0/chat_session/delete        {chat_session_id}
*   POST /api/v0/chat/completion            {chat_session_id, parent_message_id:null, prompt,
*                                            ref_file_ids:[], thinking_enabled, search_enabled,
*                                            model_type, action:null, preempt:false}
*   请求头：Authorization: Bearer <token>、Cookie、x-hif-*、x-ds-pow-response
*   SSE 负载为 patch 流：
*     {"v":{"response":{...}}}                  完整快照（fragments / content）
*     {"p":"response/fragments","o":"APPEND","v":{type,content}}
*     {"p":"response/fragments/-1/content","v":"…"}
*     {"p":"response/thinking_content","v":"…"} 旧格式：思考直连
*     {"p":"response/content","v":"…"}          旧格式：正文直连
*     {"v":"…"} / {"o":"APPEND","v":"…"}        承接上一个 path 的续段
*     {"p":"response/status","v":"FINISHED"}    状态
*/
const DS_BASE = "https://chat.deepseek.com";
/** PoW 求解器 WASM 的已知默认地址（页面资源捕获失败时兜底）。 */
const DEFAULT_WASM_URL = "https://fe-static.deepseek.com/chat/static/sha3_wasm_bg.7b9ca65ddd.wasm";
/** 浏览器 UA 兜底（捕获失败时使用）。 */
const FALLBACK_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
/**
* 网页端 `x-client-version` 的兜底值（**抓取失败时**才用）。
*
* 🔴 这个值会随网页端发版过时，而且**没有任何自动机制会发现它过时** ——
* 旧实现写死 `2.0.0`，到 2026-10-02 已经落后到 `2.5.0`（真实捕获值）。
* 所以：① 优先永远用抓来的真值（`auth.extraHeaders`）；
* ② 这里只保证"万一没有真值时，不至于差得离谱"；③ 每次核对捕获时顺手校准一次。
*/
const FALLBACK_CLIENT_VERSION = "2.5.0";
/**
* 组装一次网页端请求的头。
*
* 顺序与优先级（2026-10-02 重排，理由见下）：
*   ① 先铺**登录时从真实浏览器抓来的指纹头**（`auth.extraHeaders`）——
*      头的**顺序本身就是指纹**，浏览器给什么顺序就用什么顺序；
*      而且它的值比我们写死的兜底更可信（`x-client-version` 随网页端版本走，写死必然过时）。
*   ② 再补**兜底**，且只补浏览器没给的（写死值绝不能盖掉抓来的真值）。
*   ③ 最后放**逐请求现算**的头（token / cookie / hif / pow / content-type / origin / referer）——
*      这些必须用**当前**登录态，复用快照里的旧值会出错。
*/
function buildDsHeaders(auth, referer) {
	const headers = { ...auth.extraHeaders ?? {} };
	const defaults = {
		accept: "application/json, text/plain, */*",
		"accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
		"x-client-platform": "web",
		"x-client-version": FALLBACK_CLIENT_VERSION
	};
	for (const [key, value] of Object.entries(defaults)) if (!headers[key]) headers[key] = value;
	headers["user-agent"] = auth.userAgent || "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
	headers["content-type"] = "application/json";
	headers.origin = DS_BASE;
	headers.referer = referer || `https://chat.deepseek.com/`;
	headers.authorization = `Bearer ${auth.token}`;
	delete headers["x-ds-pow-response"];
	for (const key of Object.keys(headers)) if (/^x-deepseek-harness/i.test(key)) delete headers[key];
	if (auth.cookie) headers.cookie = auth.cookie;
	else delete headers.cookie;
	if (auth.hifDliq) headers["x-hif-dliq"] = auth.hifDliq;
	if (auth.hifLeim) headers["x-hif-leim"] = auth.hifLeim;
	return headers;
}
/** 网页端统一信封：code===0 为成功；非 0 时 msg 是给用户看的诊断。 */
function envelopeError(json) {
	if (!json || typeof json !== "object") return void 0;
	const code = json.code;
	if (typeof code === "number" && code !== 0) return {
		code,
		msg: String(json.msg ?? json.message ?? "unknown error")
	};
	const bizCode = json.data?.biz_code;
	if (typeof bizCode === "number" && bizCode !== 0) {
		const bizMsg = json.data?.biz_msg;
		return {
			code: bizCode,
			msg: bizMsg === void 0 || bizMsg === null || bizMsg === "" ? "unknown error" : String(bizMsg)
		};
	}
}
/**
* 账号被临时限制判定（实测 2026-09-11）：
*   {"code":0,"data":{"biz_code":5,"biz_msg":"user is muted",
*                     "biz_data":{"is_muted":1,"mute_until":1789173841.894}}}
* 这是**服务端对账号的限制**（免费网页端对高频自动化调用的静默限流），不是插件 bug：
* 登录态有效、建会话也成功，只有 completion 被拒。必须把解除时间明确告诉用户，
* 并且**不要空转重试** —— 否则每一轮都白发请求，还可能延长限制。
*/
function isMutedError(biz) {
	return biz?.code === 5 || /user\s+is\s+muted|account\s+is\s+muted/i.test(String(biz?.msg ?? ""));
}
/**
* 账号被**永久封禁**：`biz_code=10` / `USER_IS_BANNED`。
*
* 与 `muted`（5，带 `mute_until`、几周后自己会好）的区别只在「会不会自己恢复」；
* 处理路径相同（换号能接着干），但**文案必须分开** —— 用户看到「临时禁言」和
* 「永久封禁」该做的事完全不同。
*
* 实测文案族（2026-11）：
*   - 「由于违规次数过多，你的账户已被临时停用」
*   - `Due to violation of user policies, your account has been suspended until …`
*
* ⚠️ 别把这两条的**字面**当判据写死：上游话术会改。码优先，文案只作兜底。
*/
function isBannedError(biz) {
	if (biz?.code === 10) return true;
	const msg = String(biz?.msg ?? "");
	return /USER_IS_BANNED|violation\s+of\s+user\s+polic|账户已被(?:临时)?停用|账号已被(?:临时)?停用/i.test(msg);
}
/**
* **设备**被判风控：`biz_code=11` / `RISK_DEVICE_DETECTED`。
*
* 🔴 这是**设备级**而不是账号级判定 —— 换账号没有用：新号会立刻继承同一台「可疑设备」
* 的判定（这正是「换任何账号都报违规停用」的机制）。唯一有效的是换一台设备
* （重建浏览器 profile ⇒ 新的数美 `device_id`，见 `requestTransportProfileReset`）。
*
* 依据 `NIyueeE/ds-free-api` 的错误码表与 `device_id` 说明：该值由数美 SDK 生成、
* 不可伪造、必须来自真实浏览器、**一账号一值**。
*/
function isRiskDeviceError(biz) {
	if (biz?.code === 11) return true;
	return /RISK_DEVICE_DETECTED|risky?\s+device/i.test(String(biz?.msg ?? ""));
}
/** 从响应信封里读出解除限制的时间（ms）；读不到返回 undefined。 */
function muteUntilMs(json) {
	const raw = json?.data?.biz_data?.mute_until;
	const seconds = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isFinite(seconds) || seconds <= 0) return void 0;
	return Math.round(seconds * 1e3);
}
/**
* 「能换号接着干」时给的重试退避。
*
* 为什么是 2 秒而不是 0：让 dsh-llm-retry 立刻重发，但仍留一点余量 ——
* 重发进入适配器时，"自动换号"的检查点要先跑完（可能含一次探活）。
* 它**不是**"等对面恢复"的退避，而是"我马上换个号再试一次"的信号。
*
* 导出是为了让 `adapter.ts` 声明重试策略时拿它当 `initialDelayMs`（单一来源）。
*/
const FAILOVER_RETRY_MS = 2e3;
/**
* 「设备被判风控」后重建 profile、再重试一次的退避。
*
* 为什么是 8 秒：重建 profile 目录 + 冷启动浏览器 + 等调试端口 + 建 CDP 连接，
* 实测落在 5~15 秒。8 秒让重试落在"多半已经起好了"的窗口里；即使没起好，
* `launchBrowserTransport` 内部是串行的（`launchPromise`），重试会等它而不是并发起第二个浏览器。
* 它比 `FAILOVER_RETRY_MS` 长是**故意的** —— 这条路上没有"换个号立刻就能过"的成分。
*/
const RISK_DEVICE_RETRY_MS = 8e3;
/**
* 限流但**没得换号**时的退避（HTTP 路径用的定值）。
*
* 为什么还留着 20 秒：限流是"发太快了"的反馈，同号立刻重试只会再撞一次。
* ⚠️ 但它同时意味着"这一轮基本就断了" —— 台账实测限流后能自动重发的几次，间隔都落在
* 27.8s ~ 60s 且那几次仍然失败。所以**能换号就一定走 `FAILOVER_RETRY_MS`**，
* 别让用户在这里干等（那是"任务卡住、要手动重发"的根源）。
*
* ⚠️ 别拿它当"我们的最大退避"：SSE 路径走的是 `throttleBackoffMs`（渐长、上限更高），
* 见 `MAX_THROTTLE_RETRY_MS`。
*/
const THROTTLE_RETRY_MS = 2e4;
/**
* 被限制时的用户可读文案。
*
* 只说结论与解除时间 —— **不解释原因**。原因（免费网页端对高频自动化的静默限流、
* 登录态其实有效、只有 completion 被拒……）属于开发/排查信息，写在这里就够了：
* 用户看到报错时只需要知道「是什么 + 到几点结束」，长篇解释只会淹没这两件事。
*/
function mutedMessage(untilMs) {
	if (untilMs === void 0) return "DeepSeek 网页端已封禁本账号（未给出解除时间）";
	return `DeepSeek 网页端已封禁本账号，${new Date(untilMs).toLocaleString("zh-CN", { hour12: false })} 解除（约 ${Math.max(1, Math.round((untilMs - Date.now()) / 6e4))} 分钟）`;
}
/**
* 永久封禁（`USER_IS_BANNED`）的文案。
*
* 为什么要和 `mutedMessage` 分开：两者都写 `limit`、都走换号，但**用户该做的事不同** ——
* 「临时禁言」等就行，「永久封禁」这个号已经没了。而且如果用户发现"换几个号都很快被封"，
* 那已经不是账号问题，得往设备/网络环境那条线查。
*/
function bannedMessage() {
	return "DeepSeek 已永久封禁本账号（USER_IS_BANNED），这个状态不会自己恢复 —— 换号可继续。如果换几个号都在短时间内被封，说明是设备/网络环境维度的判定，不是账号本身。";
}
/**
* 设备被判定可疑（`RISK_DEVICE_DETECTED`）的文案。
*
* 必须说清「换号没用」：用户的第一反应一定是换个账号再试，而那条路在这里是死的
* （新号会继承同一台设备的判定），只会把备用号一起送掉。
*/
function riskDeviceMessage() {
	return "DeepSeek 判定本机浏览器设备可疑（RISK_DEVICE_DETECTED）。这是设备级判定，换账号无效 —— 插件会重建设备身份后自动重试一次；若仍失败，请稍后再试或换网络环境。";
}
/**
* 「同一账号同时只能生成一条」的并发拒绝（实测 2026-09-11：两个 DSH 窗口共用同一网页账号，
* 一个正在生成时另一个发请求即得此错：`A message is being generated, please try again later.`）。
* 它**不是封号**（封号是 `user is muted`），但也无法立刻成功 ——
* 归为可重试的 RATE_LIMIT，交由 dsh-llm-retry 稍后自动重发，而不是让整轮直接失败。
*/
function isBusyGenerating(message) {
	return /being generated|请稍后再试|稍后再试|正在生成/i.test(String(message ?? ""));
}
/**
* 连续节流的状态：被限一次就退避久一点，别在限流窗口里反复撞。
* （实测 2026-09-11 下午：同一个账号连续被限，5 次重试全落在窗口里 → 整轮失败。）
*/
/**
* 当前使用的 fetch 实现。
*
* 默认是 Node 的全局 fetch（undici）。宿主可以注入 **Electron 的 `net.fetch`** ——
* 后者走 Chromium 原生网络库，能带来与真实浏览器一致的 TLS / HTTP2 指纹。
* 为什么在意：实测 Node fetch 与 Chrome 的指纹差异是**结构性**的
* （JA4 的 h1 vs h2、Node 无 GREASE、cipher 55 个 vs 15 个、扩展集合完全不同）。
*
* 注意：Electron 的 utility 进程里 `require('electron')` 只暴露 `net` 与 `systemPreferences`
* （实测 2026-09-12），所以宿主只能注入 net.fetch，拿不到别的网络相关能力。
*/
let injectedFetch;
/**
* 实际发请求用的 fetch —— 刻意做成**每次现取**（`injectedFetch ?? fetch`），
* 而不是在模块加载那一刻把全局 fetch 固化下来。
*
* 原因（2026-09-12 实测踩到）：固化写法会让「模块加载之后再替换 globalThis.fetch」失效 ——
* 单测正是用这种方式打桩，结果请求绕过了桩件、**真的发到了线上**
* （拿回一个 INVALID_TOKEN，测试看着在验证错误分类，实际在打网络）。
*/
function activeFetch(input, init) {
	return (injectedFetch ?? fetch)(input, init);
}
/** 注入 fetch 实现；传 undefined 还原为 Node 全局 fetch。 */
function setFetchImpl(impl) {
	injectedFetch = impl;
}
/**
* 当前生效的 fetch（诊断/检查更新这类**旁路请求**用它，从而与网页端请求走同一个传输层）。
* 注意它已经做了"每次现取"，直接当 fetch 用即可。
*/
function currentFetch(input, init) {
	return activeFetch(input, init);
}
/** 当前用的是注入实现还是 Node 原生（诊断用）。 */
function fetchImplKind() {
	return injectedFetch ? "injected" : "node";
}
let throttleStreak = 0;
let lastThrottleAt = 0;
/** 限流退避：基数 20s、每次翻倍、封顶 90s，另加 0~30% 抖动。 */
const THROTTLE_BASE_MS = 2e4;
const THROTTLE_MAX_MS = 9e4;
const THROTTLE_JITTER_RATIO = .3;
/**
* 我们**可能**上报给调用方（`dsh-llm-retry`）的**最大**限流退避。
*
* 🔴 它必须 ≤ 适配器声明的 `providerRetryPolicy().maxDelayMs`（**扁平字段**，见 `adapter.ts`）：
* dsh-llm 的重试策略在 normal 模式下，一旦「提供方要的延迟 > maxDelayMs」就**直接放弃重试**
* （`return next()`），整轮随即以 error 结束 —— 表现就是"任务停在限流上，要用户手点继续"。
*
* 实测 2026-09-27 14:35:32（会话日志原文）：
*   `failure: {code: "RATE_LIMIT", providerRetryAfterMs: 49208}` → 默认 maxDelayMs=10000
*   ⇒ 一次都没重试，`turn/end` 直接是 error。所以**两边的数字必须一起看**，别只改一边。
*/
const MAX_THROTTLE_RETRY_MS = Math.round(THROTTLE_MAX_MS * 1.3);
/**
* AUTH 失败、**能换号**时给的重试间隔。
*
* 为什么要等（而不用 `FAILOVER_RETRY_MS` 的 2 秒）：宿主对"被服务端判 AUTH"的账号会先做一次
* **只读复核探活**，复核确认失效才写 `lastVerifyError`（判据见 `index.ts` 的 AUTH 分支）。实测
* 那一次探活 0.9~3.5 秒。重发太早 ⇒ 换号检查点还没看见标记 ⇒ 又拿同一个死号发一次，白跑一轮。
*
* ⚠️ 必须 ≤ 适配器声明的 `maxDelayMs`（`MAX_THROTTLE_RETRY_MS`，117s），否则重试直接被放弃。
*/
const AUTH_FAILOVER_RETRY_MS = 5e3;
/**
* AUTH 失败、**没得换号**时给的退避 —— 故意给到 `maxDelayMs` 之上。
*
* 🔴 这是"条件式可重试"的实现方式：把 AUTH 放进 `retryableCodes` 之后，
* **没有别的号可用时重试一个已失效的凭证只会白打请求**（还多暴露在风控下），
* 所以不靠"码"来区分，而是靠这条**判据**：
* "要的延迟 (600s) > maxDelayMs (117s) 且 normal ⇒ dsh-llm-retry 直接放弃重试"。
* ⇒ 默认没开自动换号的用户，行为与加这个功能之前**完全一致**。
*
* 实测来源：这条判据第一次被踩到是 2026-09-27（限流退避 49208 > 10000 ⇒ 一次都没重试）。
*/
const AUTH_GIVEUP_RETRY_MS = 6e5;
/**
* 取下一次节流退避（ms）。
*
* ⚠️ 实际的**首档是 40s，不是 20s**：`noteThrottled` 先把 `throttleStreak` 加一，
* 再调本函数算 `20s × 2^streak`。注释与代码曾不一致（多处写"20s 起"），
* 2026-09-27 按实测值（49208ms = 40000 + 23% 抖动）校正为 40s 起。
* 保序：40s → 80s → 90s（封顶），每次都加 0~30% 抖动。
*/
function throttleBackoffMs(now = Date.now()) {
	if (now - lastThrottleAt > 3e5) throttleStreak = 0;
	const base = Math.min(THROTTLE_BASE_MS * 2 ** throttleStreak, THROTTLE_MAX_MS);
	return base + Math.round(base * THROTTLE_JITTER_RATIO * Math.random());
}
/** 记录一次节流；返回本次应给的退避（ms）。 */
function noteThrottled(now = Date.now()) {
	if (now - lastThrottleAt > 3e5) throttleStreak = 0;
	throttleStreak += 1;
	lastThrottleAt = now;
	return throttleBackoffMs(now);
}
/**
* 限流（SSE 路径）该向调用方要多久的退避。
*
* 能换号 ⇒ 短退避，让重试**立刻**发生（重发前的检查点会换上可用账号）；
* 不能 ⇒ 给足渐长退避。问不出来（没注入 / 抛错）时按"不能换号"处理：保守方向 ——
* 宁可多等一会儿，也不要给一个它其实接不上的短退避（那只会更快地撞同一个限流）。
*
* ⚠️ `noteThrottled()` 有副作用（推高 streak），所以**只在真要长退避时才调它** ——
* 能换号时不烧档位。
*/
function throttleRetryAfterMs(canFailover) {
	try {
		if (canFailover?.("throttled") === true) return FAILOVER_RETRY_MS;
	} catch {}
	return noteThrottled();
}
/**
* 账号级节流：「发得太频繁」。
*
* 实测 2026-09-11 16:11（SSE error 事件，不是 HTTP 429）：
*   `消息发送过于频繁，请稍后重试`
* ⚠️ 注意它和上面那条**差一个字**：并发拒绝写的是「请稍后再**试**」，节流写的是「请稍后**重**试」。
* 之前只匹配前者，于是这条落到 PROVIDER_ERROR（**不可重试**）→ 整轮直接失败、只能手点「继续」。
*
* 与 `user is muted`（有明确解除时间）也不是一回事：节流是短时的，退避够久就能过去。
* 退避给 20s（并发那条只给 5s）：撞得越勤越可能延长限制。
*/
function isThrottled(message) {
	return /过于频繁|太频繁|操作频繁|too\s+many\s+requests|rate\s*limit|稍后重试|限流/i.test(String(message ?? ""));
}
/**
* 会话失效判定：服务端用 biz_msg 表达「这个 chat_session_id 不存在/无效」。
* 触发场景（实测）：请求发出前会话已被删除（旧版把删除排在建会话之后 1.5s，
* 而 PoW 求解 + 建连可能超过 1.5s），或服务端自行回收了闲置会话。
* 这类失败**可以透明恢复**：本插件每次调用都是全新会话、不依赖服务端历史 → 换个会话重发即可。
*/
function isInvalidSessionError(biz) {
	return /invalid\s+chat\s+session|chat\s+session\s+(?:not\s+found|expired|invalid)|chat_session_id[^\p{L}]{0,4}(?:无效|不存在|已过期|非法)|会话.{0,8}(?:无效|不存在|已过期)/iu.test(String(biz?.msg ?? ""));
}
/** 业务错误码 → 稳定错误码（40003/40001：授权失败）。 */
function bizErrorCode(code) {
	if (code === 40003 || code === 40001) return "AUTH";
	if (code === 429 || code === 40029) return "RATE_LIMIT";
	return "PROVIDER_ERROR";
}
/**
* `code 9` 在本项目里有**两个不同含义**，只能靠 msg 区分 —— 别只看数字：
*  · 上传文件时：`unsupported file type`（文件名后缀不被支持）⇒ 换个名字重传即可（见 imageUploadName）
*  · 发请求时：`invalid ref file id`（引用了一批服务端不认的文件 id）⇒ 需要降级重试
*
* 把后者单独识别出来，是为了让适配器能自救。这条错误的特点很恶劣：**带上图就失败**，
* 而图留在历史里，之后每一轮重发都会再撞一次 ⇒ 用户除了丢掉整个会话没有别的出路。
* 实测触发（2026-09-21）：当前账号 `acc_2df7cf2f` 的凭证残缺（cookie 为空）时，
* `new-session` 触发全量重发历史图 ⇒ code 9；而同一操作在另外两个 cookie 完整的账号上正常。
*/
function isInvalidRefFileError(biz) {
	return !!biz && biz.code === 9 && /ref\s*file/i.test(String(biz.msg ?? ""));
}
function bizErrorMessage(code, msg) {
	if (code === 40003 || code === 40001) return `DeepSeek 网页授权失败：${msg} —— 登录态已过期或无效，请到「设置 → DeepSeek 网页登录」重新登录`;
	if (code === 40029) return "网页版限流：发得太频繁，稍后自动重试";
	/**
	* 🔴 2026-11-04（用户实测）：`40303 CHALLENGE_REQUIRED`。
	*
	* 它**不是**"PoW 没算" —— 走到这里的请求都已经带着页面内解出来的 `x-ds-pow-response`
	* （算不出来会先抛 TRANSPORT，不会落到业务码）。这是站点的**第二道挑战**：
	* 账号被行为特征标记后，要求一次**人机验证**。自动重试没有意义（验证得人来过），
	* 所以这里保持不可重试，只把「用户该干什么」写清楚 —— 原文案只有一串英文，等于没说。
	*/
	if (code === 40303) return "站点要求人机验证（code 40303 CHALLENGE_REQUIRED）—— 工具调用/PoW 都已通过，这是风控追加的挑战。处理：① 到「设置 → DeepSeek 网页登录」点「浏览器窗口登录」打开窗口，手工把验证过掉，再回来重试；② 仍然不行就停 10~30 分钟别再发请求（请求密度本身就是触发条件）；③ 或者在「账号库」里换一个号试。";
	return `DeepSeek 网页端错误（code ${code}）：${msg}`;
}
/** 已验证可用/已发现的 WASM 地址（按凭证里记录的原值缓存，避免每次请求都探测）。 */
let resolvedWasmUrl = null;
async function readOfficialResource(url, max, outer) {
	const parsed = new URL(url);
	if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port && parsed.port !== "443" || parsed.hostname !== "deepseek.com" && !parsed.hostname.endsWith(".deepseek.com")) throw new Error("非官方资源地址");
	const signal = outer ? AbortSignal.any([outer, AbortSignal.timeout(15e3)]) : AbortSignal.timeout(15e3);
	const resp = await activeFetch(parsed.href, {
		signal,
		redirect: "error"
	});
	if (!resp.ok || !resp.body) {
		await resp.body?.cancel();
		throw new Error(`资源请求失败 HTTP ${resp.status}`);
	}
	const reader = resp.body.getReader();
	const chunks = [];
	let size = 0;
	try {
		for (;;) {
			const item = await reader.read();
			if (item.done) break;
			size += item.value.byteLength;
			if (size > max) throw new Error("资源超过字节上限");
			chunks.push(item.value);
		}
	} finally {
		try {
			await reader.cancel();
		} catch {}
		reader.releaseLock();
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.length;
	}
	return bytes;
}
async function isReachable(url, outer) {
	if (!checkedWasmUrl(url)) return false;
	const signal = outer ? AbortSignal.any([outer, AbortSignal.timeout(1e4)]) : AbortSignal.timeout(1e4);
	let resp;
	try {
		resp = await activeFetch(url, {
			method: "GET",
			headers: { range: "bytes=0-0" },
			signal,
			redirect: "error"
		});
		return resp.ok;
	} catch {
		if (outer?.aborted) outer.throwIfAborted();
		return false;
	} finally {
		try {
			await resp?.body?.cancel();
		} catch {}
	}
}
/** 从网页端首页/JS chunk 里发现当前构建的 sha3 wasm 地址（哈希随版本变化）。 */
async function discoverWasmUrl(signal) {
	const decode = (bytes) => new TextDecoder().decode(bytes);
	const find = (text, base) => {
		for (const match of text.matchAll(/[^"'\s<>]*sha3[_a-z0-9.]*\.wasm/gi)) try {
			const url = checkedWasmUrl(new URL(match[0], base).href);
			if (url) return url;
		} catch {}
	};
	try {
		signal?.throwIfAborted();
		const html = decode(await readOfficialResource(`${DS_BASE}/`, 2097152, signal));
		const direct = find(html, `${DS_BASE}/`);
		if (direct) return direct;
		const scripts = [...html.matchAll(/(?:src|href)="([^"]+\.js)"/g)].slice(0, 8);
		for (const match of scripts) {
			signal?.throwIfAborted();
			try {
				const url = new URL(match[1], `${DS_BASE}/`).href;
				const found = find(decode(await readOfficialResource(url, 8388608, signal)), url);
				if (found) return found;
			} catch {
				if (signal?.aborted) signal.throwIfAborted();
			}
		}
	} catch {
		if (signal?.aborted) signal.throwIfAborted();
	}
}
/**
* 解析可用的 PoW WASM 地址：凭证记录值 → 已知默认值 → 页面发现。
* 结果按凭证原值缓存一次，避免每个请求都做探测。
*/
async function resolveWasmUrl(auth, signal) {
	const key = auth.wasmUrl || "";
	if (resolvedWasmUrl?.key === key) return resolvedWasmUrl.url;
	const fromAuth = checkedWasmUrl(auth.wasmUrl);
	if (auth.wasmUrl && !fromAuth) lastWasmUrlRejection = auth.wasmUrl;
	const candidates = [fromAuth, checkedWasmUrl(DEFAULT_WASM_URL)].filter((url) => !!url);
	for (const url of candidates) if (await isReachable(url, signal)) {
		resolvedWasmUrl = {
			key,
			url
		};
		return url;
	}
	const discovered = checkedWasmUrl(await discoverWasmUrl(signal));
	if (discovered) {
		resolvedWasmUrl = {
			key,
			url: discovered
		};
		return discovered;
	}
	return fromAuth ?? checkedWasmUrl("https://fe-static.deepseek.com/chat/static/sha3_wasm_bg.7b9ca65ddd.wasm") ?? "https://fe-static.deepseek.com/chat/static/sha3_wasm_bg.7b9ca65ddd.wasm";
}
/** 最近一次被白名单拒绝的凭证 wasmUrl（诊断/单测用；本模块无日志器，留状态而不是打日志）。 */
let lastWasmUrlRejection;
/** 合法则返回规范化后的地址，否则返回 undefined（调用方负责回退并告警）。 */
function checkedWasmUrl(raw) {
	if (typeof raw !== "string" || !raw) return void 0;
	let url;
	try {
		url = new URL(raw);
	} catch {
		return;
	}
	if (url.protocol !== "https:") return void 0;
	if (url.username || url.password) return void 0;
	if (url.port && url.port !== "443") return void 0;
	const host = url.hostname.toLowerCase();
	if (host !== "deepseek.com" && !host.endsWith(".deepseek.com")) return void 0;
	if (!url.pathname.toLowerCase().endsWith(".wasm")) return void 0;
	return url.href;
}
/**
* 🔴 0.6.42：PoW 求解的**唯一入口** —— 优先在浏览器页面上下文里解。
*
* ## 为什么没有"Node 兜底"
*
* 封号风险的主要来源就是"在 Node 里 `WebAssembly.instantiate` 解官方挑战"这件事本身
* （`xiaoY233/DeepSeek-Free-API` 的 Disclaimers 明列：
* "Challenge Solving Patterns: Automated challenge solving detected"）。
* **如果失败就悄悄退回 Node 侧算，这个改动等于没做** ——
* 表面上"支持页面内求解"，实际上大多数请求还在走旧路径，还给了我们"已经改好了"的错觉。
* ⇒ **浏览器不可用就显式报错**，让调用方与用户都看得见。
*
* ⚠️ 这条改动会**改变行为**：原来没有浏览器也能跑（Node 侧算），
* 现在必须有浏览器。这是故意的 —— 但要知道自己正在换的是什么。
*/
/**
* 缓存：`stored` = 我们手里那份，`live` = 页面里那份。
*
* ⚠️ 缓存时长**不是常量**：见 `liveTokenCacheTtl`。页面还没就绪时读到空 token，
* 若也按 30s 缓存，自愈就会白白晚 30 秒（用户重启后那 30 秒里全是 invalid token）。
*/
let liveTokenCache = null;
/**
* 这次读到的页面 token 值得缓存多久（毫秒）。**纯函数**，便于单测。
*
*  - `too-short`（页面还没就绪 / 未登录 / 读崩）：只缓存 **2s**。请求密度不变，
*    但页面一就绪就能立刻自愈，不再被 30s 的窗口挡在门外；
*  - `other-account`（页面还是别的号）：**不缓存** —— 页面随时可能被重装成当前号；
*  - 其余（采纳了新 token / 与手里那份相同）：30s，避免每个请求都跑一次 CDP。
*/
function liveTokenCacheTtl(decision) {
	if (decision.reason === "other-account") return 0;
	if (decision.reason === "too-short") return 2e3;
	return 3e4;
}
/** 页面 token 采纳过程的诊断留痕（复用 `diagnostics/` 目录与 jsonl 口径，不新造目录）。 */
function liveTokenDiagnosticsPath() {
	return join(webLoginDir(), "diagnostics", "live-token.jsonl");
}
function noteLiveTokenDiagnostic(kind, detail) {
	try {
		const file = liveTokenDiagnosticsPath();
		mkdirSync(join(file, ".."), {
			recursive: true,
			mode: 448
		});
		const line = JSON.stringify({
			at: (/* @__PURE__ */ new Date()).toISOString(),
			kind,
			detail: String(detail?.message ?? detail ?? "").slice(0, 200)
		}) + "\n";
		let size = 0;
		try {
			size = statSync(file).size;
		} catch {}
		if (size + Buffer.byteLength(line) > 4e6) return;
		appendFileSync(file, line, {
			encoding: "utf8",
			mode: 384
		});
	} catch {}
}
/**
* 🔴 用**页面里的 token**（如果它已经换过）。
*
* 症状（2026-11-04 用户实测）：重启 DSH 后 2~5 秒面板就变红，报
* `Authorization Failed (invalid token)`；而同一时刻后台探活 1 分钟前还是通过的。
* 机制：传输层页面启动/重载时，站点自己刷新 `localStorage.userToken` ⇒ 我们快照里那份
* 立刻作废。**不是封号**，是我们拿着旧 token 去撞。
*
* 做法：读页面的 token；不同且形状像 token（≥32）就**采纳并落盘**（下次启动也用它），
* 本请求用新的发。读不到（没有页面/没有会话/测试环境）就原样返回 —— 不改变既有行为。
*
* ⚠️ 采纳前不额外验证（那要多一次请求）；如果页面的号与本记录不是同一个，
* 后续 `validateAuth` 会立刻暴露，而不是悄悄用错号跑一整轮。
*/
async function withLiveToken(auth, deps = {}) {
	const readPageToken = deps.readPageToken ?? readPageUserToken;
	const now = (deps.now ?? Date.now)();
	if (liveTokenCache && liveTokenCache.stored === auth.token && now - liveTokenCache.at < liveTokenCache.ttl) return liveTokenCache.live === auth.token ? auth : {
		...auth,
		token: liveTokenCache.live
	};
	let pageToken = "";
	try {
		pageToken = await readPageToken();
	} catch {
		pageToken = "";
	}
	const accounts = (deps.listAccounts ?? listAccounts)();
	const decision = decideLiveToken({
		storedToken: auth.token,
		pageToken,
		accounts
	});
	const ttl = liveTokenCacheTtl(decision);
	if (!decision.adopt) {
		if (ttl > 0) liveTokenCache = {
			stored: auth.token,
			live: auth.token,
			at: now,
			ttl
		};
		return auth;
	}
	try {
		const target = accounts.find((item) => item.token === auth.token);
		if (target) (deps.updateAccount ?? updateAccount)(target.id, {
			token: pageToken,
			capturedAt: new Date(now).toISOString()
		});
	} catch (error) {
		noteLiveTokenDiagnostic("persist-failed", error);
	}
	liveTokenCache = {
		stored: auth.token,
		live: pageToken,
		at: now,
		ttl
	};
	return {
		...auth,
		token: pageToken
	};
}
/**
* 页面里的 token 能不能采纳 —— 纯函数，便于单测（现场行为见 `withLiveToken`）。
*
* `other-account` 是 2026-11-04 补的边界：切号只改 `activeId`，传输页面里还留着上一个号的
* `localStorage.userToken`。此时采纳它等于把 A 的凭证写进 B 的记录、并用 A 的身份发 B 的请求
* （比"掉号"严重得多）。判据：页面 token 在库里能对上一个**别的**记录 ⇒ 不采纳。
*/
function decideLiveToken(input) {
	const page = String(input.pageToken ?? "");
	if (page.length < 32) return {
		adopt: false,
		reason: "too-short"
	};
	if (page === input.storedToken) return {
		adopt: false,
		reason: "same"
	};
	const accounts = input.accounts ?? [];
	const target = accounts.find((item) => item.token === input.storedToken);
	const owner = accounts.find((item) => item.token === page);
	if (target && owner && owner.id !== target.id) return {
		adopt: false,
		reason: "other-account"
	};
	return { adopt: true };
}
/**
* 账号记录里的授权类失败结论还能不能用来**快速失败**（纯函数）。
*
* 三个条件缺一不可：① 有结论 ② 2 分钟内 ③ 结论**不早于这份凭证的捕获时间**。
* ③ 是 2026-11-04 补的：重新登录 / 手工粘贴 / 从页面采纳新 token 都会换凭证，但只有重登会清
* `lastVerifyError`；剩下两条路会把「旧 token 的失败结论」留在记录上，于是刚换好的号被
* 请求前检查误杀（表现是明明能自愈却一直报 AUTH）。
*/
function freshAuthFailure(record, now = Date.now(), windowMs = 12e4) {
	const failure = record?.lastVerifyError;
	if (!failure?.at) return void 0;
	const at = Date.parse(failure.at);
	if (!Number.isFinite(at) || now - at >= windowMs) return void 0;
	const born = record?.capturedAt ? Date.parse(record.capturedAt) : NaN;
	if (Number.isFinite(born) && at < born) return void 0;
	return failure.message || "登录态已失效";
}
async function solvePow(challenge, wasmUrl) {
	if (systemBrowserAvailable()) return await solvePowInPage({
		wasmUrl,
		challenge: challenge.challenge,
		salt: challenge.salt,
		difficulty: challenge.difficulty,
		expireAt: challenge.expire_at
	});
	throw new AdapterLlmError("PoW 必须在浏览器页面内求解（未找到 Edge/Chrome）—— 不再退回 Node 侧计算，因为那是主要的封号特征", "TRANSPORT");
}
/** 取得一次完成请求的 PoW 响应头值（base64 JSON）。 */
async function createPowHeader(auth, targetPath, signal) {
	let resp;
	try {
		resp = await activeFetch(`${DS_BASE}/api/v0/chat/create_pow_challenge`, {
			method: "POST",
			headers: buildDsHeaders(auth),
			body: JSON.stringify({ target_path: targetPath }),
			signal
		});
	} catch (error) {
		throw new AdapterLlmError(`DeepSeek PoW challenge request failed: ${error?.message ?? error}`, "TRANSPORT", { cause: error });
	}
	const text = await resp.text();
	if (!resp.ok) {
		const retryAfter = parseRetryAfterMs(resp.headers.get("retry-after"));
		throw new AdapterLlmError(`DeepSeek PoW challenge failed (HTTP ${resp.status})${text ? `: ${text.slice(0, 160)}` : ""}`, httpErrorCode(resp.status, text), {
			status: resp.status,
			...retryAfter !== void 0 ? { providerRetryAfterMs: retryAfter } : {}
		});
	}
	let json;
	try {
		json = JSON.parse(text);
	} catch {
		throw new AdapterLlmError("DeepSeek PoW challenge returned non-JSON", "MALFORMED_RESPONSE", { status: resp.status });
	}
	const biz = envelopeError(json);
	if (biz) throw new AdapterLlmError(bizErrorMessage(biz.code, biz.msg), bizErrorCode(biz.code), { status: resp.status });
	const challenge = json?.data?.biz_data?.challenge;
	if (!challenge?.challenge || !challenge?.salt || !challenge?.signature) throw new AdapterLlmError("DeepSeek PoW challenge missing fields（登录态可能已过期，或被要求人机校验）", "MALFORMED_RESPONSE", { status: resp.status });
	const answer = await solvePow(challenge, await resolveWasmUrl(auth, signal));
	const payload = JSON.stringify({
		algorithm: challenge.algorithm,
		challenge: challenge.challenge,
		salt: challenge.salt,
		answer,
		signature: challenge.signature,
		target_path: targetPath
	});
	return Buffer.from(payload).toString("base64");
}
/** 上传一张图片，返回 file_id。`data` 为原始编码字节（png/jpeg/webp/gif）。 */
async function uploadImageFile(auth, input, signal) {
	const targetPath = "/api/v0/file/upload_file";
	const powHeader = await createPowHeader(auth, targetPath, signal);
	const headers = { ...buildDsHeaders(auth) };
	delete headers["content-type"];
	headers["x-ds-pow-response"] = powHeader;
	const form = new FormData();
	const bytes = input.data instanceof Uint8Array ? input.data : new Uint8Array(input.data);
	form.append("file", new Blob([bytes], { type: input.mediaType || "image/png" }), input.name || "image.png");
	let resp;
	try {
		resp = await activeFetch(`${DS_BASE}${targetPath}`, {
			method: "POST",
			headers,
			body: form,
			signal
		});
	} catch (error) {
		throw new AdapterLlmError(`DeepSeek 图片上传失败：${error?.message ?? error}`, "TRANSPORT", { cause: error });
	}
	const text = await resp.text();
	let json;
	try {
		json = JSON.parse(text);
	} catch {
		json = void 0;
	}
	if (!resp.ok) throw new AdapterLlmError(`DeepSeek 图片上传失败 (HTTP ${resp.status})${text ? `: ${text.slice(0, 160)}` : ""}`, httpErrorCode(resp.status, text), { status: resp.status });
	const biz = envelopeError(json);
	if (biz) throw new AdapterLlmError(`DeepSeek 图片上传被拒（code ${biz.code}）：${biz.msg}`, bizErrorCode(biz.code), { status: resp.status });
	const fileId = json?.data?.biz_data?.id ?? json?.data?.id;
	if (typeof fileId !== "string" || !fileId) throw new AdapterLlmError("DeepSeek 图片上传未返回 file_id", "MALFORMED_RESPONSE", { status: resp.status });
	return {
		fileId,
		...input.name ? { name: input.name } : {}
	};
}
/** 新建一个网页端聊天会话，返回 chat_session_id。 */
async function createChatSession(auth, signal) {
	let resp;
	try {
		resp = await activeFetch(`${DS_BASE}/api/v0/chat_session/create`, {
			method: "POST",
			headers: buildDsHeaders(auth),
			body: "{}",
			signal
		});
	} catch (error) {
		throw new AdapterLlmError(`DeepSeek session create failed: ${error?.message ?? error}`, "TRANSPORT", { cause: error });
	}
	const text = await resp.text();
	if (!resp.ok) {
		const retryAfter = parseRetryAfterMs(resp.headers.get("retry-after"));
		throw new AdapterLlmError(`DeepSeek session create failed (HTTP ${resp.status})${text ? `: ${text.slice(0, 160)}` : ""}`, httpErrorCode(resp.status, text), {
			status: resp.status,
			...retryAfter !== void 0 ? { providerRetryAfterMs: retryAfter } : {}
		});
	}
	let json;
	try {
		json = JSON.parse(text);
	} catch {
		throw new AdapterLlmError("DeepSeek session create returned non-JSON", "MALFORMED_RESPONSE", { status: resp.status });
	}
	const biz = envelopeError(json);
	if (biz) throw new AdapterLlmError(bizErrorMessage(biz.code, biz.msg), bizErrorCode(biz.code), { status: resp.status });
	const id = json?.data?.biz_data?.chat_session?.id || json?.data?.biz_data?.id;
	if (typeof id !== "string" || !id) throw new AdapterLlmError("DeepSeek session create missing id", "MALFORMED_RESPONSE", { status: resp.status });
	return id;
}
const DEFAULT_SESSION_CLEANUP = {
	mode: "deferred",
	delayMs: Math.round((DEFAULT_CLEANUP_DELAY_MS.min + DEFAULT_CLEANUP_DELAY_MS.max) / 2),
	batchSize: Math.round((DEFAULT_CLEANUP_BATCH.min + DEFAULT_CLEANUP_BATCH.max) / 2),
	gapMs: Math.round((DEFAULT_CLEANUP_GAP_MS.min + DEFAULT_CLEANUP_GAP_MS.max) / 2),
	batchRange: DEFAULT_CLEANUP_BATCH,
	delayRange: DEFAULT_CLEANUP_DELAY_MS,
	gapRange: DEFAULT_CLEANUP_GAP_MS
};
/**
* 单个请求里最多塞多少个会话 id。
*
* 为什么要有：队列在"清理很慢"时可能积很多（比如你离开两小时后回来，一次 flush 要删几十个）。
* 「一次请求删掉一大批」正是用户担心的事 —— 所以超过这个数就拆成多次，
* 每次之间按随机间隔停一下。
*/
const MAX_IDS_PER_REQUEST = 20;
let sessionLifecycleHook;
/** 注册生命周期钩子（宿主启动时调一次即可；传 `undefined` 取消）。 */
function setSessionLifecycleHook(hook) {
	sessionLifecycleHook = hook;
}
function emitSessionLifecycle(event) {
	try {
		sessionLifecycleHook?.(event);
	} catch {}
}
function createSessionCleaner(options = {}) {
	const policy = {
		mode: options.policy?.mode ?? DEFAULT_SESSION_CLEANUP.mode,
		delayMs: Math.max(0, Math.floor(options.policy?.delayMs ?? DEFAULT_SESSION_CLEANUP.delayMs)),
		batchSize: Math.max(1, Math.floor(options.policy?.batchSize ?? DEFAULT_SESSION_CLEANUP.batchSize)),
		gapMs: Math.max(0, Math.floor(options.policy?.gapMs ?? (options.policy?.gapRange ? DEFAULT_SESSION_CLEANUP.gapMs : 0))),
		...options.policy?.batchRange ? { batchRange: options.policy.batchRange } : {},
		...options.policy?.delayRange ? { delayRange: options.policy.delayRange } : {},
		...options.policy?.gapRange ? { gapRange: options.policy.gapRange } : {}
	};
	/** 策略切换时按模式给默认延迟/批量（immediate 用老参数）。 */
	function applyModeDefaults() {
		if (policy.mode === "immediate") {
			policy.delayMs = 1500;
			policy.batchSize = 1;
		} else if (policy.mode === "deferred" && policy.batchSize <= 1) {
			policy.delayMs = policy.delayRange ? pickInt(policy.delayRange) : DEFAULT_SESSION_CLEANUP.delayMs;
			policy.batchSize = policy.batchRange ? pickInt(policy.batchRange) : DEFAULT_SESSION_CLEANUP.batchSize;
		}
	}
	const doFetch = options.fetchImpl ?? fetch;
	const setT = options.setTimeoutImpl ?? ((fn, ms) => setTimeout(fn, ms));
	const clearT = options.clearTimeoutImpl ?? ((t) => clearTimeout(t));
	const logger = options.logger;
	let queue = [];
	let timer;
	/** 只手动清理（链式投喂下由宿主打开）：见 `setManualOnly` 的说明。 */
	let manualOnly = options.manualOnly === true;
	/** 探测到服务端不接受批量删除后置位 —— 之后一律逐个删，不再浪费请求。 */
	let batchUnsupported = false;
	const random = options.randomImpl ?? Math.random;
	/** 在 [min, max] 里取整数（闭区间）。random 可注入，单测因此可重复。 */
	function pickInt(range) {
		const lo = Math.min(range.min, range.max);
		const hi = Math.max(range.min, range.max);
		if (hi <= lo) return lo;
		return Math.min(hi, lo + Math.floor(random() * (hi - lo + 1)));
	}
	/**
	* 新的一轮清理开始（队列由空变非空）时重新抽：这一轮攒几个、最多等多久。
	*
	* 为什么按"轮"抽而不是每次都抽：阈值与等待时间要在一轮里保持稳定，
	* 否则"攒够 6~10 个"会退化成"好像随时都在触发"。每轮换一组，既有方差又不失节奏。
	*/
	function rollCycle() {
		if (policy.mode !== "deferred") return;
		if (policy.batchRange) policy.batchSize = Math.max(1, pickInt(policy.batchRange));
		if (policy.delayRange) policy.delayMs = Math.max(0, pickInt(policy.delayRange));
	}
	/** 每次要发一个删除请求之前抽一次间隔（顺带记下当前值，供设置页显示）。 */
	function rollGap() {
		policy.gapMs = policy.gapRange ? Math.max(0, pickInt(policy.gapRange)) : Math.max(0, policy.gapMs);
		return policy.gapMs;
	}
	/** 用注入的定时器睡一会儿（单测里就是"等假表被触发"）。 */
	function sleep(ms) {
		if (!(ms > 0)) return Promise.resolve();
		return new Promise((resolve) => {
			setT(() => resolve(), ms)?.unref?.();
		});
	}
	/** 装一次「到点清理」的表（已经装了就不动）。 */
	function armTimer() {
		if (timer !== void 0) return;
		if (policy.mode === "keep") return;
		if (manualOnly) return;
		timer = setT(() => {
			flush();
		}, Math.max(0, policy.delayMs));
		timer?.unref?.();
	}
	/**
	* 服务端"看起来接受了"：HTTP ok 且响应体里没有业务错误信封。
	*
	* 网页端会在 HTTP 200 上裹一层 `{code, msg, data:{biz_code,biz_msg}}` ——
	* 只看 `resp.ok` 会把"其实没删掉"当成成功（F07 踩过这个坑）。
	*/
	/**
	* 批量删除的响应该怎么定性（0.1.82）。
	*
	* 三态而不是两态，因为"失败"里混着两类完全不同的东西：
	*  · `unsupported` —— 服务端**听懂了但拒绝**（4xx，或 HTTP 200 里裹业务错误信封，F07 形态）
	*    ⇒ 可以永久关掉批量，之后逐个删；
	*  · `transient` —— 5xx / 429 / 网关 HTML（非 JSON 正文）⇒ **瞬时**问题，
	*    据此永久关掉批量就会让此后每批退化成 N 个请求（自己把请求密度抬上去）。
	*/
	async function classifyDeleteResp(resp) {
		if (!resp.ok) return resp.status >= 500 || resp.status === 429 ? "transient" : "unsupported";
		const text = await resp.text().catch(() => "");
		try {
			const json = text ? JSON.parse(text) : void 0;
			if (json && envelopeError(json)) return "unsupported";
			return "ok";
		} catch {
			return "transient";
		}
	}
	async function respLooksOk(resp) {
		let ok = resp.ok;
		if (ok) {
			const text = await resp.text().catch(() => "");
			try {
				const json = text ? JSON.parse(text) : void 0;
				if (json && envelopeError(json)) ok = false;
			} catch {
				ok = false;
			}
		}
		return ok;
	}
	/**
	* 删一个，返回**是否确认删掉** —— 删除回执要用来摘掉"欠删除"日志里的记录
	* （见 session-journal.ts：只有确认删掉才移记录，否则下次启动还来补删）。
	*/
	async function deleteOne(auth, sessionId) {
		try {
			return await respLooksOk(await doFetch(`${DS_BASE}/api/v0/chat_session/delete`, {
				method: "POST",
				headers: buildDsHeaders(auth),
				body: JSON.stringify({ chat_session_id: sessionId }),
				signal: AbortSignal.timeout(1e4)
			}));
		} catch {
			return false;
		}
	}
	/**
	* 删一批：优先一个请求批量删；服务端不接受则**逐个删**。
	*
	* 逐个删时两个请求之间会停一个随机间隔 —— 原来这里是**连发**（一批 20 个就是 20 个连续请求），
	* 那是最像脚本的部分。
	*/
	async function deleteChunk(batch) {
		if (batch.length === 0) return;
		const firstToken = batch[0].auth?.token;
		const sameAccount = batch.every((item) => item.auth?.token === firstToken);
		if (batch.length > 1 && !batchUnsupported && sameAccount) try {
			const resp = await doFetch(`${DS_BASE}/api/v0/chat_session/delete`, {
				method: "POST",
				headers: buildDsHeaders(batch[0].auth),
				body: JSON.stringify({ chat_session_ids: batch.map((b) => b.sessionId) }),
				signal: AbortSignal.timeout(15e3)
			});
			const verdict = await classifyDeleteResp(resp);
			if (verdict === "ok") {
				for (const item of batch) emitSessionLifecycle({
					kind: "deleted",
					sessionId: item.sessionId
				});
				logger?.debug?.(`deepseek-web: 已批量清理 ${batch.length} 个临时会话（只用了 1 个请求）`);
				return;
			}
			if (verdict === "unsupported") {
				batchUnsupported = true;
				logger?.debug?.("deepseek-web: 服务端不接受批量删除会话，之后改为逐个删除");
			} else logger?.debug?.(`deepseek-web: 批量删除本次失败（HTTP ${resp.status}），按瞬时问题处理，下次仍试批量`);
		} catch {}
		for (let i = 0; i < batch.length; i += 1) {
			if (i > 0) await sleep(rollGap());
			if (await deleteOne(batch[i].auth, batch[i].sessionId)) emitSessionLifecycle({
				kind: "deleted",
				sessionId: batch[i].sessionId
			});
		}
		logger?.debug?.(`deepseek-web: 已清理 ${batch.length} 个临时会话`);
	}
	/** 真正干活的清理。分片：队列积很多时也不一口气删完（见 MAX_IDS_PER_REQUEST 的说明）。 */
	async function doFlush() {
		if (timer !== void 0) {
			clearT(timer);
			timer = void 0;
		}
		const batch = queue;
		queue = [];
		try {
			if (batch.length === 0) return;
			for (let i = 0; i < batch.length; i += MAX_IDS_PER_REQUEST) {
				if (i > 0) await sleep(rollGap());
				await deleteChunk(batch.slice(i, i + MAX_IDS_PER_REQUEST));
			}
		} catch (error) {
			logger?.debug?.(`deepseek-web: 会话清理出错（已忽略）：${error?.message ?? error}`);
		} finally {
			if (queue.length > 0) armTimer();
		}
	}
	/**
	* 立即清理队列。
	*
	* **串行化**：上一次还没删完时，这一次排在它后面等 —— 否则两轮 flush 的删除请求会交错发出，
	* 正是我们要避免的"连发"。排队的 flush 轮到自己时才取队列，所以能带上期间新攒的会话。
	*/
	let chain = Promise.resolve();
	function flush() {
		chain = chain.then(doFlush, doFlush);
		return chain;
	}
	function schedule(auth, sessionId) {
		if (policy.mode === "keep") return;
		if (queue.length === 0) rollCycle();
		queue.push({
			auth,
			sessionId
		});
		emitSessionLifecycle({
			kind: "queued",
			auth,
			sessionId
		});
		if (policy.mode === "deferred" && queue.length >= policy.batchSize) {
			flush();
			return;
		}
		armTimer();
	}
	/**
	* 放弃待删队列 —— 只是**不删了**，绝不去删。
	*
	* 🔴 2026-10-01 实测 bug（用户报「我明明设了不删，会话还是被删了」）：
	* 旧实现在 `configure()` 里对 `mode === 'keep'` 调用的是 `flush()`，而 `flush()`
	* 是**真的发 DELETE**（`doFlush` → `deleteChunk`）。
	* 于是"用户点『不删』"这个动作，反而**立刻触发了一次批量删除** —— 语义完全相反。
	*
	* 另外必须逐条发 `abandoned`：journal 里这几条是"欠一次删除"的账，
	* 不销账的话，下次启动只要清理模式不是 keep，补扫就会把它们删掉。
	*/
	function abandonQueue() {
		if (timer !== void 0) {
			clearT(timer);
			timer = void 0;
		}
		const dropped = queue;
		queue = [];
		for (const item of dropped) emitSessionLifecycle({
			kind: "abandoned",
			sessionId: item.sessionId
		});
	}
	/**
	* 立刻丢掉**一个我们自己的脚手架会话**（内部请求用的那个），**不受清理策略影响**。
	*
	* 为什么要单独一条路：`keep`（用户选的「不删」）与 `manualOnly`（链式模式下攒着等手动清）
	* 都让 `schedule()` 变成空操作 —— 那对**用户的对话**是对的，对**我们自己建的会话**是错的。
	* 内部请求（`session-title` / 压缩之类）必须有一条会话才能调 completion，而那条会话
	* 既不是用户建的、用户也不需要它 —— 留在网页端就是**凭空多出来的一个会话**。
	*
	* 🔴 2026-10-02 用户现场：「刚在 dsh 中新建一个窗口聊天，就发了一句话，网页版直接俩窗口」。
	* `feed-decisions.jsonl` 里对上了：12:55:54 `new-session`（对话，`04c63135`）＋
	* 12:56:00 `no-parts`（内部请求，`de6a8d4f`）—— 后者正是网页端多出来的那一个，
	* 而且它**连 ledger 都没有**（keep 模式下 `schedule()` 直接 return，从没安排过删除）。
	*
	* ⚠️ 只删**这一个**，**不去 drain 队列**：`manualOnly` 下队列里攒的是用户的会话，
	* 借这次机会顺手把它们删掉，就变成"用户没点按钮却被删了"（0.6.1x 修过的那个 bug）。
	* ⚠️ 仍然受 `deleteWebSessions === false`（总闸）约束 —— 那个开关的语义是"一个都不许删"，
	* 接线在 adapter.ts。所以**关掉总闸时这类会话仍会留在网页端**，这是已知代价。
	*/
	function discard(auth, sessionId) {
		const p = deleteChunk([{
			auth,
			sessionId
		}]);
		const trace = (outcome, detail) => {
			try {
				const dir = join(webLoginDir(), "diagnostics");
				mkdirSync(dir, {
					recursive: true,
					mode: 448
				});
				const file = join(dir, "scaffolding-discards.jsonl");
				const line = JSON.stringify({
					at: (/* @__PURE__ */ new Date()).toISOString(),
					session: sessionId.slice(0, 8),
					outcome,
					detail
				}) + "\n";
				let size = 0;
				try {
					size = statSync(file).size;
				} catch {}
				if (size + Buffer.byteLength(line) > 4e6) return;
				appendFileSync(file, line, {
					encoding: "utf8",
					mode: 384
				});
			} catch {}
		};
		return p.then(() => trace("sent"), (err) => trace("failed", String(err?.message ?? err).slice(0, 120)));
	}
	function configure(next) {
		const modeChanged = next.mode !== void 0 && next.mode !== policy.mode;
		if (next.mode !== void 0) policy.mode = next.mode;
		if (next.delayMs !== void 0) policy.delayMs = Math.max(0, Math.floor(next.delayMs));
		if (next.batchSize !== void 0) policy.batchSize = Math.max(1, Math.floor(next.batchSize));
		if (next.gapMs !== void 0) policy.gapMs = Math.max(0, Math.floor(next.gapMs));
		for (const key of [
			"batchRange",
			"delayRange",
			"gapRange"
		]) {
			const value = next[key];
			if (value && Number.isFinite(value.min) && Number.isFinite(value.max)) policy[key] = {
				min: Math.floor(Math.min(value.min, value.max)),
				max: Math.floor(Math.max(value.min, value.max))
			};
		}
		if (modeChanged) applyModeDefaults();
		if (policy.mode === "keep") abandonQueue();
		logger?.info?.(`deepseek-web: 会话清理策略已更新 —— ${policy.mode}` + (policy.mode === "deferred" ? `（攒 ${policy.batchSize} 个或 ${Math.round(policy.delayMs / 1e3)}s 后清理` + (policy.gapRange ? `；批量删除不受支持时逐个删，间隔 ${policy.gapMs}ms` : "") + "）" : ""));
		return { ...policy };
	}
	return {
		schedule,
		discard,
		flush,
		pendingCount: () => queue.length,
		policy: () => ({ ...policy }),
		configure,
		setManualOnly: (value) => {
			manualOnly = value === true;
			if (manualOnly && timer !== void 0) {
				clearT(timer);
				timer = void 0;
			}
			if (!manualOnly) armTimer();
		}
	};
}
/** 默认清理器（immediate 语义，兼容旧调用方）。 */
const defaultCleaner = createSessionCleaner({ policy: {
	mode: "immediate",
	delayMs: 1500,
	batchSize: 1
} });
function scheduleDeleteSession(auth, sessionId) {
	defaultCleaner.schedule(auth, sessionId);
}
/**
* 丢掉一个**脚手架会话**（内部请求用的那个）—— 没有注入清理器时的兜底路径。
* 语义与 `SessionCleaner.discard` 完全一致（不受 keep 影响）。
*/
function discardSession(auth, sessionId) {
	defaultCleaner.discard(auth, sessionId);
}
/**
* 「立即清理」用：把**当前在用的**网页端会话连同投喂链一起退掉，返回被退的会话 id。
*
* 为什么要有它：链式模式下不自动清理（会话就是链的载体），但用户总得有个"我现在就要
* 把网页端清干净"的动作 —— 那就是面板上那颗按钮。退掉之后下一轮会新建一个干净会话、
* 重新当链首（全量发一次），从用户视角就是"上下文从这里重新开始"。
*
* 只**退**不**删**：删除交给清理器（`flush()`）去做，这样"删"这条路仍然只有一个出口，
* 也便于失败重试与落盘台账。
*/
function clearLiveSession() {
	const ids = [...reuseSlots.values()].map((slot) => slot.sessionId);
	for (const id of ids) retireSession(id);
	return ids;
}
/** 验证登录态：优先 users/current，端点不存在时退回 PoW challenge 探活。 */
/**
* 从 `users/current` 的 user 对象里挑一个**能看的账号标识**。
*
* 两个必须记住的坑（都是实测踩出来的，2026-09-12）：
*
*  1. **不能用 `??` 串起来。** 接口对"没设邮箱"的账号会返回 `email: ""`，
*     而空字符串**不是** nullish —— `"" ?? x` 的结果就是 `""`，整条回退链当场被它挡住，
*     display 永远是空，界面只好退回去显示内部 id（`acc_cd8e05ec`）。
*     所以必须按"**有内容**"取，跳过 undefined / null / 空白。
*
*  2. **字段名要和响应对齐。** 手机号是 `mobile_number`（不是 `mobile`），
*     而且服务端返回的**已经是脱敏形态**（如 `183******78`），可以直接展示。
*
* 实测响应形状（只列相关字段）：
*   { id, token, email: "", mobile_number: "183******78", area_code: "+86", chat: {...} }
*/
function pickUserDisplay(user) {
	const candidates = [
		user?.email,
		user?.mobile_number,
		user?.mobile,
		user?.phone,
		user?.username,
		user?.nickname,
		user?.name
	];
	for (const value of candidates) {
		if (value === void 0 || value === null) continue;
		const text = String(value).trim();
		if (text) return text;
	}
	return "";
}
/**
* 判定 `users/current` 的响应体**形状**是否可信。
*
* ⚠️ F09（2026-09-12 审计）：旧代码在 `resp.json()` 抛错时把 json 置为 undefined，
* 而 `envelopeError(undefined)` 返回 undefined，于是径直走到 `ok: true`，
* 返回一个**空壳的 user({})**。也就是说：反爬页 / WAF 拦截页 / 空响应
* —— 它们同样是 HTTP 200 —— 会被当成"验证通过"。
*
* 后果很实际：探活显示"通过"、账号看起来正常，
* 0.1.31 加的「需要重新登录」按钮就永远不会触发；什么都没确认到，却说成功。
* 只读零额度请求偶发失败的代价只是一次重试，远比"误报成功"划算。
*
* 抽成纯函数是为了能单测（validateAuth 要发网络请求，测不了这条分支）。
*/
/**
* 校验 `users/current` 的信封。**必须能辨认出一个用户身份**才算成功。
*
* 2026-09-13 第二轮审计 N09：旧实现只拒绝"不是对象"和"data、code 都缺"，
* 于是 `{code:0}`、`{data:null}`、`{code:"401",data:null}` 这类空壳/错型信封全部被判成功 ——
* 而 `validateAuth` 之后又会回落空对象，导致"校验成功"与"拿到有效身份"脱节。
* 现在：业务码必须是数值、data 必须是对象、且里面要能找到一个可辨认的用户字段。
*/
function classifyAuthEnvelope(json) {
	const fail = (error) => ({
		ok: false,
		error
	});
	if (!json || typeof json !== "object" || Array.isArray(json)) return fail("users/current 响应不是 JSON 对象（可能是反爬页面或网关拦截）");
	const obj = json;
	if (typeof obj.code !== "number") return fail("users/current 缺少数值业务码（形状不符）");
	const bizError = envelopeError(obj);
	if (bizError) return fail(bizError.msg);
	if (obj.code !== 0 || !obj.data || typeof obj.data !== "object" || Array.isArray(obj.data)) return fail("users/current 缺少用户数据（形状不符）");
	if (obj.data.biz_code !== void 0 && typeof obj.data.biz_code !== "number") return fail("users/current 内层业务码无效");
	const payload = obj.data.biz_data ?? obj.data;
	const user = payload?.user ?? payload;
	if (!user || typeof user !== "object" || Array.isArray(user)) return fail("users/current 用户形状无效");
	const hasId = typeof user.id === "string" && user.id.trim().length > 0 || typeof user.id === "number" && Number.isFinite(user.id);
	const named = [
		"email",
		"mobile_number",
		"mobile",
		"phone",
		"username",
		"nickname",
		"name"
	].some((k) => typeof user[k] === "string" && user[k].trim());
	return hasId || named ? { ok: true } : fail("users/current 缺少可辨认的用户身份");
}
async function validateAuth(auth, signal) {
	try {
		const resp = await activeFetch(`${DS_BASE}/api/v0/users/current`, {
			headers: buildDsHeaders(auth),
			signal
		});
		if (resp.ok) {
			let json;
			try {
				json = await resp.json();
			} catch {
				json = void 0;
			}
			const verdict = classifyAuthEnvelope(json);
			if (verdict.ok === false) return {
				...verdict,
				errorKind: checkErrorKind(verdict.error)
			};
			const payload = json?.data?.biz_data ?? json?.data;
			const user = payload?.user ?? payload ?? {};
			const display = pickUserDisplay(user);
			const chat = payload?.chat;
			const untilRaw = chat?.mute_until ?? payload?.mute_until;
			const untilSec = typeof untilRaw === "number" ? untilRaw : Number(untilRaw);
			const untilMs = Number.isFinite(untilSec) && untilSec > 0 ? Math.round(untilSec * 1e3) : void 0;
			return {
				ok: true,
				...chat && typeof chat.is_muted === "boolean" ? { limit: {
					muted: chat.is_muted === true,
					...untilMs ? { untilMs } : {}
				} } : {},
				user: {
					...user?.id !== void 0 ? { id: String(user.id) } : {},
					...display ? { display } : {}
				}
			};
		}
		if (resp.status === 404) {
			await createPowHeader(auth, "/api/v0/chat/completion", signal);
			return { ok: true };
		}
		const text = await resp.text().catch(() => "");
		const code = httpErrorCode(resp.status, text);
		return {
			ok: false,
			error: `users/current HTTP ${resp.status}${code === "AUTH" ? "：凭证无效" : code === "ACCESS_DENIED" ? "：访问受限" : ""}`,
			errorKind: code === "AUTH" ? "auth" : code === "ACCESS_DENIED" ? "restricted" : "transport"
		};
	} catch (error) {
		const message = describeError(error);
		return {
			ok: false,
			error: message,
			errorKind: checkErrorKind(message)
		};
	}
}
function isReasoningType(type) {
	const t = type.toUpperCase();
	return t === "THINK" || t === "REASONING" || t === "THINKING";
}
/** 把字节流切成行（SSE 帧以 \n 分隔）。 */
async function* iterateLines(body) {
	const decoder = new TextDecoder();
	let buffer = "";
	const drain = function* () {
		let idx;
		while ((idx = buffer.indexOf("\n")) !== -1) {
			yield buffer.slice(0, idx).replace(/\r$/, "");
			buffer = buffer.slice(idx + 1);
		}
	};
	if (typeof body?.getReader === "function") {
		const reader = body.getReader();
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				yield* drain();
			}
		} finally {
			try {
				reader.releaseLock?.();
			} catch {}
		}
	} else if (body?.[Symbol.asyncIterator]) for await (const chunk of body) {
		buffer += decoder.decode(chunk, { stream: true });
		yield* drain();
	}
	if (buffer.length > 0) yield buffer.replace(/\r$/, "");
}
/** F28：思考的标准包装标签。孤儿兜底用（见 finish 里的判据）。 */
const THINKING_WRAPPER_RE = /<\s*\/?\s*(analysis|summary|thinking|scratchpad|thought)\b/i;
/**
* F28 取证开关：把原始 SSE 逐行落盘，给「孤儿思考归正文」这类通道错位定论用。
* 默认关；设环境变量 `DSH_WEB_LOGIN_DUMP_SSE=1` 开启（需重启 DSH 生效）。
* 文件写到 `~/.dsh/deepseek-web/frames/<时间戳>-<序号>.sse`，逐行 append ——
* 就算进程被强杀，已收到的帧也在盘上（F24 的教训：别用构造帧当证据，要抓真实帧）。
*/
function dumpSinkPath() {
	if (process.env.DSH_WEB_LOGIN_DUMP_SSE !== "1") return null;
	try {
		const dir = join(resolveDshHome(), "deepseek-web", "frames");
		mkdirSync(dir, { recursive: true });
		const stamp = (/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-");
		return join(dir, `${stamp}-${Math.random().toString(36).slice(2, 8)}.sse`);
	} catch {
		return null;
	}
}
function createSseState(options = {}) {
	const fragments = [];
	/** fragments 派生文本（仅用于快照对账候选）。 */
	let fragmentsText = "";
	let fragmentsThinking = "";
	/** 直连格式的派生文本（仅用于快照对账候选）。 */
	let directText = "";
	let directThinking = "";
	/** 已发射的规范流（只增不减）。 */
	let outText = "";
	let outThinking = "";
	let divergences = 0;
	let sink = null;
	/**
	* F25：通道未知的暂存文本。只在「请求开了思考、但还没出现任何 fragment」时使用
	* —— 正常流不会走到这里（首帧快照就带着 THINK fragment）。
	*/
	let orphanBuffer = "";
	const thinkingEnabled = options.thinkingEnabled === true;
	let pendingFinish;
	let sawData = false;
	/** 服务端上报的本消息 token 总量（见 WebStreamEvent 的 totalTokens 说明）。 */
	let totalTokens;
	const emit = (out, kind, delta) => {
		if (!delta) return;
		if (kind === "text") outText += delta;
		else outThinking += delta;
		out.push({
			kind,
			text: delta
		});
	};
	const emitText = (out, delta) => emit(out, "text", delta);
	const emitThinking = (out, delta) => emit(out, "thinking", delta);
	/**
	* F25：把暂存文本按**刚出现的 fragment 类型**归属并发射。
	*
	* 真实帧（2026-09-14 抓，4 轮同构）显示两条规律：
	*   1. 思考的 fragment 由**首帧快照**建立；正文的 fragment 由 `response/fragments`
	*      的 APPEND 建立（`fragments+1 [RESPONSE]`）；
	*   2. 第一个 RESPONSE fragment 出现之前，流上的内容**全是思考**。
	*
	* 所以无论先到的是 THINK 还是 RESPONSE fragment，暂存的那段都应归思考 ——
	* 正文不会"先于自己的 fragment"出现在流上。这样即使快照整帧丢失，
	* 思考仍会回到思考通道，而不是被当成正文顶到用户脸上。
	*/
	const settleOrphans = (out, firstType) => {
		if (!orphanBuffer) return;
		const text = orphanBuffer;
		orphanBuffer = "";
		if (!isReasoningType(firstType)) {}
		directThinking += text;
		emitThinking(out, text);
	};
	/** 快照对账：只在候选是严格延伸时补差；过期/分歧忽略（宁可漏一次快照，也不吐乱码或丢字）。 */
	const reconcile = (out, kind, candidate) => {
		const current = kind === "text" ? outText : outThinking;
		if (!candidate || candidate === current) return;
		if (candidate.startsWith(current)) {
			emit(out, kind, candidate.slice(current.length));
			return;
		}
		if (current.startsWith(candidate)) return;
		divergences += 1;
	};
	/** 重建 fragments 派生文本（快照覆盖时用）。 */
	const rebuildFragmentText = () => {
		fragmentsText = "";
		fragmentsThinking = "";
		for (const fragment of fragments) if (isReasoningType(fragment.type)) fragmentsThinking += fragment.content;
		else fragmentsText += fragment.content;
	};
	/** 快照：整表替换 + 对账（不直接发射）。 */
	const replaceFragments = (list, out) => {
		fragments.length = 0;
		for (const f of list) if (f && typeof f === "object" && typeof f.content === "string") fragments.push({
			type: String(f.type ?? "RESPONSE"),
			content: f.content,
			emitted: 0
		});
		rebuildFragmentText();
		sink = fragments.length > 0 ? "fragments" : null;
		if (fragments.length > 0) settleOrphans(out, fragments[0].type);
	};
	/** 增量：追加 fragment（其 content 属于新内容 → 直接发射）。 */
	const appendFragments = (incoming, out) => {
		const list = Array.isArray(incoming) ? incoming : incoming !== void 0 ? [incoming] : [];
		let settled = false;
		for (const f of list) {
			if (!f || typeof f !== "object" || typeof f.content !== "string") continue;
			const fragment = {
				type: String(f.type ?? "RESPONSE"),
				content: f.content,
				emitted: 0
			};
			if (!settled) {
				settled = true;
				settleOrphans(out, fragment.type);
			}
			fragments.push(fragment);
			if (isReasoningType(fragment.type)) {
				fragmentsThinking += fragment.content;
				emitThinking(out, fragment.content);
			} else {
				fragmentsText += fragment.content;
				emitText(out, fragment.content);
			}
		}
		if (!(fragments.length === 0 && (sink === "thinking" || sink === "content"))) sink = fragments.length > 0 ? "fragments" : null;
	};
	/** 增量：续写最后一个 fragment。 */
	const appendToLastFragment = (text, out) => {
		const fragment = fragments[fragments.length - 1];
		if (!fragment) {
			if (sink === "thinking") {
				directThinking += text;
				emitThinking(out, text);
				return;
			}
			if (sink === "content") {
				directText += text;
				emitText(out, text);
				return;
			}
			if (thinkingEnabled) {
				orphanBuffer += text;
				return;
			}
			directText += text;
			emitText(out, text);
			return;
		}
		fragment.content += text;
		if (isReasoningType(fragment.type)) {
			fragmentsThinking += text;
			emitThinking(out, text);
		} else {
			fragmentsText += text;
			emitText(out, text);
		}
	};
	/** 增量：裸续段按当前 sink 归属。 */
	const appendSink = (text, out) => {
		if (sink === "thinking") {
			directThinking += text;
			emitThinking(out, text);
		} else if (sink === "content") {
			directText += text;
			emitText(out, text);
		} else if (sink === "fragments") appendToLastFragment(text, out);
		else {
			directText += text;
			emitText(out, text);
		}
	};
	return {
		/** 负载处理（增量直接发射；快照只对账）。 */
		handlePayload(d, eventName) {
			const out = [];
			sawData = true;
			if (d && typeof d === "object" && typeof d.response_message_id === "number") options.onResponseMessageId?.(d.response_message_id);
			if (d && typeof d === "object" && d.v && typeof d.v === "object" && d.v.response && typeof d.v.response === "object") {
				const response = d.v.response;
				if (Array.isArray(response.fragments)) {
					replaceFragments(response.fragments, out);
					if (fragments.length > 0) {
						reconcile(out, "thinking", fragmentsThinking);
						reconcile(out, "text", fragmentsText);
					}
				}
				if (typeof response.content === "string") {
					directText = response.content;
					sink = "content";
					if (fragments.length === 0) reconcile(out, "text", directText);
				}
				if (response.finish_reason !== void 0 && response.finish_reason !== null) pendingFinish = String(response.finish_reason);
				return out;
			}
			if (d && typeof d === "object" && d.type === "error") {
				const message = typeof d.content === "string" ? d.content : typeof d.message === "string" ? d.message : "model error";
				const event = {
					kind: "error",
					message,
					...d.finish_reason !== void 0 ? { raw: String(d.finish_reason) } : {}
				};
				if (isBusyGenerating(message)) {
					event.code = "RATE_LIMIT";
					event.retryAfterMs = 5e3;
					event.rateLimitKind = "concurrent";
				} else if (isThrottled(message)) {
					event.code = "RATE_LIMIT";
					event.retryAfterMs = throttleRetryAfterMs(options.canFailover);
					event.rateLimitKind = "throttled";
				}
				out.push(event);
				return out;
			}
			if (eventName === "toast") {
				const message = d && typeof d === "object" ? d.content ?? d.message ?? JSON.stringify(d) : String(d);
				const full = `DeepSeek toast: ${String(message).slice(0, 200)}`;
				const event = {
					kind: "error",
					message: full
				};
				if (isBusyGenerating(full)) {
					event.code = "RATE_LIMIT";
					event.retryAfterMs = 5e3;
					event.rateLimitKind = "concurrent";
				} else if (isThrottled(full)) {
					event.code = "RATE_LIMIT";
					event.retryAfterMs = throttleRetryAfterMs(options.canFailover);
					event.rateLimitKind = "throttled";
				}
				out.push(event);
				return out;
			}
			if (eventName === "title") return out;
			if (d && typeof d === "object" && d.finish_reason !== void 0 && d.finish_reason !== null) {
				pendingFinish = String(d.finish_reason);
				return out;
			}
			const path = d?.p;
			const value = d?.v;
			if (typeof path === "string") switch (path) {
				case "response/fragments":
					appendFragments(value, out);
					return out;
				case "response/fragments/-1/content":
					if (typeof value === "string") {
						appendToLastFragment(value, out);
						if (!(fragments.length === 0 && (sink === "thinking" || sink === "content"))) sink = "fragments";
					}
					return out;
				case "response/fragments/-1/elapsed_secs":
					if (typeof value === "number" && value > 0) settleOrphans(out, "THINK");
					return out;
				case "response/thinking_content":
					if (typeof value === "string") {
						directThinking += value;
						emitThinking(out, value);
						sink = "thinking";
					}
					return out;
				case "response/content":
					if (typeof value === "string") {
						directText += value;
						emitText(out, value);
						sink = "content";
					}
					return out;
				case "response/finish_reason":
					if (typeof value === "string") pendingFinish = value;
					return out;
				case "accumulated_token_usage":
					if (typeof value === "number" && Number.isFinite(value)) totalTokens = value;
					return out;
				case "response/status":
					if (typeof value === "string") {
						out.push({
							kind: "status",
							value
						});
						if (value === "FINISHED") pendingFinish = pendingFinish ?? "FINISHED";
					}
					return out;
				case "response":
					if (Array.isArray(value)) for (const op of value) {
						if (op && typeof op === "object" && op.p === "fragments" && op.o === "APPEND" && op.v !== void 0) appendFragments(op.v, out);
						if (op && typeof op === "object" && op.p === "accumulated_token_usage") {
							if (typeof op.v === "number" && Number.isFinite(op.v)) totalTokens = op.v;
						}
					}
					return out;
				default: return out;
			}
			if (typeof value === "string" && value.length > 0) appendSink(value, out);
			return out;
		},
		/** 对外入口（负载已直接发射增量，这里只做兜底对账）。 */
		handle(d, eventName) {
			return this.handlePayload(d, eventName);
		},
		/** 流结束：产出 finish（若确实收到过数据）。 */
		finish() {
			const out = [];
			if (sawData && orphanBuffer) {
				const text = orphanBuffer;
				orphanBuffer = "";
				if (thinkingEnabled && THINKING_WRAPPER_RE.test(text)) {
					directThinking += text;
					emitThinking(out, text);
				} else {
					directText += text;
					emitText(out, text);
				}
			}
			if (!sawData) return out;
			out.push({
				kind: "finish",
				reason: pendingFinish,
				...totalTokens !== void 0 ? { totalTokens } : {}
			});
			return out;
		},
		/** 诊断：已发射正文/思考长度与快照分歧次数（单测与排查用）。 */
		stats() {
			return {
				text: outText,
				thinking: outThinking,
				divergences,
				...orphanBuffer ? { orphanLen: orphanBuffer.length } : {},
				...totalTokens !== void 0 ? { totalTokens } : {}
			};
		}
	};
}
/** 解析 /chat/completion 的 SSE 字节流，产出增量文本/思考事件。 */
async function* parseWebSse(body, options) {
	const state = createSseState(options);
	let eventName = "";
	/**
	* F13（2026-09-12 审计）：SSE 规范允许一个事件里出现**多个** `data:` 行，
	* 收齐后要用 `\n` 拼接再整体解析。旧实现逐行 `JSON.parse`，一旦服务端把一个
	* JSON 拆到多行（或 payload 里本身含换行），每行都解析失败 → 被
	* `catch { continue }` 静默丢弃，表现为「流突然断了/少了一段」且无任何报错。
	*/
	let dataLines = [];
	const flushData = () => {
		if (dataLines.length === 0) return {
			events: [],
			done: false
		};
		const data = dataLines.join("\n").trim();
		dataLines = [];
		if (data.length === 0) return {
			events: [],
			done: false
		};
		if (data === "[DONE]") return {
			events: Array.from(state.finish()),
			done: true
		};
		let parsed;
		try {
			parsed = JSON.parse(data);
		} catch {
			return {
				events: [],
				done: false
			};
		}
		return {
			events: Array.from(state.handle(parsed, eventName)),
			done: false
		};
	};
	const dumpPath = dumpSinkPath();
	for await (const line of iterateLines(body)) {
		if (dumpPath) try {
			appendFileSync(dumpPath, line + "\n");
		} catch {}
		if (line.length === 0) {
			const flushed = flushData();
			for (const event of flushed.events) yield event;
			if (flushed.done) return;
			eventName = "";
			continue;
		}
		if (line.startsWith(":")) continue;
		if (line.startsWith("event:")) {
			const flushed = flushData();
			for (const event of flushed.events) yield event;
			if (flushed.done) return;
			eventName = line.slice(6).trim();
			continue;
		}
		if (line.startsWith("data:")) {
			dataLines.push(line.slice(5).trim());
			continue;
		}
	}
	const tail = flushData();
	for (const event of tail.events) yield event;
	if (tail.done) return;
	for (const event of state.finish()) yield event;
}
const reuseSlots = /* @__PURE__ */ new Map();
/** 槽/链的归属键：账号 + DSH 会话 id。 */
function slotKeyFor(auth, dshSessionId) {
	const sid = typeof dshSessionId === "string" && dshSessionId.trim() ? dshSessionId.trim() : "(unknown)";
	return `${accountKey(auth)}|${sid}`;
}
/**
* 这一次请求该落在哪个槽上。
*
* 🔴 **内部请求不占用对话的槽**（2026-10-01 用户截图实锤）。
*
* `session-title`（以及压缩之类的内部请求）**不带结构化 promptParts**，但它们和对话
* 共用同一个 DSH sessionId。于是新开一个窗口、只发一句"在？"的时序是：
*
*   ① `session-title` 先到 → 建会话 → 发一条**根消息**（那段 `Create a concise title…`）
*   ② 用户的真实消息随后到 → **复用**这个会话 → 但内部请求不传 parts、没有链
*      ⇒ `decideFeed` 只能 `detach('no-chain')` ⇒ **又是根消息**
*
* 服务端把这两条看成**同一条用户消息的两个版本** ⇒ 网页端显示「修改」+ `2 / 2`，
* 而且标题 prompt 直接暴露在用户的对话里。
*
* 分开之后：对话槽里的第一条消息**永远**是这个窗口真正发出的那一条，根消息只有一条。
* 代价是内部请求自己占一个（按账号共享的）会话，它不出现在对话里。
*/
function requestSlotKey(auth, params) {
	return params.promptParts ? slotKeyFor(auth, params.dshSessionId) : `internal|${accountKey(auth)}`;
}
/**
* 链式投喂的链状态（2026-09-14）。0.6.12 起**按 DSH 会话分开**（与复用槽同一把键）：
* 每条链只跟随它自己那个网页端会话的复用；会话轮换、切号、请求失败/取消、流被污染，
* 都会让**那一条**作废 —— 下一轮自动退回全量重发。
* 判定逻辑在 context-feed.ts（纯函数），这里只负责"喂进去 + 按结果记下来"。
*/
const contextChains = /* @__PURE__ */ new Map();
/** 最近用过的链归属键 —— 面板只展示"当前那条"，用它定位。 */
let lastChainKey;
const PERSIST_FILE = "resume-state.json";
/** 链条目可能很长（含整份对话），落盘前截断以免单文件失控。 */
const PERSIST_MAX_ENTRIES = 400;
/** 超过这个字节数就不再写（避免一个巨型文件反复重写）。 */
const PERSIST_MAX_BYTES = 4194304;
function persistStatePath() {
	return join(webLoginDir(), PERSIST_FILE);
}
/** 把当前内存状态写盘。**永不抛** —— 落盘失败不该让正常请求失败。 */
/**
* 把当前内存状态写盘。**永不抛** —— 落盘失败不该让正常请求失败。
*
* 🔴 2026-10-10（0.7.5）`opts.persist: false`：**退出 / 重置语义**的调用点要用它。
*
* ## 为什么需要这个开关
*
* 0.6.43 给会话槽与链加了落盘，好让"重启后仍能续上同一会话"。但三个**清空**函数
* （`resetContextChain` / `disposeSessionReuse` / `resetSessionReuse`）在 `clear()` 之后
* **紧接着调persistResumeState()** ⇒ **把空态写回了文件**。
*
* 其中 `disposeSessionReuse()` 是**卸载钩子**（`index.ts` 的 `ctx.effect(() => () => …��`）
* ⇒ **每次退出 DSH，持久化的状态都被自己抹掉** ⇒ 重启后 `restoreResumeState()` 读回空。
* 症状：网页端同一对话线被迫建新会话 + 出现「修改 / 重新生成」分叉（实测 27 万字符全量重发）。
*
* 之所以长期没被发现：`check-resume-after-restart` 只测**「进程 → 进程」**，
* **不经过卸载钩子**；`check-bundle` 守的是"落盘点存在"，**不守"落盘的内容对不对"**。
* ⚠️ **加了持久化就必须测「退出 → 启动」这个生命周期边界。**
*/
function persistResumeState(opts) {
	if (opts?.persist === false) return;
	try {
		const chains = [...contextChains.entries()].map(([key, s]) => ({
			key,
			state: {
				head: s.head,
				entries: s.entries.length > PERSIST_MAX_ENTRIES ? s.entries.slice(-400) : [...s.entries],
				parentId: s.parentId,
				sessionId: s.sessionId,
				accountKey: s.accountKey
			}
		})).filter(({ state }) => state.entries.length > 0);
		const payload = {
			version: 1,
			savedAt: Date.now(),
			slots: [...reuseSlots.values()].map((s) => ({
				key: s.key,
				sessionId: s.sessionId,
				turns: s.turns,
				at: s.at,
				...typeof s.lastAssistantId === "number" ? { lastAssistantId: s.lastAssistantId } : {}
			})),
			chains
		};
		const text = JSON.stringify(payload);
		if (text.length > PERSIST_MAX_BYTES) return;
		const file = persistStatePath();
		mkdirSync(join(webLoginDir(), "diagnostics"), {
			recursive: true,
			mode: 448
		});
		const tmp = `${file}.tmp`;
		writeFileSync(tmp, text, {
			encoding: "utf8",
			mode: 384
		});
		renameSync(tmp, file);
	} catch {}
}
/**
* 启动时恢复。**只恢复链与槽的"数据"**，不恢复 `cleanup` 回调（函数无法序列化）。
*
* ⚠️ 为什么不在这里验证网页端会话是否还活着：那是"用的时候才知道"的事
* —— 真没了会在 `openCompletion` 里拿到 `invalid chat session id`，
* 届时会清掉对应记录（见 `retireSession`）。**启动时不做网络请求**（慢且可能失败）。
*/
function restoreResumeState() {
	try {
		const raw = readFileSync(persistStatePath(), "utf8");
		const parsed = JSON.parse(raw);
		if (parsed?.version !== 1) return;
		for (const slot of parsed.slots ?? []) {
			if (!slot?.key || !slot.sessionId) continue;
			reuseSlots.set(slot.key, {
				key: slot.key,
				sessionId: slot.sessionId,
				turns: slot.turns,
				at: slot.at,
				...typeof slot.lastAssistantId === "number" ? { lastAssistantId: slot.lastAssistantId } : {}
			});
		}
		for (const rec of parsed.chains ?? []) {
			if (!rec?.key || !rec.state?.sessionId || !Array.isArray(rec.state.entries)) continue;
			if (rec.state.entries.length === 0) continue;
			contextChains.set(rec.key, {
				...rec.state,
				entries: [...rec.state.entries]
			});
			lastChainKey = lastChainKey ?? rec.key;
		}
	} catch {}
}
restoreResumeState();
/**
* 最近一次"收尾把会话退役"的原因（0.6.16）。
*
* 为什么要有它：2026-10-01 那次"每轮新建一个网页端会话（旧会话还被删了）"查了一整轮 ——
* 判据只在"原因变化时"写宿主日志、而宿主日志不落盘，最后靠**往产物里插桩**才定位到。
* 现在原因直接挂在 `/context-mode` 的 `chain` 上：`not-finished` 就是那条 bug 复发。
*/
let lastRetireReason;
/**
* 服务端**已知**的图片 file_id（0.1.83）：本会话内已经随请求发出去过的那批。
*
* 只用于链式投喂：走 `chained`（有父链）时服务端会回溯历史、那张图已经在它的上下文里，
* 于是每轮重带整批是纯冗余 —— 真机实测见 tests/probe-image-chain.mjs。
* 会话换掉就整批作废：新会话没有那份历史。
*
* 🔴 0.6.27：改成**按会话分别记账**（原来是「一个全局 Set + 一个 sentRefIdsSession 变量」）。
*
* 旧写法在**多窗口并发**下会互相覆盖，链条是：
*   ① 窗口 A 的请求进来 → `sentRefIdsSession !== A` ⇒ `sentRefIds` **清空**、记成 A
*   ② 窗口 B 的请求进来（A 还没回来）→ `sentRefIdsSession !== B` ⇒ **又清空**（A 的账没了）
*   ③ A 的下一轮进来 → `sentRefIdsSession` 是 B ⇒ **再清一次**
*   ⇒ A 里"早就发出去过"的图每轮都被当成没发过 ⇒ **反复重发**，
*     网页端于是把那些图挂到了**后面的每一条消息**上。
*
* 用户现场（2026-10-02）：「我这轮没发图片，网页端却又有图片了」——
* 那张图确实是他早先发的，但它被重复挂到了不含图的那几条消息上。
*/
const sentRefIdsBySession = /* @__PURE__ */ new Map();
/** 会话退役时连它的图片账一起销掉（否则 Map 会跟着开过的窗口一直涨）。 */
function dropSentRefIds(sessionId) {
	sentRefIdsBySession.delete(sessionId);
}
/**
* 上一次上报过的决策原因（0.1.63）。链式投喂的决策每轮都在做，
* 但"原因"通常连续几百轮都不变 —— 只在**变化时**上报，日志才不会被刷满，
* 同时"哪一轮开始退回全量、为什么"又一定能看见。
*/
let lastFeedReason;
/**
* 投喂决策留痕的路径（与 gate.json 同目录）。
* ⚠️ 必须走 `webLoginDir()` —— 曾经这里自己拼了一遍 `DSH_HOME || ~/.dsh`，
* 于是"测试隔离"只对走 webLoginDir 的模块生效，这一条照旧写进用户的真实目录
* （2026-10-02：一次 `npm run test` 往用户的 `feed-decisions.jsonl` 灌了 695 条测试噪声，
* 手工过滤才看得清真实数据）。路径只能有一个来源。
*/
function feedDecisionLogPath() {
	return join(webLoginDir(), "feed-decisions.jsonl");
}
/** 超过这个字节数就裁剪一次（`statSync` 很便宜，不必每次读全文件）。 */
const FEED_DECISION_MAX_BYTES = 262144;
/**
* 记一轮投喂决策。
*
* 为什么必须有它（2026-10-01 两次排查都被它卡住）：
* 判据只在**原因变化时**打 `链式投喂退回全量重发（原因=X）`，而**宿主日志不落盘** ——
* 真机上根本查不到"这一轮为什么没走增量"，最后只能往已安装的产物里插桩。
* 把决策要素落成 jsonl 之后，直接读文件就能回答，不必再占一个发版周期。
*
* ⚠️ 只记**结构性事实**（长度 / 原因 / 是否复用 / 链尾是否还在原位），不记内容。
*/
function noteFeedDecision(note) {
	try {
		const file = feedDecisionLogPath();
		mkdirSync(join(file, ".."), { recursive: true });
		appendFileSync(file, `${JSON.stringify(note)}\n`, "utf8");
		if (statSync(file).size > FEED_DECISION_MAX_BYTES) {
			const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
			writeFileSync(file, `${lines.slice(-300).join("\n")}\n`, "utf8");
		}
	} catch {}
}
/** 丢弃当前的链（会话退役/测试隔离用）。 */
function resetContextChain() {
	contextChains.clear();
	lastChainKey = void 0;
	lastFeedReason = void 0;
	persistResumeState({ persist: false });
}
/** 给状态页看：当前链式投喂是否真的在跑（没用链式就返回 undefined）。 */
function contextChainInfo() {
	const chain = (lastChainKey !== void 0 ? contextChains.get(lastChainKey) : void 0) ?? [...contextChains.values()].pop();
	if (!chain) return void 0;
	return {
		sessionId: chain.sessionId,
		turns: chain.entries.length,
		parentId: chain.parentId,
		slots: reuseSlots.size,
		...lastRetireReason ? { lastRetire: lastRetireReason } : {}
	};
}
/** 凭证摘要：只用来判断「是不是同一个账号」。不做安全用途、不落日志。
*
* 🔴 0.6.18：改用服务端返回的 `user.id` 当稳定身份。旧实现把 `token|cookie` 当身份，
* 而 token 每 2 小时左右就会刷新（自动/手动重登）⇒ 刷新后插件认为是「换了账号」，
* 旧网页端会话被退役删除、投喂链也断了，用户看到的就是「聊了几句会话就没了、下一句又建新会话」。
* `user.id` 是账号在服务端的真实身份，稳定不变；没有时才回退到 token+cookie。
*/
function accountKey(auth) {
	const userId = auth?.user?.id;
	const raw = typeof userId === "string" && userId ? `uid:${userId}` : `${auth?.token ?? ""}|${auth?.cookie ?? ""}`;
	let hash = 2166136261;
	for (let i = 0; i < raw.length; i += 1) {
		hash ^= raw.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return (hash >>> 0).toString(36);
}
async function leaseSession(auth, signal, transport, maxTurns, cleanup, forceNew = false, slotKey = "") {
	signal.throwIfAborted();
	const key = slotKey || accountKey(auth);
	const limit = effectiveReuseLimit(Number.isFinite(maxTurns) ? Math.max(0, Math.floor(maxTurns)) : 20, currentContextMode());
	if (limit === 0) return {
		sessionId: await transport.createSession(auth, signal),
		reused: false
	};
	const slot = reuseSlots.get(key);
	if (!forceNew && slot && slot.turns < limit) {
		slot.turns += 1;
		slot.at = Date.now();
		persistResumeState();
		return {
			sessionId: slot.sessionId,
			reused: true
		};
	}
	const previous = slot;
	const sessionId = await transport.createSession(auth, signal);
	if (signal.aborted) {
		try {
			cleanup?.(sessionId);
		} catch {}
		signal.throwIfAborted();
	}
	reuseSlots.set(key, {
		key,
		sessionId,
		turns: 1,
		at: Date.now(),
		...cleanup ? { cleanup } : {}
	});
	persistResumeState();
	evictIdleSlots();
	emitSessionLifecycle({
		kind: "leased",
		auth,
		sessionId
	});
	if (previous) try {
		previous.cleanup?.(previous.sessionId);
	} catch {}
	return {
		sessionId,
		reused: false
	};
}
/**
* 槽数超过上限时，把**最久没用**的那些从内存里淘汰掉。
*
* 🔴 0.6.23：这里**不再删网页端会话**（旧实现做 `retireSession` + `cleanup`，也就是排队 DELETE）。
*
* 两个理由，都是用户明确提的：
*  1. **"回到原来的窗口还要能接着聊"** —— 把会话删了，等于把他那个窗口的上下文扔了；
*     他只能得到一个空白的新会话。槽是内存态、淘汰本来就不该有"销毁用户数据"的副作用。
*  2. **"删"本身是最强的机器特征之一**：真人不会每开一个新窗口就顺手删掉一个旧对话。
*     网页端留着的会话由用户自己管理（面板有「立即清理」，设置里也有清理策略）。
*
* 链一并清掉：槽没了的窗口下一轮会拿到**新会话**（`reused=false` ⇒ `detach('new-session')`），
* 旧链再留着只会指向一个这个窗口已经不用的会话。
*/
function evictIdleSlots() {
	if (reuseSlots.size <= 6) return;
	const idle = [...reuseSlots.values()].sort((a, b) => a.at - b.at);
	for (const slot of idle.slice(0, reuseSlots.size - 6)) {
		reuseSlots.delete(slot.key);
		contextChains.delete(slot.key);
		dropSentRefIds(slot.sessionId);
		persistResumeState();
		if (lastChainKey === slot.key) lastChainKey = void 0;
	}
}
/** 把某个会话从复用槽里摘掉（会话失效 / 请求失败时调用，下次会新建）。 */
function retireSession(sessionId) {
	if (!sessionId) {
		reuseSlots.clear();
		contextChains.clear();
		sentRefIdsBySession.clear();
		persistResumeState();
		lastChainKey = void 0;
		return;
	}
	dropSentRefIds(sessionId);
	for (const [key, slot] of [...reuseSlots]) if (slot.sessionId === sessionId) reuseSlots.delete(key);
	for (const [key, chain] of [...contextChains]) if (chain.sessionId === sessionId) contextChains.delete(key);
	persistResumeState();
	if (lastChainKey !== void 0 && !contextChains.has(lastChainKey)) lastChainKey = void 0;
}
/**
* 卸载/退出时的收尾：把复用槽里的会话**交回它自己的清理回调**，然后清空槽。
*
* 为什么必须单独有这个函数（2026-09-14）：`retireSession()` 只是把槽清掉，
* 排队删除是槽里那个 `cleanup` 干的活 —— 直接清槽等于把待删的会话一起丢了，
* 它就会永远留在网页端（每次退出必留一个，实测就是这样堆起来的）。
*
* 返回被退役的 sessionId（没有则 `undefined`），调用方可以据此记账/打日志。
* 注意它**只排队**、不等删除完成；删不掉的部分由 `session-journal.ts` 兜底，
* 记录只在"确认删掉"时才被摘掉，所以强杀也能在下次启动补删。
*/
function disposeSessionReuse() {
	const slots = [...reuseSlots.values()];
	reuseSlots.clear();
	contextChains.clear();
	lastChainKey = void 0;
	persistResumeState({ persist: false });
	sentRefIdsBySession.clear();
	if (slots.length === 0) return void 0;
	for (const slot of slots) try {
		slot.cleanup?.(slot.sessionId);
	} catch {}
	return slots[slots.length - 1]?.sessionId;
}
const defaultTransport = {
	createSession: createChatSession,
	powHeader: createPowHeader
};
/**
* 打开一次 completion 请求（建会话 + PoW + 发送），返回可用的会话与响应。
*
* 非 SSE 响应（HTTP 200 上裹着业务错误信封）在这里统一裁决：
*  - 会话失效（invalid chat session id）→ **换一个新会话透明重试一次**（用户无感）；
*  - 其它业务错误 → 按业务码抛出（AUTH / RATE_LIMIT / PROVIDER_ERROR…）。
*/
/**
* 宿主给的「当前账号被限时，还能不能换号接着干」。
*
* 🔴 **单一来源**：`openCompletion`（HTTP 路径）与 `streamWebCompletion`（SSE 路径）都必须走它 ——
* 两条路径的答案不一致时会出现最难查的故障：SSE 给长退避放弃重试，而 HTTP 给短退避重发，
* 用户看到的就是"有时自己接下去了、有时必须手点继续"。
*
* 问不出来（没注入 / 抛错）时按**不能**处理 —— 保守方向：宁可让用户多点一次「继续」，
* 也不要给一个它其实接不上的短退避（那只会更快地撞同一个限流）。
*/
function makeCanFailover(params) {
	return (kind) => {
		try {
			return params.canFailover?.(kind) === true;
		} catch {
			return false;
		}
	};
}
async function openCompletion(auth, params, signal, transport, keepIds) {
	let lastFailure;
	const canFailover = makeCanFailover(params);
	const slotKey = requestSlotKey(auth, params);
	for (let attempt = 0; attempt < 2; attempt++) {
		let lease = await leaseSession(auth, signal, transport, params.sessionReuseTurns ?? 20, params.onDeleteSession, false, slotKey);
		const planFeed = (sessionId, reused) => {
			/**
			* 🔴 全量模式的父消息 id 只能来自**同一个**网页端会话的槽。
			* 槽在换会话时已被替换（`leaseSession`）⇒ `slot.sessionId !== sessionId` 时这里拿到
			* undefined，正确的行为就是发根消息（新会话本来就是空的）。
			*/
			const slotForFeed = reuseSlots.get(slotKey);
			const lastAssistantId = slotForFeed && slotForFeed.sessionId === sessionId ? slotForFeed.lastAssistantId : void 0;
			return decideFeed({
				mode: currentContextMode(),
				...params.promptParts ? {
					head: params.promptParts.head,
					entries: params.promptParts.entries,
					...typeof params.promptParts.transcript === "string" ? { transcript: params.promptParts.transcript } : {},
					...params.promptParts.maxChars !== void 0 ? { maxChars: params.promptParts.maxChars } : {}
				} : {},
				full: params.prompt,
				sessionId,
				accountKey: accountKey(auth),
				reused,
				prime: Boolean(params.promptParts),
				...typeof lastAssistantId === "number" ? { lastAssistantId } : {},
				...contextChains.get(slotKey) ? { chain: contextChains.get(slotKey) } : {}
			});
		};
		let feed = planFeed(lease.sessionId, lease.reused);
		if (needsFreshSession(feed, lease.reused, currentContextMode(), params.promptParts !== void 0)) {
			const reason = feed.reason;
			lease = await leaseSession(auth, signal, transport, params.sessionReuseTurns ?? 20, params.onDeleteSession, true, slotKey);
			feed = {
				...planFeed(lease.sessionId, lease.reused),
				reason
			};
		}
		const sessionId = lease.sessionId;
		{
			const chainEntries = contextChains.get(slotKey)?.entries;
			const currentEntries = params.promptParts?.entries;
			noteFeedDecision({
				at: Date.now(),
				reason: feed.reason,
				reused: lease.reused,
				session: String(sessionId).slice(0, 8),
				account: accountKey(auth),
				chainLen: chainEntries ? chainEntries.length : null,
				entriesLen: currentEntries ? currentEntries.length : null,
				promptChars: feed.prompt.length,
				headChars: params.promptParts ? String(params.promptParts.head ?? "").length : null,
				firstDiff: !chainEntries || !currentEntries ? null : firstDifference(chainEntries, currentEntries),
				stats: {
					assistant: (feed.prompt.match(/^Assistant: /gm) ?? []).length,
					user: (feed.prompt.match(/^User: /gm) ?? []).length,
					toolResult: (feed.prompt.match(/^\[Tool Result/gm) ?? []).length,
					systemBlocks: (feed.prompt.match(/^\[System\]/gm) ?? []).length
				},
				tailSame: !chainEntries || !currentEntries ? null : currentEntries.length <= chainEntries.length ? false : currentEntries[chainEntries.length - 1] === chainEntries[chainEntries.length - 1]
			});
		}
		if (feed.reason !== lastFeedReason) {
			lastFeedReason = feed.reason;
			params.onContextFeed?.({
				reason: feed.reason,
				chained: feed.reason === "chained",
				promptChars: feed.prompt.length,
				echoDropped: feed.echoDropped ?? 0
			});
		}
		const sentRefIds = sentRefIdsBySession.get(sessionId) ?? /* @__PURE__ */ new Set();
		const askedRefItems = (params.refFileIds ?? []).map((id, index) => ({
			id,
			key: params.refKeys?.[index] ?? id
		}));
		const refItemsToSend = feed.parentMessageId !== null ? askedRefItems.filter((item) => !sentRefIds.has(item.key)) : askedRefItems;
		const refIdsToSend = refItemsToSend.map((item) => item.id);
		let resp;
		try {
			resp = await activeFetch(`${DS_BASE}/api/v0/chat/completion`, {
				method: "POST",
				headers: {
					...buildDsHeaders(auth, `${DS_BASE}/a/chat/s/${sessionId}`),
					accept: "text/event-stream",
					"x-ds-pow-response": await transport.powHeader(auth, "/api/v0/chat/completion", signal)
				},
				body: JSON.stringify({
					chat_session_id: sessionId,
					parent_message_id: feed.parentMessageId,
					prompt: feed.prompt,
					ref_file_ids: refIdsToSend,
					thinking_enabled: params.thinkingEnabled,
					search_enabled: params.searchEnabled ?? false,
					model_type: params.modelType,
					action: null,
					preempt: false
				}),
				signal
			});
		} catch (error) {
			if (error instanceof AdapterLlmError && (error.code === "AUTH" || error.code === "RATE_LIMIT" || error.code === "ACCESS_DENIED")) keepIds?.add(sessionId);
			else {
				retireSession(sessionId);
				params.onDeleteSession?.(sessionId);
			}
			if (error instanceof AdapterLlmError) throw error;
			if (params.signal?.aborted) throw new AdapterLlmError("DeepSeek web request aborted by caller", "ABORTED", { cause: error });
			throw new AdapterLlmError(`DeepSeek web request failed: ${error?.message ?? error}`, "TRANSPORT", { cause: error });
		}
		if (!resp.ok) {
			const text = await resp.text().catch(() => "");
			const code = httpErrorCode(resp.status, text);
			const retryAfter = parseRetryAfterMs(resp.headers.get("retry-after"));
			const hint = code === "AUTH" ? " —— 网页登录态可能已过期，请到「设置 → DeepSeek 网页登录」重新登录" : code === "ACCESS_DENIED" ? " —— 访问受限；本次已停止自动重试并保留登录态，请等待服务限制解除，不要反复重登" : code === "RATE_LIMIT" ? " —— 网页版限流" : "";
			if (code === "AUTH" || code === "RATE_LIMIT" || code === "ACCESS_DENIED") keepIds?.add(sessionId);
			else {
				retireSession(sessionId);
				params.onDeleteSession?.(sessionId);
			}
			const authRetryAfterMs = code === "AUTH" ? canFailover("auth") ? AUTH_FAILOVER_RETRY_MS : AUTH_GIVEUP_RETRY_MS : void 0;
			throw new AdapterLlmError(`DeepSeek web completion failed (HTTP ${resp.status})${text ? `: ${text.slice(0, 200)}` : ""}${hint}`, code, {
				status: resp.status,
				...retryAfter !== void 0 ? { providerRetryAfterMs: retryAfter } : authRetryAfterMs !== void 0 ? { providerRetryAfterMs: authRetryAfterMs } : {},
				cause: new Error(text)
			});
		}
		if (!resp.body) {
			retireSession(sessionId);
			params.onDeleteSession?.(sessionId);
			throw new AdapterLlmError("DeepSeek web completion returned no body", "EMPTY_RESPONSE");
		}
		const contentType = String(resp.headers.get("content-type") ?? "");
		if (contentType.includes("text/event-stream")) {
			for (const item of refItemsToSend) sentRefIds.add(item.key);
			sentRefIdsBySession.set(sessionId, sentRefIds);
			return {
				sessionId,
				resp,
				feed
			};
		}
		const text = await resp.text().catch(() => "");
		let parsed;
		try {
			parsed = JSON.parse(text);
		} catch {}
		const biz = envelopeError(parsed);
		const banned = isBannedError(biz);
		const riskDevice = isRiskDeviceError(biz);
		const muted = !riskDevice && (isMutedError(biz) || banned);
		const busy = !muted && !riskDevice && !!biz && isBusyGenerating(biz.msg);
		const throttled = !muted && !riskDevice && !busy && !!biz && (biz.code === 40029 || isThrottled(biz.msg));
		const untilMs = muteUntilMs(parsed);
		const failureCode = !biz ? "MALFORMED_RESPONSE" : riskDevice ? "PROVIDER_ERROR" : muted || busy || throttled ? "RATE_LIMIT" : isInvalidSessionError(biz) ? "TRANSPORT" : isInvalidRefFileError(biz) ? "INVALID_REF_FILE" : bizErrorCode(biz.code);
		if (riskDevice) requestTransportProfileReset(`上游返回 RISK_DEVICE_DETECTED（biz_code=${biz?.code}）`);
		const failure = biz ? new AdapterLlmError(riskDevice ? riskDeviceMessage() : banned ? bannedMessage() : muted ? mutedMessage(untilMs) : busy ? "网页版限流：同一账号同时只能生成一条消息，稍后自动重试" : throttled ? "网页版限流：发得太频繁，稍后自动重试" : bizErrorMessage(biz.code, biz.msg), failureCode, {
			status: resp.status,
			...riskDevice ? { providerRetryAfterMs: RISK_DEVICE_RETRY_MS } : {},
			...banned ? { mutedUntilMs: untilMs ?? Date.now() + 6048e5 } : {},
			...banned ? { providerRetryAfterMs: canFailover("muted") ? FAILOVER_RETRY_MS : AUTH_GIVEUP_RETRY_MS } : {},
			...muted && untilMs !== void 0 ? { providerRetryAfterMs: canFailover("muted") ? FAILOVER_RETRY_MS : Math.max(0, untilMs - Date.now()) } : {},
			...muted && untilMs !== void 0 ? { mutedUntilMs: untilMs } : {},
			...failureCode === "AUTH" ? { providerRetryAfterMs: canFailover("auth") ? AUTH_FAILOVER_RETRY_MS : AUTH_GIVEUP_RETRY_MS } : {},
			...busy ? { providerRetryAfterMs: 5e3 } : {},
			...throttled ? {
				rateLimitKind: "throttled",
				providerRetryAfterMs: canFailover("throttled") ? FAILOVER_RETRY_MS : THROTTLE_RETRY_MS
			} : {}
		}) : new AdapterLlmError(`DeepSeek 网页端返回了非流式响应（content-type: ${contentType || "unknown"}）：${text.slice(0, 200)}`, "MALFORMED_RESPONSE", { status: resp.status });
		const accountLevel = !!biz && (muted || busy || throttled || riskDevice || failureCode === "AUTH");
		const ruined = !!biz && isInvalidSessionError(biz);
		if (accountLevel) keepIds?.add(sessionId);
		else {
			retireSession(sessionId);
			params.onDeleteSession?.(sessionId);
		}
		if (attempt === 0 && ruined) {
			lastFailure = failure;
			continue;
		}
		throw failure;
	}
	throw lastFailure ?? new AdapterLlmError("DeepSeek 网页端无法建立可用会话", "PROVIDER_ERROR");
}
/**
* 发起一次网页版完成请求并流式产出事件；会话在**流结束之后**尽力删除。
*
* ⚠️ 删除时机是这个模块最容易被写错的地方（2026-09-11 实测故障）：
* 旧实现把 `onDeleteSession` 放在**建会话之后立刻**调用，而它内部是「延迟 1.5s 删除」，
* 于是会话可能在 completion 请求发出之前就被自己删掉 —— 若 PoW 求解 + 建连超过 1.5s，
* 服务端回
*   {"code":0,"msg":"","data":{"biz_code":1,"biz_msg":"invalid chat session id"}}
* 更隐蔽的是「生成进行到一半会话消失」，服务端可能直接掐断流 —— 表现就是回答说半句就停、
* 工具调用没收全（正是我们一直在追的那类截断）。
* 现在删除只发生在 finally（流正常结束、报错或调用方中止都算），会话在整个请求期间都活着。
*/
/** 复用模式下的"飞行互斥"：保证同一时刻只有一个复用请求在跑，避免轮换撞上并发。 */
let reuseFlightTail = Promise.resolve();
async function* streamWebCompletion(auth, params, transport = defaultTransport) {
	/**
	* 页面里那份 token 才是活的（见 withLiveToken 的说明）—— 必须在任何请求头构造之前替换。
	* ⚠️ 必须放在下面的「快速失败」**之前**：快速失败读的是账号记录里的失败结论，而那份结论
	* 是针对**旧 token** 的。先自愈再判，才不会把「页面已经换了新 token」的号直接拦死
	* （2026-11-04：掉号自愈被快速失败挡在门外，表现就是明明能自愈却一直报 AUTH）。
	*/
	auth = await withLiveToken(auth);
	/**
	* 🔴 页面已经登出（站点把传输层踢到 `/sign_in`）⇒ **立刻报错**，别再发。
	*
	* 2026-11-04 用户实测：这种状态下请求发出去，站点不回数据也不关连接，
	* 界面卡"深度求索中，用时 4 分 53 秒"，用户还以为是我们把节奏调太慢了。
	* 判据是本地读 `location.href`（不发网络请求）；读不到当"没登出"，不误伤。
	*/
	if (await transportPageLoggedOut().catch(() => false)) throw new AdapterLlmError("传输层页面已登出（站点提示\"登录信息已失效\"）—— 点账号行的「网页版」在弹出窗口里重新登录，完了关掉窗口再重试；或直接换一个号", "AUTH");
	/**
	* 🔴 请求前快速失败：如果探活/校验**刚刚**判定这份 token 失效（`lastVerifyError` 且 < 2 分钟），
	* 直接抛 AUTH —— 不要再走一遍建会话/PoW/SSE。
	*
	* 为什么需要（2026-11-04 用户实测）：账号掉线后界面一直显示"深度求索中"、**没有任何报错**，
	* 人只能干等。而实际上服务端早在 2ms 内就回了 `invalid token`。
	* 判据用**新鲜度**兜住历史上那个坑（一次端点级误判就把健康账号锁死）：超过 2 分钟的旧结论不采信，
	* 探活成功或重新登录会清掉它。
	*
	* ⚠️ 还要与**这份凭证的捕获时间**比：失败结论若比 `capturedAt` 更早，说明它说的是上一份 token
	* （手工粘贴新 token / 从页面采纳新 token 都不会清 `lastVerifyError`）⇒ 对当前凭证不成立。
	*/
	try {
		const failure = freshAuthFailure(listAccounts().find((item) => item.token === auth.token));
		if (failure) throw new AdapterLlmError(`登录态已失效（${failure}）—— 请重新登录：面板「浏览器窗口登录」登一次，或在 Chrome 里 F12 取 userToken 粘贴过来（粘贴不会踢掉自己）`, "AUTH");
	} catch (error) {
		if (error instanceof AdapterLlmError) throw error;
	}
	const controller = new AbortController();
	const signal = params.signal ? AbortSignal.any([params.signal, controller.signal]) : controller.signal;
	const slotKey = requestSlotKey(auth, params);
	/** 本轮真的按某条链发过吗（收尾时按它决定是"接上"还是"作废"）。 */
	let sentChainKey;
	const canFailover = makeCanFailover(params);
	const rawLimit = params.sessionReuseTurns ?? 20;
	const limit = effectiveReuseLimit(Number.isFinite(rawLimit) ? Math.max(0, Math.floor(rawLimit)) : 20, currentContextMode());
	let release;
	let sessionId;
	let iterator;
	let body;
	let complete = false;
	/**
	* 本轮见过服务端的**显式终态**（`kind:'finish'`）吗。
	*
	* 与 `complete` 的分工：`complete` 需要"底层流的迭代器自然结束"（消费方必须多取一次），
	* 而消费方读完终止事件就可能不取了 ⇒ 只认 `complete` 会把**成功的一轮**误判成没跑完，
	* 于是会话被退役+删除、链也记不上（2026-10-01 的"每轮新建会话"就是这条）。
	*/
	let sawTerminal = false;
	let poisoned = false;
	let timer;
	/** 本轮实际发出去了什么（链式投喂据此记账；见 finally 里的链更新）。 */
	let sentFeed;
	/** 首帧 `event: ready` 给的 assistant message_id —— 就是下一轮的 parent_message_id。 */
	let responseMessageId;
	/** 同一个会话只回收一次（复用/轮换/失败三条路径可能都想回收它）。 */
	const deleted = /* @__PURE__ */ new Set();
	const cleanup = (id) => {
		if (deleted.has(id)) return;
		deleted.add(id);
		try {
			params.onDeleteSession?.(id);
		} catch {}
	};
	/** 让等待可被取消：abort 时立刻 reject，不等定时器/对端。 */
	const wait = (promise) => new Promise((resolve, reject) => {
		if (signal.aborted) {
			promise.catch(() => {});
			reject(signal.reason);
			return;
		}
		const abort = () => {
			signal.removeEventListener("abort", abort);
			reject(signal.reason);
		};
		signal.addEventListener("abort", abort, { once: true });
		promise.then((value) => {
			signal.removeEventListener("abort", abort);
			resolve(value);
		}, (error) => {
			signal.removeEventListener("abort", abort);
			reject(error);
		});
	});
	const arm = (ms, message) => {
		if (timer) clearTimeout(timer);
		timer = setTimeout(() => controller.abort(new AdapterLlmError(message, "TIMEOUT")), ms);
		timer.unref?.();
	};
	/**
	* F10：外层拥有本次调用创建过的**全部**会话。
	*
	* 建连阶段没有统一限时时，`createSession` 之后、响应头之前的任何失败都会让
	* 「已建出来但还没人认领」的会话漏在服务端；`openCompletion` 内部的失败分支只覆盖
	* 它自己 catch 得到的错误。超时/取消会**放弃**进行中的 `openCompletion`（不再等它），
	* 所以必须在这里兜住它后续才返回的那些会话。
	*/
	const owned = /* @__PURE__ */ new Set();
	/**
	* 本轮**账号级失败**（认证/限流）时不该被退役的会话（0.6.29）。
	*
	* 为什么不能放在 `finally` 里靠错误码判：建连阶段失败时外层 `sessionId` **还是 undefined**
	* （它在 `await openCompletion(...)` 之后才赋值），`id === sessionId` 恒假 ⇒ 会连
	* "本轮真正在用的那个会话"一起退役。必须先把它记下来 —— 只有 `openCompletion` 知道。
	*
	* 判据（在那里判，这里只消费）：`AUTH`（HTTP 401/403、信封 40003/40001）与
	* `RATE_LIMIT`（HTTP 429、`user is muted`、`busy generating`、`throttled` 文案族）
	* 说的都是**账号级**状态 —— 令牌过期、账号被限到某时刻、账号同时在生成。
	* 换一个新网页端会话一点用都没有（账号照样被限），唯一的效果是把用户的对话丢掉：
	* 他重新登录后只能新建会话、把整段历史全量重发一遍。
	* 2026-10-02 现场：登录态过期 ⇒ 401 ⇒ 会话被弃 ⇒ `feed-decisions` 里同账号冒出
	* `new-session`、网页端"又新建一个窗口"、29 条历史全量重发。
	*
	* ⚠️ 5xx / 网络失败 / 取消 / 空响应 **不在此列** —— 那些情况下服务端可能已经开始生成、
	* 会话停在半路，照旧退役（N04 的意图不能削弱）；会话真的废了则由业务码
	* `invalid chat session id` 显式告知。
	*/
	const keepIds = /* @__PURE__ */ new Set();
	let finalized = false;
	const tracked = {
		...transport,
		createSession: async (value, sig) => {
			const id = await transport.createSession(value, sig);
			if (finalized) {
				retireSession(id);
				cleanup(id);
			} else owned.add(id);
			return id;
		}
	};
	try {
		signal.throwIfAborted();
		if (limit > 0) {
			const previous = reuseFlightTail;
			const mine = new Promise((resolve) => {
				release = resolve;
			});
			reuseFlightTail = previous.then(() => mine, () => mine);
			await wait(previous);
		}
		const connectMs = Number.isFinite(params.connectTimeoutMs) && params.connectTimeoutMs > 0 ? Math.min(params.connectTimeoutMs, 6e5) : 45e3;
		arm(connectMs, `DeepSeek 建立流超时（${connectMs}ms）`);
		const opened = await wait(openCompletion(auth, {
			...params,
			sessionReuseTurns: limit,
			onDeleteSession: cleanup
		}, signal, tracked, keepIds));
		sessionId = opened.sessionId;
		sentFeed = opened.feed;
		sentChainKey = slotKey;
		body = opened.resp.body;
		if (timer) clearTimeout(timer);
		iterator = parseWebSse(body, {
			thinkingEnabled: params.thinkingEnabled,
			canFailover,
			onResponseMessageId: (id) => {
				responseMessageId = id;
			}
		});
		const idle = Number.isFinite(params.idleTimeoutMs) && params.idleTimeoutMs > 0 ? Math.min(params.idleTimeoutMs, 6e5) : 12e4;
		for (;;) {
			arm(idle, `DeepSeek 流等待超时（${idle}ms）`);
			const item = await wait(iterator.next());
			if (timer) clearTimeout(timer);
			if (item.done) {
				complete = true;
				break;
			}
			if (item.value.kind === "error") poisoned = true;
			if (item.value.kind === "finish" || item.value.kind === "status" && item.value.value === "FINISHED") sawTerminal = true;
			yield item.value;
		}
	} catch (error) {
		if (params.signal?.aborted) throw new AdapterLlmError("请求已取消", "ABORTED", { cause: error });
		if (controller.signal.aborted && controller.signal.reason instanceof AdapterLlmError) throw controller.signal.reason;
		if (error instanceof AdapterLlmError) throw error;
		throw new AdapterLlmError("DeepSeek 流请求失败", "TRANSPORT", { cause: error });
	} finally {
		if (timer) clearTimeout(timer);
		controller.abort();
		if (iterator) iterator.return(void 0).catch(() => {}).finally(() => {
			if (body && !body.locked) body.cancel().catch(() => {});
		});
		finalized = true;
		const roundOk = complete || sawTerminal;
		lastRetireReason = void 0;
		if (params.promptParts === void 0) {
			const scaffolding = new Set(owned);
			if (sessionId) scaffolding.add(sessionId);
			for (const id of scaffolding) {
				retireSession(id);
				params.onDiscardSession?.(id);
			}
		} else for (const id of owned) {
			if (limit > 0 && keepIds.has(id) && !poisoned) continue;
			if (id === sessionId && roundOk && !poisoned && limit > 0) continue;
			lastRetireReason = id !== sessionId ? "extra-session" : poisoned ? "poisoned" : !roundOk ? "not-finished" : "rotated";
			retireSession(id);
			cleanup(id);
		}
		if (sentFeed?.next && roundOk && !poisoned && typeof responseMessageId === "number") {
			contextChains.set(slotKey, {
				...sentFeed.next,
				parentId: responseMessageId
			});
			lastChainKey = slotKey;
			persistResumeState();
		} else if (sentChainKey !== void 0 && params.promptParts !== void 0) {
			contextChains.delete(sentChainKey);
			if (lastChainKey === sentChainKey) lastChainKey = void 0;
			persistResumeState();
		}
		/**
		* 🔴 2026-11-04：全量模式记住"这个会话里最后一条 assistant 的 message_id"。
		*
		* 下一轮 `decideFeed` 把 `parent_message_id` 指向它（而不是 null）⇒ 不会有根消息
		* 落进已有内容的会话，网页端也就不会渲染成「修改 / 重新生成」+ `n / n`。
		* 判据与链式记账同一套：流正常跑完、没被污染、真的拿到了 ready 帧的 id。
		* ⚠️ 只记 `mode-full`：内部请求（no-parts）的槽是脚手架，跟用户的对话无关。
		*/
		if (sentFeed?.reason === "mode-full" && roundOk && !poisoned && typeof responseMessageId === "number") {
			const slot = reuseSlots.get(slotKey);
			if (slot && slot.sessionId === sessionId) {
				slot.lastAssistantId = responseMessageId;
				persistResumeState();
			}
		}
		release?.();
	}
}
//#endregion
//#region src/probe.ts
/**
* 登录态主动探活 —— 在任务跑到一半之前发现登录态失效。
*
* 借鉴 workbuddy-switch 的「Token 保活」。它的做法是"操作前不足阈值就刷新 + 每日无条件刷新一次"，
* 但我们这边**没有 refresh token 可刷**：网页端 token 只能靠重新登录（浏览器捕获）拿新的。
* 所以能做的只有**尽早发现失效**：
*
*  - 启动后延迟一小会儿探一次（覆盖"隔天打开 DSH"这个最常见的过期场景）；
*  - 之后每 N 分钟探一次（默认 30 分钟，可关）；
*  - 探活走**只读**的 `users/current`（零额度、实测 ~430ms），**不生成任何内容**；
*    端点不可用时 `validateAuth` 自己会退回 PoW challenge 探活。
*
* 为什么值得：登录态过期现在的表现是"几十步的任务跑到一半突然失败"。
* 一次只读探活的成本可以忽略，换来的是提前知道 —— 而且探活失败**只提示、不阻断**。
*
* ⚠️ 更正（2026-09-12 实测）：本文档原先写"受限期间探不出限制状态"，**这是错的**。
* `users/current` 的响应体里就带着 `chat: { is_muted, mute_until }` —— 受限期间这个字段是有效的，
* 探活会把明确的限制状态写回账号记录；无解除时间时也保留受限提示，
* 缺少 chat 字段不视为限制已解除。
*/
/**
* 「切换」这条路上探活的超时：**10 秒**而不是默认的 20 秒。
*
* 为什么单独给一个（2026-09-30 用户反馈「点了切换没反应」）：切换是**交互式点击**，
* 用户盯着按钮等 20 秒只能看到底部一行小字，然后才蹦出一句英文超时 —— 体感就是"点了没反应"。
* 探活实测中位 ~400ms，10 秒已经极度宽松；真超了也不该再拖。
*/
const SWITCH_PROBE_TIMEOUT_MS = 1e4;
/**
* 探一次。返回 `undefined` 表示"没什么可探的"（未登录）。
*
* 结果写回**发起探活时那个账号**（按 token 匹配）——
* 探活期间用户可能已经切号，绝不能把结果写到新账号头上。
*/
async function probeOnce(auth, logger, options) {
	if (!hasUsableAuth(auth)) return void 0;
	const at = (/* @__PURE__ */ new Date()).toISOString();
	const target = listAccounts().find((item) => item.token === auth.token);
	let outcome;
	try {
		const result = await validateAuth(auth, AbortSignal.timeout(options?.timeoutMs ?? 2e4));
		outcome = result.ok ? {
			ok: true,
			at,
			...result.user ? { user: result.user } : {},
			...result.limit ? { limit: result.limit } : {}
		} : {
			ok: false,
			at,
			error: result.error ?? "校验未通过",
			errorKind: result.errorKind ?? checkErrorKind(result.error)
		};
	} catch (error) {
		const message = describeError(error);
		outcome = {
			ok: false,
			at,
			error: message,
			errorKind: checkErrorKind(message)
		};
	}
	const currentTarget = target ? readAccount(target.id) : void 0;
	if (target && currentTarget?.token === auth.token) {
		if (outcome.ok) {
			const patch = {
				lastVerifiedAt: at,
				lastVerifyError: void 0,
				lastCheckError: restrictionCheckError(currentTarget.lastCheckError, outcome.limit, at),
				unverified: false
			};
			if (outcome.limit) patch.limit = outcome.limit.muted && outcome.limit.untilMs ? {
				untilMs: outcome.limit.untilMs,
				observedAt: at
			} : void 0;
			if (outcome.user) {
				patch.user = {
					...target.user ?? {},
					...outcome.user
				};
				const verifiedId = outcome.user.id;
				if (typeof verifiedId === "string" && verifiedId) patch.serverId = verifiedId;
			}
			updateAccount(target.id, patch);
		} else {
			const failure = {
				at,
				message: String(outcome.error ?? "")
			};
			updateAccount(target.id, outcome.errorKind === "auth" ? {
				lastVerifyError: failure,
				lastCheckError: void 0
			} : { lastCheckError: outcome.errorKind === "transport" ? restrictionCheckError(currentTarget.lastCheckError, void 0, at) ?? failure : failure });
		}
	}
	if (outcome.ok) logger?.info?.(`deepseek-web: 登录态探活通过（${target?.id ?? "未知账号"}）`);
	else {
		const tail = outcome.errorKind === "auth" ? "授权已失效，建议重新登录" : outcome.errorKind === "restricted" ? "访问受限（保留登录态，请等待服务限制解除，不要反复重登）" : "网络类问题（凭证未判定失效，网络恢复后再试）";
		logger?.warn?.(`deepseek-web: 登录态探活失败 —— ${outcome.error}（${tail}）`);
	}
	return outcome;
}
/**
* 重登的分类判据（纯函数，便于单测）。
*
* 为什么需要它（2026-09-29 用户申诉：「不能一键重登吗？点了又让我重输账号密码」）：
* 旧实现一进门就 `const stale = !!target.lastVerifyError` —— 只要失败过就**先清掉
* profile + 登录分区**再开浏览器。而那次失败是网络类的（`ERR_NETWORK_IO_SUSPENDED`），
* 凭证本身完全可用，清掉之后浏览器里什么都没有 ⇒ 必然要重新登录一次。
* 现在的顺序是：**先只读探一次**，能用就当没事发生。
*
* - `already-valid`：探活通过 ⇒ 什么都不用做（标记已由 probeOnce 清掉），**一键结束**；
* - `network`：网络类失败 ⇒ 不清登录态、不开浏览器，只让用户等网络恢复（此时重登必然是白敲）；
* - `restricted`：服务端拒绝访问但没确认凭证失效 ⇒ 不清登录态、不打开登录窗口，避免无效重试；
* - `fresh-login`：授权类失败（或压根探不了）⇒ 走原流程：清登录态 + 手动登录一次。
*/
function planRelogin(probe) {
	if (probe?.limit?.muted) return "restricted";
	if (probe?.ok) return "already-valid";
	if (probe?.errorKind === "transport") return "network";
	if (probe?.errorKind === "restricted") return "restricted";
	return "fresh-login";
}
/**
* 切换前那次探活的结论该怎么用（纯函数，便于单测）。
*
* - `ok`：探活通过（或压根没探）⇒ 直接切。
* - `relogin`：**授权**类失败 ⇒ 拦下。这个号服务端已经不认了，切过去只会白跑一轮，
*   当场说清"需要重新登录一次"比让用户撞 AUTH 强。
* - `warn`：**网络**类失败 ⇒ **放行**，只提示"没能校验"。
*
* 🔴 为什么网络类必须放行（2026-09-30 现场）：以前两者共用一条分支，于是网络超时
* （`The operation was aborted due to timeout`）被写成"该账号登录态校验未通过，请重新登录后再切换"
* —— 用户点一次切换被挡回来，还以为号死了。而当时的网络其实只是抖了一下，凭证完全可用。
* 这与 `staleAuthRecord` 的取舍同源：**网络问题不该冒充授权结论**。
*/
function switchGateFromProbe(probe) {
	if (!probe || probe.ok) return "ok";
	return probe.errorKind === "auth" ? "relogin" : "warn";
}
/**
* 启动定时探活，返回停止函数。
*
* 用 setTimeout 串行链而不是 setInterval：探活本身要花几百毫秒，
* setInterval 在网络慢时会堆叠出并发探活（而这些请求算在同一账号头上）。
*/
function startProbeLoop(options) {
	if (!(options.intervalMs > 0)) return () => {};
	let stopped = false;
	let timer;
	const tick = async () => {
		if (stopped) return;
		if (options.shouldRun && !options.shouldRun()) {
			timer = setTimeout(tick, options.intervalMs);
			timer?.unref?.();
			return;
		}
		try {
			await probeOnce(options.getAuth(), options.logger);
		} catch {}
		if (stopped) return;
		timer = setTimeout(tick, options.intervalMs);
		timer?.unref?.();
	};
	timer = setTimeout(tick, options.initialDelayMs ?? 2e4);
	timer?.unref?.();
	return () => {
		stopped = true;
		if (timer) clearTimeout(timer);
	};
}
/**
* 当前凭证是否处于「已知**授权**失效」状态；是则返回那条失败说明。
*
* 与 `lastProbeFailed` 的分工：那个回答"探活最近是不是失败过"（**只用于展示/日志**），
* 这个回答"这份凭证现在还能不能用"（**用于请求前拦截**，见 adapter.ts）。
* 差别就在**失败类型**：断网、超时、5xx 也是"探活失败"，但那种情况下凭证是好的，
* 拦下来会误伤健康账号。纯判据在 `auth.ts` 的 `staleAuthRecord`（可单测），
* 这里只负责按 token 找到对应的账号记录。
*/
function staleAuthMessage(auth) {
	if (!auth) return void 0;
	return staleAuthRecord(listAccounts().find((item) => item.token === auth.token));
}
//#endregion
//#region src/adapter.ts
/**
* deepseek-web 适配器：把 DSH 的 LLM 调用翻译成 chat.deepseek.com 网页端对话。
*
* 与官方 dsh-llm-deepseek 的差异（受限于网页端能力）：
*  - 网页接口只吃单段 `prompt` 字符串 → 由 protocol.ts 序列化整段转写
*  - 无原生 function calling → 提示词 JSON 协议 + 流式解析（protocol.ts）
*  - 无 temperature / stop / max_tokens 字段 → 忽略（不报错）
*  - 每次调用新建 chat_session 并在结束后删除（保持无状态 + 不污染网页端列表）
*/
/**
* 把「被丢弃的完整载荷」落盘，专供事后定位。
*
* 为什么必须这么做：日志里只留前 400 字符，而实测的坏点几乎总在后半段
* （长 PowerShell 命令、批量多调用）。没有完整原文就只能靠猜——
* 2026-09-10 已经因此多绕了好几轮：先误判成 DSML 双竖线，真实原因却是未转义双引号。
* 落盘后可以直接把原文喂进解析器复现，从「猜」变成「验」。
*
* 失败必须无声（诊断代码绝不能影响主流程）。
*/
/**
* 丢弃载荷的**诊断元信息**落盘。
*
* ⚠️ 默认**不落原文**（审计 F23）：被丢弃的是模型吐坏的工具调用参数，里面完全可能带着
* 命令里的 token、文件内容、个人信息 —— 以前默认把整段 raw 写进 `~/.dsh/deepseek-web/rejected.jsonl`，
* 等于给这些内容在磁盘上留了一份没人在看的副本。而且那个路径是**硬编码 homedir** 的，
* 无视 `DSH_HOME`（我们自己的测试就是被它坑到的：写到了真实用户目录）。
*
* 现在只记「什么时候 / 哪种模式 / 什么原因 / 多长 / 摘要」：
* 足够回答"是不是同一段坏输出反复出现"，又不需要保存原文。
* 需要看完整内容时，应该走"用户显式开启 + 有效期 + 0600 + 清理策略"的独立诊断，
* 而不是默认打开（本版没做）。
*
* ⚠️ 摘要（sha256）挡不住低熵内容被猜出来，它只是"不存原文"而非"内容不可还原"。
*/
/**
* 🔴 0.6.39：记一行「本轮发出的调用**是不是用 ` ```dsh-tool ` 围栏包裹的**」。
*
* ## 为什么必须有
*
* 0.6.38 把协议从裸 JSON 改成围栏，但**没法验证模型听不听话**：
* 裸 JSON 走 fallback 路径**同样能执行成功**（功能看起来完全正常），
* 而我们的轮次**不落 DSH 会话日志**（走插件 → 网页端）⇒ `~/.dsh/sessions/` 里查不到原文。
* ⇒ 唯一能落盘的证据就是这一行。
*
* ## 为什么单独一个文件（不塞进 `feed-decisions.jsonl`）
*
* 时序：决策记录在**请求发出前**写，而这个形态要等**响应回来**才知道 ——
* 塞进同一条记录只能记成"上一轮的"（字段名会骗人）。分开写就没有那个歧义。
* 仿照已有的 `dumpRejectedPayload`（同一个 `diagnostics/` 目录、同样只记结构化事实）。
*
* ## 口径
*
* - `fenced` — 模型照 0.6.38 的新协议发围栏
* - `bare`   — 发的是裸 JSON/XML（**模型没听话**，但功能正常）
* - `none`   — 本轮没有发出任何调用
*/
function noteCallShape(shape, logger) {
	try {
		const dir = join(webLoginDir(), "diagnostics");
		mkdirSync(dir, {
			recursive: true,
			mode: 448
		});
		const file = join(dir, "call-shapes.jsonl");
		const line = JSON.stringify({
			at: (/* @__PURE__ */ new Date()).toISOString(),
			shape
		}) + "\n";
		let size = 0;
		try {
			size = statSync(file).size;
		} catch {}
		if (size + Buffer.byteLength(line) > 4e6) return;
		appendFileSync(file, line, {
			encoding: "utf8",
			mode: 384
		});
	} catch {
		try {
			logger?.debug?.("deepseek-web: 调用形态留痕写入失败");
		} catch {}
	}
}
function dumpRejectedPayload(raw, mode, reason, logger) {
	try {
		const dir = join(webLoginDir(), "diagnostics");
		mkdirSync(dir, {
			recursive: true,
			mode: 448
		});
		const file = join(dir, "rejected-meta.jsonl");
		const knownMode = [
			"json",
			"xml",
			"dsml"
		].includes(mode) ? mode : "other";
		const knownReason = [
			"unbalanced",
			"unparsable",
			"oversize",
			"echo"
		].includes(reason ?? "") ? reason : "other";
		const line = JSON.stringify({
			at: (/* @__PURE__ */ new Date()).toISOString(),
			mode: knownMode,
			reason: knownReason,
			length: raw.length,
			sha256: createHash("sha256").update(raw).digest("hex")
		}) + "\n";
		let size = 0;
		try {
			size = statSync(file).size;
		} catch {}
		if (size + Buffer.byteLength(line) > 4e6) return;
		appendFileSync(file, line, {
			encoding: "utf8",
			mode: 384
		});
	} catch {
		try {
			logger?.debug?.("deepseek-web: 诊断元信息写入失败");
		} catch {}
	}
}
/**
* 图片上传缓存：`attachmentId → fileId`。
*
* ⚠️ 为什么必须按账号分作用域（审计 F06）：`fileId` 是**归属某个账号**的服务端对象。
* 缓存原先只按 `attachmentId` 记，切到另一个账号后会把上一个账号的 `fileId` 复用出去 ——
* 服务端是否接受是它的事（不能据此断言"跨账号能读到图"），但"把我们这边两个号的引用串了"
* 本身就已经是错的。另外只检查"被查中的那一项"的 TTL 不叫淘汰：一直换新图、不换旧 key 时，
* 旧项会永久滞留在内存里。
*
* 三条纪律：切账号（token 变）立刻整批清空；每次使用前清掉**所有**过期项；条数封顶。
* `token` 只在本进程内存里当作用域，不写日志、不落盘。
*/
var ImageUploadCache = class {
	scope = "";
	entries = /* @__PURE__ */ new Map();
	ttlMs;
	maxEntries;
	constructor(ttlMs = 72e5, maxEntries = 256) {
		this.ttlMs = ttlMs;
		this.maxEntries = maxEntries;
	}
	/** 绑定当前账号：token 变了就整批清掉（上一个账号的 fileId 不能跨号复用）。 */
	useScope(token) {
		if (this.scope !== token) {
			this.entries.clear();
			this.scope = token;
		}
	}
	/** 当前作用域（`set` 前校验用：await 期间可能被别的账号切走）。 */
	currentScope() {
		return this.scope;
	}
	/** 清掉**所有**过期项，返回清掉的条数（不只清理"这次要查的那一个"）。 */
	prune(now = Date.now()) {
		let removed = 0;
		for (const [key, value] of this.entries) if (now - value.at >= this.ttlMs) {
			this.entries.delete(key);
			removed += 1;
		}
		return removed;
	}
	/** 命中且未过期才返回；顺手清掉这一条过期项。 */
	get(key, now = Date.now(), expectScope) {
		const hit = this.entries.get(key);
		if (!hit) return void 0;
		if (expectScope !== void 0 && expectScope !== this.scope) return void 0;
		if (now - hit.at >= this.ttlMs) {
			this.entries.delete(key);
			return;
		}
		return hit.fileId;
	}
	/**
	* 写入并封顶（超出时丢最早写入的项）。
	* `expectScope` 用于防"await 期间账号被切走"：作用域已变则拒绝写入。
	*/
	set(key, fileId, now = Date.now(), expectScope) {
		if (expectScope !== void 0 && expectScope !== this.scope) return false;
		this.entries.delete(key);
		this.entries.set(key, {
			fileId,
			at: now
		});
		while (this.entries.size > this.maxEntries) {
			const oldest = this.entries.keys().next().value;
			if (oldest === void 0) break;
			this.entries.delete(oldest);
		}
		return true;
	}
	/** 当前条数（测试用）。 */
	get size() {
		return this.entries.size;
	}
	/**
	* 定点删除指定的若干条（用于「这批 file_id 被服务端拒了」时的清理）。
	*
	* 为什么不做成全清（`reset()`）：一次请求可能只用到历史里的一小部分图，
	* 全清会让下一次请求把**所有**历史图重新传一遍 —— 白白多几十次上传请求，
	* 而上传本身也是要被风控看的。知道是哪几条被拒，就只清那几条。
	* 返回真正删掉的条数（便于测试与日志）。
	*/
	invalidate(keys) {
		let removed = 0;
		for (const key of keys) if (this.entries.delete(key)) removed += 1;
		return removed;
	}
	/** 清空（测试隔离用）。 */
	reset() {
		this.entries.clear();
		this.scope = "";
	}
};
/**
* 这次失败该不该走「重传 → 禁图」的降级重试。抽成纯函数是为了能直接测 ——
* 尤其 `yielded` 那一支：用假的流很难构造「内容真的上屏过、然后又出错」的场景
* （文本会被过滤器 hold 到轮末，而异常发生在轮末之前），只能这样钉住它。
*
* 三个条件缺一不可：
*  · 错误是**请求侧的图片引用被拒**（上传侧的 code 9 是另一回事，见 isInvalidRefFileError）
*  · 这次请求**一个字都还没吐给上层** —— generator 已 yield 的内容撤不回来，
*    重试只会让用户看到重复输出
*  · 还没用完两次机会
*/
function canRetryImageReject(error, yielded, attempt) {
	return error?.code === "INVALID_REF_FILE" && !yielded && attempt < 2;
}
/**
* 下一条截断提示的触发门槛（纯函数，可单测）。
*
* 语义（0.1.81）：**首次必说明；之后只有情况明显恶化才再说一次。**
*  · 没提示过，或保留份数变了（用户改了 `maxRefImages`）⇒ 门槛 1（下一次就说明）
*  · 否则 ⇒ `max(FLOOR, 上次的份数 × 2)`，即**翻倍**、且至少再多 `TRIM_NOTICE_FLOOR` 份
*
* 为什么不再用「总条数:保留数」那种精确签名（0.1.79 → 0.1.81 的修正）：
* 「总条数」几乎每轮都在涨（模型每 `read_image` 一次就多一条内容）⇒ 签名天天变 ⇒
* 提示照旧每轮上屏。**判据里只要含一个"单调增长且变化频繁"的量，抑制就等于没做。**
*/
function nextTrimNoticeThreshold(previous, keptCount) {
	if (!previous || previous.kept !== keptCount) return 1;
	return Math.max(10, previous.dropped * 2);
}
const PROVIDER = "deepseek-web";
/**
* 网页免费模型目录。
*
* 权威依据：`GET /api/v0/client/settings?scope=model` 的 `model_configs`
* （服务器按账号返回，实测 configVersion 81）：
*   default / 快速模式 → enabled=true,  switchable=true,  is_default=true
*   expert  / 专家模式 → enabled=false, switchable=false
*   vision  / 识图模式 → enabled=false, switchable=false
* 即专家/识图已被服务端停用并合并进快速模式。**目录里的两条不是两个模型**，
* 而是同一个「快速模式」的 `thinking_enabled` 开关两档预设（方便一键选）；
* 也可以通过推理强度（reasoningEffort）在同一个档位上切换。
* 旧档位选择由 LEGACY_ALIASES 回退承接。
*
* 容量（2026-09-11 直接抓服务端 `client/settings` 逐字段核对，configVersion 81）：
*   `input_character_limit = 2621440`        —— **单请求输入字符数硬上限**（= 2.5 MiB 字符）
*   `file_feature.token_limit = 890880`      —— 附件/文件的 token 预算（开不开思考都一样）
*   `file_feature.token_limit_with_thinking = 890880`
* ⚠️ 曾经的错误：把 `890880` 当成「模型上下文窗口」，还在文档里写成「1M 扣输出预留」。
* 它是 **file_feature（附件）的 token 预算**，跟上下文窗口不是一回事；而且 890880 = 870×1024，
* 面板按 ÷1024 显示就成了「870K」，于是看起来像「说好的 1M 变成了 870K」。
* 服务端并没有给出「总上下文窗口」字段；可核对的硬约束只有上面那条字符上限。
* 因此 contextWindow 按 DeepSeek 标称的 1M 取 1048576（1 Mi；服务端自己的数字也都是 1024 的整数倍：
* 2621440 = 2.5×1048576、890880 = 870×1024），真正防越界的是 maxPromptChars（远低于字符硬上限）。
*/
const MODEL_SPECS = [{
	id: "deepseek-chat",
	name: "DeepSeek 网页 · 快速模式（不思考）",
	description: "同一模型，thinking 关闭：直接作答、最快、最省免费额度。适合工具调用/改写/检索类任务",
	modelType: "default",
	thinking: false,
	configurableThinking: true,
	contextWindow: 1048576,
	maxOutputTokens: 16384
}, {
	id: "deepseek-reasoner",
	name: "DeepSeek 网页 · 快速模式（深度思考）",
	description: "同一模型，thinking 开启：先推理再作答（推理流作为思考块回传）。适合数学/多步调试/规划，更慢也更耗额度",
	modelType: "default",
	thinking: true,
	configurableThinking: true,
	contextWindow: 1048576,
	maxOutputTokens: 32768
}];
/**
* 旧档位兼容：expert/vision 被服务端停用后不再出现在 listModels 里，
* 但历史会话/预设里若仍指向它们，这里做路由回退而不是直接报错。
*/
const LEGACY_ALIASES = {
	"deepseek-pro": "deepseek-reasoner",
	"deepseek-expert": "deepseek-reasoner",
	"deepseek-vision": "deepseek-chat"
};
const EFFORT_OFF = "off";
const EFFORT_LOW = "low";
const EFFORT_HIGH = "high";
const EFFORT_MAX = "max";
const REASONING_EFFORTS = [
	{
		id: EFFORT_OFF,
		name: "Off",
		description: "关闭思考（网页快速模式）"
	},
	{
		id: EFFORT_LOW,
		name: "Low",
		description: "开启思考（网页只区分开/关，等同 High）"
	},
	{
		id: EFFORT_HIGH,
		name: "High",
		description: "开启思考（默认）"
	},
	{
		id: EFFORT_MAX,
		name: "Max",
		description: "开启思考（网页只区分开/关，等同 High）"
	}
];
const OFF_ONLY_EFFORTS = [{
	id: EFFORT_OFF,
	name: "Off",
	description: "该模型固定为非思考模式"
}];
/** 估算 token 数（网页端不返回 usage；CJK/英文混合按 ~3.2 字符/token 粗估）。 */
function estimateTokens(text) {
	if (!text) return 0;
	let cjk = 0;
	for (const ch of text) {
		const code = ch.codePointAt(0) ?? 0;
		if (code >= 12288 && code <= 40959) cjk += 1;
	}
	const ascii = text.length - cjk;
	return Math.ceil(cjk / 1.5 + ascii / 4);
}
/** 上下文超限的文案识别（网页端返回的是自然语言错误）。 */
function isContextTooLong(message) {
	return /(?:content|prompt|context).{0,40}(?:too\s+long|too\s+large|length|limit|maximum)|too\s+many\s+tokens|内容.{0,12}(?:过长|太长)|上下文.{0,12}(?:过长|超出)|содержани|контекст/i.test(message);
}
function modelInfoFor(provider, spec, requestedId) {
	return {
		provider,
		id: requestedId ?? spec.id,
		name: spec.name,
		description: spec.description,
		inputModalities: ["text", "image"]
	};
}
/**
* 组装模型信息。
*
* `contextWindowOverride` 来自设置页的「上下文范围」滑块（经 gate.json → index.ts → AdapterConfig）。
* 传 undefined 就沿用 MODEL_SPECS 里的标称值（1Mi）—— 也就是不调这个开关时的原行为。
*
* ⚠️ 这个函数**每次请求都会被调用**（见下方 resolveModel / stream），所以滑块改完是即时生效的，
* 不需要重启 DSH。
*/
function resolvedModelInfo(provider, spec, requestedId, contextWindowOverride) {
	return {
		...modelInfoFor(provider, spec, requestedId),
		context: { contextWindow: contextWindowOverride ?? spec.contextWindow },
		defaultMaxTokens: spec.maxOutputTokens,
		reasoning: spec.configurableThinking ? {
			efforts: REASONING_EFFORTS,
			defaultEffort: spec.thinking ? EFFORT_HIGH : EFFORT_OFF
		} : {
			efforts: OFF_ONLY_EFFORTS,
			defaultEffort: EFFORT_OFF
		},
		/**
		* 🔴 两项**路由能力声明**（2026-10-14 加）。它们不改我们发什么，而是改 **DSH 给我们什么**。
		*
		* 契约（官方 `LlmResolvedModelInfo`，`packages/llm/llm/src/types.ts`）：
		*  - `systemPromptUpdate: 'in-history'`
		*    —— 中途变化的系统提示词由模型"读历史里最后一条 system 消息"取得，
		*    所以 harness 不必重写会话首条消息（`SystemPromptProjection.project()`：
		*    `inHistory` 为真时改为 `append`，为假时 `replace` 首节点并把后续节点清空）。
		*  - `toolUpdate: 'in-history'`
		*    —— 工具集变更以 `role:'developer'` 消息（`tool-addition` / `tool-removal`）随历史下发，
		*    声明列表本身保持"只增不减"（`content.ts` 的 `toolDeclarations()`：`in-history`
		*    分支**不删**条目；`addition-only` 分支会把移除的工具从列表里删掉 ⇒ 目录仍会变）。
		*
		* **不声明会怎样**：`toolDeclarations` 之外还有一条 —— 每次工具集变化都被判为
		* "必须开新请求序列"（`agent.ts`：`preparedCall?.toolUpdate === undefined && this.toolsChanged(...)`），
		* 于是固定头（工具目录）变化 ⇒ 本地投喂链的前缀判据失败 ⇒ 全量重发。
		* 真机证据（2026-10-14 解 82 个会话日志）：`role:"developer"` 17 处、
		* `tool-addition` 181、`tool-removal` 78，其中一条一次会话中途新增 10 个工具 ——
		* 这在未声明时每一条都会打断投喂链。
		*
		* ⚠️ 三项配套缺一不可，否则会造出新的缺陷（与 2026-10-02 那个 `role:'tool'` 同类）：
		*  ① 这里声明；② `src/protocol.ts` 的 `role === 'developer'` 分支渲染变更块；
		*  ③ `buildToolSection()` 把 `deferLoading` 的工具挡在固定头之外。
		*
		* ⚠️ harness 会**校验**这两个字段（`llm/src/index.ts`：非法值直接抛
		* `adapter returned invalid system prompt update mode`），拼错比不写更糟。
		*/
		systemPromptUpdate: "in-history",
		toolUpdate: "in-history"
	};
}
/**
* 解析模型：命中目录直接用；命中旧档位（expert/vision）按别名回退到对应档位，
* 但**保留请求时的 id** —— 运行时要求 resolveModel 返回的 id 必须与请求一致
* （INVALID_MODEL_INFO），否则历史会话里的旧档位选择会直接报错。
*/
function resolveSpec(model) {
	const requested = String(model ?? "");
	const direct = MODEL_SPECS.find((spec) => spec.id === requested);
	if (direct) return direct;
	const alias = LEGACY_ALIASES[requested];
	if (alias) {
		const mapped = MODEL_SPECS.find((spec) => spec.id === alias);
		if (mapped) return mapped;
	}
	return MODEL_SPECS[0];
}
/** 解析本次请求的思考开关。 */
function resolveThinking(options, spec) {
	if (options?.purpose === "session-title" || options?.purpose === "compaction") return { thinkingEnabled: false };
	if (!spec.configurableThinking) return { thinkingEnabled: spec.thinking };
	const effort = options?.reasoningEffort;
	if (effort === void 0) return { thinkingEnabled: spec.thinking };
	if (effort === EFFORT_OFF) return { thinkingEnabled: false };
	if (effort === EFFORT_LOW || effort === EFFORT_HIGH || effort === EFFORT_MAX) return { thinkingEnabled: true };
	throw new AdapterLlmError(`deepseek-web 不支持 reasoning effort "${String(effort)}"`, "UNSUPPORTED_REASONING_EFFORT");
}
/**
* 出现在末尾即「明显还有下文」的标点：列举 / 分句写到一半停了。
* 正常写完的回答**不可能**以这些收尾（它们是分隔符，不是终止符）。
*
* 0.1.66 补：`；`（全角分号）与 `、`（顿号）在旧实现里都落到了「非标点字符」那条兜底规则上，
* 被判成完整 —— 而这两个恰恰是最强的「没写完」信号（列举到一半、分句列到一半）。
* 实测（源码函数直接求值）旧行为：`；` → false、`、` → false，而 `，`/`：`/`;` → true，
* 同一个文件里两套标准。
*/
const MID_SENTENCE_TAIL = /* @__PURE__ */ new Set([
	"，",
	"、",
	"；",
	"：",
	",",
	";",
	":"
]);
/**
* 出现在末尾即视为「正常收尾」的标点。
*
* ⚠️ `…` 放在这里是**刻意的取舍**：省略号既可能是"话没说完"，也可能是作者有意的收束语气，
* 两种都常见。判 true 会让一句正常收尾的话被要求"接着写"（模型容易重复一遍），
* 感知上比偶发漏判更打扰，所以保守放行。真被服务端切断（无 FINISHED）时走 `cutByServer`，
* 不依赖这条判据。
*/
const COMPLETE_TAIL = /* @__PURE__ */ new Set([
	"。",
	"！",
	"？",
	"!",
	"?",
	"…",
	"）",
	")",
	"】",
	"》",
	"」",
	"』",
	"\"",
	"”",
	"’"
]);
/**
* 启发式：正文是否「在句中被截」。
* 判据（尾部最后一个非空白字符）：
*  - 是 CJK 汉字/字母/数字（没有任何标点收尾）→ 大概率被截；
*  - 是 markdown 强调标记（`**` / `__`）→ 被截在标记中间；
*  - 是逗号/顿号/分号/冒号 → 明显未完。
*  正常结束的正文几乎总以句号/问号/感叹号/右引号/右括号/代码块收尾/表格行结尾出现。
*
* ⚠️ 这是启发式，**只在"明显没写完"时才敢返回 true**：误判 true 只是白发一次续写请求，
* 误判 false 却是用户直接丢内容 —— 两种代价不同，所以判据本身要能读懂「分隔符 vs 终止符」。
*/
function looksMidSentence(text) {
	const trimmed = text.trimEnd();
	if (trimmed.length === 0) return false;
	if (trimmed.length < 40) return false;
	const last = trimmed[trimmed.length - 1];
	if (last === "*" || last === "_" || last === "#" || last === "~" || last === "`") return trimmed.endsWith("**") || trimmed.endsWith("__");
	if (MID_SENTENCE_TAIL.has(last)) return true;
	if (COMPLETE_TAIL.has(last)) return false;
	return /[a-zA-Z0-9\u4e00-\u9fff\u3040-\u30ff]/.test(last);
}
/**
* 自动续写只对**用户可见的回答**（purpose === 'chat'）生效。
*
* F26（2026-09-14 实测）：标题生成 / 上下文压缩这类内部调用天然**不以标点收尾**
* （标题就是"以汉字结尾"），于是 `looksMidSentence` 对它**恒为真** →
* 每轮都被判成"句中被截" → 自动发起续写、要求模型"接着写" → 模型把标题重复一遍，
* 直到续写额度用尽。结果标题变成重复垃圾：实测 13 个会话里 **11 个**中招 ——
* `"在吗在吗在吗"`、`"AI助手的记忆功能"×3`、`"安装 archify skills"×3`、
* `"TCP 三次握手原因解析"×3` …（只有走 fallback 的两个标题是正常的）。
*
* 续写的本意是"帮用户把被截断的回答写完整"，对内部短文本没有意义，所以按用途白名单收口：
* 只有 `chat`（或未指定）才续写 —— 将来新增别的内部用途也不会再踩进来。
*/
function allowsAutoContinue(purpose) {
	return purpose === void 0 || purpose === null || purpose === "" || purpose === "chat";
}
/**
* 交给 dsh-llm 的**重试策略**（`LlmAdapter.providerRetryPolicy` 的返回值）。
*
* 🔴 为什么必须显式声明、**不能返回 undefined**：不声明就用 dsh-llm 的默认策略，其中
* `maxDelayMs = 10_000`；而我们的限流退避是 **40~117s**。normal 模式下策略一旦发现
* 「提供方要的延迟 > maxDelayMs」就**直接放弃重试**（`return next()`）⇒ 整轮以 error 结束、
* 用户得手点「继续」。
*
* 实测 2026-09-27 14:35:32（会话日志原文）：
*   `failure:{code:"RATE_LIMIT", providerRetryAfterMs:49208}` → 默认上限 10s
*   ⇒ **一次都没重试**，`turn/end` 直接是 error。这就是"自动换号了、但还得我发继续"的根因。
*
* 声明之后：提供方要的延迟 ≤ `maxDelayMs` 会被**照单等待并重试**（同一个打开的轮次里重跑
* 失败步骤，历史保持一致），任务自己接下去 —— 重发时"自动换号"的检查点还会换上可用账号。
*
* ---
*
* 🔴🔴 **形状必须是「扁平」的，不能包一层 `backoff`**（0.6.3 就栽在这上面，0.6.5 修）：
*
* dsh-llm 的取法是 `adapter.providerRetryPolicy(provider) ?? resolveRetryPolicy(undefined, …)`
* —— 我们一返回对象，右边的 `resolveRetryPolicy` **就不会执行**，也就**没人把
* `backoff: {…}` 展开成扁平字段**。而运行期的消费方（`dsh-llm-retry`）读的是扁平字段：
*
*   ```js
*   retryPolicyKey(policy)  → [policy.mode, policy.maxRetries, […], policy.initialDelayMs,
*                              policy.maxDelayMs, policy.jitterRatio]
*   localDelay(config, …)   → config.initialDelayMs / config.maxDelayMs / config.jitterRatio
*   ```
*
* 写成嵌套时的实况（DSH 会话日志里 `llm/retry` 事件的 `policyKey`）：
*   `["normal",5,[…],null,null,null]` ← 后三项全是 null，即三个字段 **undefined**
* ⇒ 两个后果，第二个是致命的：
*   ① `providerRetryAfterMs > maxDelayMs` 变成 `2000 > undefined` = false ⇒ **"要不要放弃"这条
*      判断彻底失效**（长封禁的解除时间也会被照单等下去）；
*   ② 失败**不带** provider 延迟时走 `localDelay()`，`initialDelayMs * 2**n` = `NaN`
*      ⇒ `delayMs: NaN` ⇒ DSH 写会话事件时校验拒收（`walkJsonValue` 拒绝非有限数）
*      ⇒ 整轮以 **`UNKNOWN: session event "llm/retry" carries non-JSON-serializable data`** 死掉。
*      实测 2026-09-27 17:33:51（用户以为是"模型自己停了"）。
*
* ⇒ 结论：**要么返回扁平策略（本实现），要么干脆返回 `undefined` 走 dsh-llm 自己的默认策略**
* （`resolveRetryPolicy` 会替我们规范化）。半吊子的中间形态最危险。
* `tests/check-llm-retry.mjs` 守这条：断言扁平键齐全、无 `backoff` 嵌套、且 `localDelay` 算得出有限值。
*
* 取值理由：
* - `initialDelayMs` = `FAILOVER_RETRY_MS`：本地退避起点与"能换号"那条路一致；
* - `maxDelayMs` = `MAX_THROTTLE_RETRY_MS`（117s）：**必须 ≥ 我们可能上报的最大退避**，
*   否则又回到"要等太久 ⇒ 放弃"。`tests/check-llm-retry.mjs` 守这个不变量；
* - `maxRetries` = 5（与 dsh-llm 默认一致）：**有界** —— 避免账号真被封时无限打请求。
*   想更激进可以调大，或改 `mode: 'always'`（无尝试上限）；那会在坏账号上一直重试，默认不开；
* - `retryableCodes` 与 dsh-llm 默认一致（含 `RATE_LIMIT`、`EMPTY_RESPONSE`）—— 我们只抛这几个码。
*/
const RETRY_POLICY = Object.freeze({
	mode: "normal",
	maxRetries: 5,
	retryableCodes: Object.freeze([
		"EMPTY_RESPONSE",
		"AUTH",
		"RATE_LIMIT",
		"SERVER",
		"TIMEOUT",
		"TRANSPORT"
	]),
	initialDelayMs: FAILOVER_RETRY_MS,
	maxDelayMs: MAX_THROTTLE_RETRY_MS,
	jitterRatio: .2
});
/** 构造 deepseek-web 适配器（鸭子类型满足 LlmAdapter 契约，无需继承）。 */
function createAdapter(deps) {
	const logger = deps.config.logger;
	const runStream = deps.streamCompletion ?? streamWebCompletion;
	const uploadImage = deps.uploadImage ?? uploadImageFile;
	const gate = deps.gate ?? createRequestGate({
		allowConcurrent: deps.config.allowConcurrent === true,
		minIntervalMs: deps.config.minRequestIntervalMs ?? 2e3,
		logger
	});
	const adapter = {
		providerInfo(provider) {
			return {
				id: provider,
				name: "DeepSeek 网页版（免费）"
			};
		},
		/**
		* 重试策略：**必须显式给**（理由见 `RETRY_POLICY` 的注释）——
		* 返回 `undefined` 会落到 dsh-llm 的默认上限 10s，而我们的限流退避是 40~117s，
		* 于是"要等太久 ⇒ 放弃重试 ⇒ 用户手点继续"。
		*/
		providerRetryPolicy(_provider) {
			return RETRY_POLICY;
		},
		/**
		* 图片请求计价：本路由不声明 → undefined（消费者回落到自己的中性估算）。
		*
		* ⚠️ 这个方法**必须有**，不是可选装饰：dsh-llm 的适配器注册表在计量/压缩路径上**无条件**转调
		* `adapter.imageRequestPricing(provider, model)`（见 app.asar 内 LlmAdapterRegistry.imageRequestPricing）。
		* 而本适配器是鸭子类型的**普通对象**、不继承 `LlmAdapter` 基类，基类里那个「默认返回 undefined」的实现
		* 我们拿不到 → 缺了它就抛 `... .imageRequestPricing is not a function`，
		* 于是 basic-compaction-engine 每一步压缩都失败（实测 2026-09-10：69 次，压缩**静默失效**，
		* 长会话不再自动压缩，且只留一条 warn）。
		*
		* 契约：必须**同步、无 I/O**（token meter 每次测量都会调）。
		*/
		imageRequestPricing(_provider, _model) {},
		listModels(provider) {
			return Promise.resolve(MODEL_SPECS.map((spec) => modelInfoFor(provider, spec)));
		},
		resolveModel(provider, model) {
			return Promise.resolve(resolvedModelInfo(provider, resolveSpec(model), String(model ?? ""), deps.config.contextWindow));
		},
		/**
		* 运行时契约（dsh-llm 0.1.2-rc.1）：dispatch 前先取「精确模型元数据 + 该次调用的 stream」。
		* 返回的 stream 接收运行时补齐后的 options。
		*/
		prepareCall(provider, model, _signal) {
			const spec = resolveSpec(model);
			return Promise.resolve({
				model: resolvedModelInfo(provider, spec, String(model ?? ""), deps.config.contextWindow),
				stream: (options) => gatedStream(options)
			});
		},
		stream(options) {
			return gatedStream(options);
		}
	};
	/** 图片上传缓存：按账号作用域 + TTL + 条数封顶（见 ImageUploadCache 的说明）。 */
	const uploadCache = new ImageUploadCache();
	/**
	* 上一次请求**实际引用**了哪几张图（attachmentId 集合）。
	* 用途只有一个：请求被服务端以 `code 9 / invalid ref file id` 拒掉时，
	* 知道该清掉缓存里哪几条，好让重试时重新上传（见 streamWithImageFallback）。
	*/
	let lastImageKeys = /* @__PURE__ */ new Set();
	/**
	* 上一次**已经上屏过**的截断规模（保留数 + 当时被略过的份数）。
	*
	* 为什么要它：只要历史里的图片内容超过上限，`uploadRequestImages` 每轮都会算出同一条提示 ——
	* 实测 19 分钟里连着上屏 **52 次**（2026-09-21 那个 drawio 配图会话），用户直接问
	* "为啥每次都这么多提示"。同一件事说一遍就够了，重复的只写日志。
	*
	* 🔴 0.1.81 修正了抑制的粒度。0.1.79 用的是 `总条数:保留数` 这个**精确签名**，
	* 而"总条数"几乎每轮都在涨 —— 模型每 `read_image` 一次就多一条内容 ⇒ 签名变了 ⇒
	* 提示照旧每轮上屏（2026-09-22 现场：29 份 → 30 份又来一遍，用户说"频率还是有点高"）。
	* 改成**阶梯**：首次必说明；之后只有"被略过的份数"比上次翻倍（且至少再多 `TRIM_NOTICE_FLOOR`
	* 份）才再说一次。这样一条会话里它是 O(log n) 次，而不是 O(n) 次。
	* 保留数变了（用户改了 `maxRefImages`）⇒ 情况本身变了，重新说明一次。
	*/
	let lastTrimNotice;
	/**
	* 把请求里出现的图片全部上传到网页端并返回 file_id 列表。
	* 失败不致命：记日志后跳过该图（prompt 里仍有 [image attached] 标记，模型会知道有图但看不到）。
	* 但**取消**要照常传播 —— 用户点了停止就不该继续传图，也不该把它降级成"纯文本继续跑"。
	*/
	async function uploadRequestImages(auth, messages, signal) {
		signal?.throwIfAborted();
		uploadCache.useScope(auth.token);
		const scope = uploadCache.currentScope();
		const refs = collectImageRefs(messages);
		if (refs.length === 0) return {
			ids: [],
			keys: [],
			keptKeys: /* @__PURE__ */ new Set()
		};
		const seen = /* @__PURE__ */ new Set();
		const unique = [];
		for (const ref of refs) {
			const key = String(ref?.attachmentId ?? "");
			if (!key || seen.has(key)) continue;
			seen.add(key);
			unique.push(ref);
		}
		if (unique.length === 0) return {
			ids: [],
			keys: [],
			keptKeys: /* @__PURE__ */ new Set()
		};
		if (!deps.readImage) {
			logger?.warn?.("deepseek-web: 收到图片但附件服务不可用（ctx.attachments），图片被忽略");
			return {
				ids: [],
				keys: [],
				keptKeys: /* @__PURE__ */ new Set(),
				notice: imageNotice(unique.length, "宿主没有提供附件读取能力（ctx.attachments）")
			};
		}
		const maxRefImages = deps.config.maxRefImages ?? 24;
		const overLimit = maxRefImages > 0 && unique.length > maxRefImages;
		const kept = overLimit ? unique.slice(-maxRefImages) : unique;
		const dropped = unique.length - kept.length;
		const trimNotice = overLimit && dropped >= nextTrimNoticeThreshold(lastTrimNotice, kept.length) ? imageTrimNotice(unique.length, dropped, kept.length) : void 0;
		if (trimNotice) lastTrimNotice = {
			kept: kept.length,
			dropped
		};
		if (overLimit) logger?.info?.(`deepseek-web: 本请求的图片共 ${unique.length} 张，超过上限 ${maxRefImages} ⇒ 只发最近的 ${kept.length} 张（较早的 ${unique.length - kept.length} 张本轮略过）`);
		uploadCache.prune();
		const ids = [];
		const failures = [];
		let attempted = 0;
		let skippedByAuth = 0;
		/** 真的进了 `ref_file_ids` 的那些 key —— 提示里的 `[image attached]` 只能写在这些图上。 */
		const sentKeys = /* @__PURE__ */ new Set();
		/** 与 `ids` **同序平行**的 key 数组 —— webapi 的 sentRefIds 按 key 记账需要这个对应关系。 */
		const sentKeyList = [];
		for (const ref of kept) {
			signal?.throwIfAborted();
			const key = String(ref?.attachmentId ?? "");
			const cached = uploadCache.get(key, Date.now(), scope);
			if (cached) {
				ids.push(cached);
				sentKeys.add(key);
				sentKeyList.push(key);
				continue;
			}
			attempted += 1;
			try {
				const stored = await deps.readImage(ref, signal);
				const mediaType = stored.mediaType || String(ref.mediaType ?? "image/png");
				const uploadedFile = await uploadImage(auth, {
					data: stored.data,
					mediaType,
					name: imageUploadName(stored.name ?? ref.name, mediaType)
				}, signal);
				uploadCache.set(key, uploadedFile.fileId, Date.now(), scope);
				ids.push(uploadedFile.fileId);
				sentKeys.add(key);
				sentKeyList.push(key);
			} catch (error) {
				if (signal?.aborted) throw error;
				const message = String(error?.message ?? error);
				failures.push(message);
				logger?.warn?.(`deepseek-web: 图片上传失败（已降级为纯文本）：${message}`);
				if (error?.code === "AUTH") {
					skippedByAuth = kept.length - attempted;
					logger?.warn?.(`deepseek-web: 图片上传遭遇授权失败，剩余 ${skippedByAuth} 张不再尝试`);
					break;
				}
			}
		}
		const notices = [];
		if (trimNotice) notices.push(trimNotice);
		if (failures.length > 0) notices.push(imageNotice(failures.length, failures[0], skippedByAuth));
		return {
			ids,
			keys: sentKeyList,
			keptKeys: sentKeys,
			...notices.length > 0 ? { notice: notices.join("") } : {}
		};
	}
	/**
	* 图片没能送进模型时的用户可见告知。
	*
	* 为什么必须写进回答：旧实现只 `logger.warn` 然后降级成纯文本，**界面上一声不响** ——
	* 用户会以为「模型看不懂图」，而实际上是图根本没发出去（2026-09-15 实测：本机 09-14
	* 有 36 次上传被服务端以 code 9 unsupported file type 拒绝，当轮 completion 正常
	* FINISHED，界面上看不到任何异常）。模型对外的 `inputModalities` 声明了 image，
	* 丢了却不告知，等于让用户对着一个「假装收到了」的输入提问。
	*
	* 与 F28 同一个原则：只要是「本该处理、但被丢弃」的输入，就必须显式说出来。
	*
	* `skipped`（0.1.80）：授权失效导致中途放弃时，**必须把"剩下的根本没试"说出来**。
	* 否则文案只报 `count`（实际只有第一张），用户会以为"只丢了一张图"、继续等结果，
	* 而真实情况是这一轮的图几乎全废了、且凭证已经不能用。
	*/
	function imageNotice(count, reason, skipped = 0) {
		return `\n⚠️ [deepseek-web] 有 ${count} 张图片没能传给模型（${reason.length > 120 ? `${reason.slice(0, 120)}…` : reason}）${skipped > 0 ? `；第一张被拒后即中止，剩余 ${skipped} 张未再尝试（授权失效是全局的，继续重试只是白跑请求）` : ""}，本轮回答只基于文字内容。\n`;
	}
	/**
	* 「本轮只带了最近 N 张图」的告知语。
	*
	* ⚠️ 措辞刻意**不带警告符号、也不用「没能」** —— 这是一次**正常的长度控制**，不是失败。
	* 用报错的口吻会让人以为出了问题，而在弄清原因之前，他很可能就把一个本可以继续用的会话丢掉了
	* （这正是 code 10 最恶劣的地方：会话看起来「坏了」，用户唯一出路是丢掉全部上下文）。
	* 所以这句里明确写了「不是错误」。
	*
	* 与上面那条的分工：那条讲「图发失败」（要警惕），这条讲「图按策略没发」（正常）。
	*/
	function imageTrimNotice(total, dropped, kept) {
		return `\n[deepseek-web] 本轮只带了最近 ${kept} 份图片内容，更早的 ${dropped} 份未随请求发送（历史累计 ${total} 份）。这里的「份」是**图片内容条目**、不是你贴的张数 ——模型每读一次图就会多算一条，所以它远多于你亲手贴的张数。网页端对单次请求能引用的图片数有上限，超了整轮都会被拒，因此按时间留最近的这些。正常的内容控制，不是错误。
`;
	}
	/**
	* 图片引用被服务端拒绝时的降级重试（0.1.78）。
	*
	* `code 9 / invalid ref file id` 的恶劣之处是「**带上图就失败**」：图留在 DSH 的消息历史里，
	* 之后每一轮都会重新收集、重新引用、再撞一次 —— 用户除了丢掉整个会话没有别的出路。
	* 所以给它两级自救，每级各只做一次：
	*   ① 丢掉那几条上传缓存 → 重新上传拿新 file_id → 重发
	*   ② 仍被拒 → **不带任何图片**重发，至少让这一轮继续下去（正文里会告知）
	*
	* ⚠️ **只在一次都没吐出内容时才敢重试**：generator 一旦 yield 过，调用方已经收到那部分，
	* 撤回不了（会变成重复输出）。好在服务端的引用校验发生在生成之前，命中这条错误时
	* 一定还没有任何输出 —— `yielded` 守卫是第二道保险，不是判据本身。
	*/
	async function* streamWithImageFallback(options) {
		let attempt = 0;
		let current = options;
		while (true) {
			let yielded = false;
			const inner = streamImpl(current);
			try {
				while (true) {
					const step = await inner.next();
					if (step.done === true) return;
					yielded = true;
					yield step.value;
				}
			} catch (error) {
				if (!canRetryImageReject(error, yielded, attempt)) throw error;
				attempt += 1;
				current = attempt === 1 ? {
					...options,
					__retryImages: true
				} : {
					...options,
					__skipImages: true
				};
				logger?.warn?.(attempt === 1 ? "deepseek-web: 图片引用被服务端拒绝（code 9）—— 丢掉那几张的上传缓存，重新上传后重试一次" : "deepseek-web: 重新上传后图片引用仍被拒（code 9）—— 本轮改为不带图片重发");
			}
		}
	}
	/**
	* streamImpl 的闸门外壳：拿到许可后才真正开始请求，流结束（含被中断/抛错）才释放。
	*
	* ⚠️ 许可在 generator 体**内部**获取 —— 只有真正开始迭代（第一次 next()）才占位，
	* 消费者拿了 generator 却没迭代时不会泄漏名额；流被 abort 时 finally 一定会释放。
	*/
	async function* gatedStream(options) {
		const purpose = typeof options?.purpose === "string" && options.purpose ? options.purpose : "chat";
		try {
			await deps.maybeAutoSwitch?.();
		} catch {}
		const release = await gate.acquire(purpose, options?.signal);
		const startedAt = Date.now();
		const accountIdAtStart = deps.currentAccountId?.();
		let reported = false;
		/**
		* 捕获本轮适配器算出的 token 数（就是下面 yield 出去的 `usage` 事件）。
		* 为什么在这里抓而不是让 streamImpl 再算一遍：**同一组数只能有一个来源**，
		* 两处各算一次迟早会漂（本地统计说 1000、界面用量说 980 这种事最难查）。
		*/
		let capturedTokens;
		/** 上报一次结果。钩子是宿主给的，它自己负责不抛错；这里再兜一层，别让它影响调用。 */
		const report = (info) => {
			if (reported) return;
			reported = true;
			try {
				deps.noteCall?.({
					purpose,
					ms: Date.now() - startedAt,
					accountId: accountIdAtStart,
					...typeof options?.model === "string" && options.model ? { model: options.model } : {},
					...capturedTokens ? { tokens: capturedTokens } : {},
					...info
				});
			} catch {}
		};
		try {
			for await (const event of streamWithImageFallback(options)) {
				if (event?.type === "usage" && event.usage) {
					const input = Number(event.usage.inputTokens);
					const output = Number(event.usage.outputTokens);
					if (Number.isFinite(input) && Number.isFinite(output)) capturedTokens = {
						inputTokens: input,
						outputTokens: output,
						serverTotal: event.usage.serverTotal === true,
						...Number.isFinite(event.usage.reasoningTokens) ? { reasoningTokens: Number(event.usage.reasoningTokens) } : {}
					};
				}
				yield event;
			}
			report({ ok: true });
		} catch (error) {
			report({
				ok: false,
				...typeof error?.code === "string" ? { code: error.code } : {},
				...typeof error?.message === "string" ? { message: error.message.slice(0, 300) } : {},
				...Number.isFinite(error?.mutedUntilMs) ? { mutedUntilMs: error.mutedUntilMs } : {},
				...error?.failure?.rateLimitKind === "throttled" || error?.rateLimitKind === "throttled" ? { throttled: true } : {}
			});
			throw error;
		} finally {
			release();
		}
	}
	async function* streamImpl(options) {
		const auth = deps.getAuth();
		if (!hasUsableAuth(auth)) throw new AdapterLlmError("尚未登录 DeepSeek 网页版：请在「设置 → DeepSeek 网页登录」里用浏览器窗口登录，或手动粘贴 userToken。", "MISSING_CREDENTIAL");
		const stale = staleAuthMessage(auth);
		if (stale) {
			const canSwap = deps.canFailover?.("auth") === true;
			logger?.warn?.(`deepseek-web: 跳过请求 —— 该账号登录态已被判定失效（${stale}）` + (canSwap ? "；将自动换到另一个可用账号重试" : "；没有可换的账号，需手动切换或重新登录"));
			throw new AdapterLlmError(canSwap ? `这个账号的登录态已失效（${stale}），本次请求没有发出 —— 正在自动换到另一个可用账号重试……` : `这个账号的登录态已失效（${stale}），本次请求没有发出。请在「设置 → DeepSeek 网页登录」用浏览器窗口重新登录该账号，或点该账号行上的「切换」换一个能用的号；若确认它其实还能用，点「校验全部」重新确认一次即可（只读探活，不消耗额度）。`, "AUTH", { providerRetryAfterMs: canSwap ? AUTH_FAILOVER_RETRY_MS : AUTH_GIVEUP_RETRY_MS });
		}
		const spec = resolveSpec(String(options?.model ?? ""));
		const { thinkingEnabled } = resolveThinking(options, spec);
		if (options?.__retryImages === true && lastImageKeys.size > 0) {
			const removed = uploadCache.invalidate(lastImageKeys);
			lastImageKeys = /* @__PURE__ */ new Set();
			logger?.warn?.(`deepseek-web: 已丢弃 ${removed} 条上传缓存（它们对应的 file_id 被服务端拒绝过）`);
		}
		const uploaded = options?.__skipImages === true ? {
			ids: [],
			keys: void 0,
			keptKeys: void 0,
			notice: void 0
		} : await uploadRequestImages(auth, options?.messages, options?.signal);
		if (uploaded.keptKeys) lastImageKeys = uploaded.keptKeys;
		const refFileIds = uploaded.ids;
		let promptParts = serializePromptParts({
			system: options?.system,
			messages: options?.messages ?? [],
			tools: options?.tools ?? [],
			maxChars: deps.config.maxPromptChars ?? 4e5,
			serialToolCalls: deps.config.serialToolCalls !== false,
			keptImageKeys: uploaded.keptKeys
		});
		const prompt = promptParts.full;
		const knownNames = new Set((options?.tools ?? []).map((tool) => String(tool?.name ?? "")));
		/**
		* 🔴 2026-11-04：把**这一轮真的下发的工具 schema** 交给解析器 —— 扁平形态
		* （`{"name":"write","file_path":…}`）只接受 schema 声明过的键，`meta` 之类信封字段
		* 不再混进 arguments。schema 缺失/未知工具仍保持宽松（未知工具要照实执行、让运行器报错）。
		*/
		const toolParamNames = collectToolParamNames(options?.tools ?? []);
		let filter = new ToolCallStreamFilter(knownNames, toolParamNames);
		let reasoningSanitizer = new ReasoningSanitizer();
		let echoGuard = new TranscriptEchoGuard();
		let systemMarkerFilter = new SystemMarkerStreamFilter();
		let boilerplate = new BoilerplateFilter();
		let nextIndex = 0;
		let textBlock = null;
		let textStarted = false;
		let reasoningBlock = null;
		let reasoningStarted = false;
		let toolCallCount = 0;
		let finishReason;
		const usageRounds = [];
		let rejectedProtocol = "";
		let rejectedReason;
		/**
		* 🔴 0.6.39：本轮**至少有一个调用是围栏包裹的**（模型照 0.6.38 的新协议发）。
		*
		* **为什么必须记**：0.6.38 换了协议格式，但**无法验证模型听不听话** ——
		* 裸 JSON 走 fallback 路径同样能执行成功，而我们的轮次**不落 DSH 会话日志**
		* （走插件 → 网页端），`~/.dsh/sessions/` 里查不到原文。
		* ⇒ 只能在解析时记这一笔，由 `webapi` 写进 `feed-decisions.jsonl`。
		*
		* 三态（与 `rejectedProtocol` 同一套模式）：
		*  - `'fenced'`  = 模型照新协议发了围栏
		*  - `'bare'`    = 模型没听话，发的是裸 JSON/XML（走 fallback，功能正常但没验证到围栏）
		*  - `undefined` = 本轮没有发出任何调用（没数据，别当成 false）
		*/
		let callShape;
		let echoedTranscript = false;
		/** 被回声守卫砍掉后半段时追加的告知字符数（从 usage 估算里扣掉，别当成模型的输出）。 */
		let echoNoticeChars = 0;
		/** 本轮是否剥掉了网页端免责声明（`本回答由 AI 生成…`）。 */
		let disclaimerStripped = false;
		const openText = () => {
			if (!textBlock) textBlock = {
				index: nextIndex++,
				text: ""
			};
			return textBlock;
		};
		const openReasoning = () => {
			if (!reasoningBlock) reasoningBlock = {
				index: nextIndex++,
				text: ""
			};
			return reasoningBlock;
		};
		const emitCalls = function* (calls, fenced) {
			if (calls.length > 0) callShape = fenced ? "fenced" : "bare";
			for (const call of calls) {
				const index = nextIndex++;
				toolCallCount += 1;
				yield {
					type: "block-start",
					index,
					blockType: "tool-call"
				};
				yield {
					type: "tool-call-delta",
					index,
					id: call.id,
					name: call.name,
					argumentsDelta: call.arguments
				};
				yield {
					type: "block-end",
					index,
					block: {
						type: "tool-call",
						id: call.id,
						name: call.name,
						arguments: call.arguments
					}
				};
			}
		};
		try {
			if (uploaded.notice) {
				const noticeBlock = openText();
				textStarted = true;
				yield {
					type: "block-start",
					index: noticeBlock.index,
					blockType: "text"
				};
				noticeBlock.text += uploaded.notice;
				yield {
					type: "text-delta",
					index: noticeBlock.index,
					text: uploaded.notice
				};
			}
			let rounds = 0;
			/** 本步已因「把工具程序写成正文」纠正过一次 —— 只给一次机会，别把请求密度打上去。 */
			let toolCallRetried = false;
			let currentPrompt = prompt;
			/** 本轮开始前已累计的正文长度（用来量出「这一轮到底吐了多少字」）。 */
			let textLenAtRoundStart = 0;
			/** 本轮开始的时刻（用来量出「这一轮到底跑了多久」）。 */
			let roundStartedAt = Date.now();
			for (;;) {
				let roundError;
				const roundUsage = {
					prompt: currentPrompt,
					outputChars: 0
				};
				usageRounds.push(roundUsage);
				finishReason = void 0;
				textLenAtRoundStart = textBlock?.text?.length ?? 0;
				roundStartedAt = Date.now();
				const chatLike = allowsAutoContinue(options?.purpose);
				try {
					for await (const event of runStream(auth, {
						prompt: currentPrompt,
						canFailover: deps.canFailover,
						...chatLike ? { promptParts: {
							head: promptParts.head,
							entries: promptParts.entries,
							transcript: promptParts.transcript,
							maxChars: deps.config.maxPromptChars ?? 4e5
						} } : {},
						onContextFeed: (report) => {
							logger?.info?.(report.reason === "chained" ? `deepseek-web: 上下文投喂=链式：本轮只发增量 ${report.promptChars} 字（历史由服务端维护${report.echoDropped > 0 ? `，另略过 ${report.echoDropped} 条模型回声` : ""}）` : report.reason === "mode-full" ? "deepseek-web: 上下文投喂=每轮全量：重发完整 prompt" : `deepseek-web: 链式投喂退回全量重发（原因=${report.reason}）`);
						},
						thinkingEnabled,
						modelType: spec.modelType,
						refFileIds: rounds === 0 ? refFileIds : [],
						refKeys: rounds === 0 ? uploaded.keys : [],
						signal: options?.signal,
						idleTimeoutMs: deps.config.idleTimeoutMs ?? 12e4,
						...deps.config.sessionReuseTurns !== void 0 ? { sessionReuseTurns: deps.config.sessionReuseTurns } : {},
						...typeof options?.sessionId === "string" && options.sessionId ? { dshSessionId: String(options.sessionId) } : {},
						onDeleteSession: deps.config.deleteWebSessions === false ? void 0 : (sessionId) => {
							if (deps.sessionCleaner) deps.sessionCleaner.schedule(auth, sessionId);
							else scheduleDeleteSession(auth, sessionId);
						},
						onDiscardSession: deps.config.deleteWebSessions === false ? void 0 : (sessionId) => {
							if (deps.sessionCleaner) deps.sessionCleaner.discard(auth, sessionId);
							else discardSession(auth, sessionId);
						}
					})) {
						if (event.kind === "thinking" || event.kind === "text") roundUsage.outputChars += event.text.length;
						if (event.kind === "thinking") {
							const clean = reasoningSanitizer.push(event.text);
							if (!clean) continue;
							const block = openReasoning();
							if (!reasoningStarted) {
								reasoningStarted = true;
								yield {
									type: "block-start",
									index: block.index,
									blockType: "reasoning"
								};
							}
							block.text += clean;
							yield {
								type: "reasoning-delta",
								index: block.index,
								text: clean
							};
							continue;
						}
						if (event.kind === "text") {
							const out = filter.push(event.text);
							const boiled = boilerplate.push(out.text);
							const guarded = echoGuard.push(boiled.text);
							if (guarded.echoed) echoedTranscript = true;
							const cleaned = systemMarkerFilter.push(guarded.text);
							if (cleaned.stripped) logger?.debug?.("deepseek-web: 已剥离伪系统标记（<ds_system>/<system>）");
							if (cleaned.text) {
								const block = openText();
								if (!textStarted) {
									textStarted = true;
									yield {
										type: "block-start",
										index: block.index,
										blockType: "text"
									};
								}
								block.text += cleaned.text;
								yield {
									type: "text-delta",
									index: block.index,
									text: cleaned.text
								};
							}
							if (out.calls.length > 0) yield* emitCalls(out.calls, out.fenced);
							continue;
						}
						if (event.kind === "status") {
							logger?.debug?.(`deepseek-web: status=${event.value}`);
							continue;
						}
						if (event.kind === "error") {
							if (isContextTooLong(event.message)) throw new AdapterLlmError(`DeepSeek 网页端上下文超限：${event.message}`, "CONTEXT_WINDOW_EXCEEDED");
							if (event.code === "RATE_LIMIT") {
								const throttled = event.rateLimitKind === "throttled";
								throw new AdapterLlmError(throttled ? "网页版限流：发得太频繁，稍后自动重试" : "网页版限流：同一账号同时只能生成一条消息，稍后自动重试", "RATE_LIMIT", {
									...event.retryAfterMs !== void 0 ? { providerRetryAfterMs: event.retryAfterMs } : {},
									...throttled ? { rateLimitKind: "throttled" } : {}
								});
							}
							throw new AdapterLlmError(`DeepSeek 网页端返回错误：${event.message}`, "PROVIDER_ERROR");
						}
						if (event.kind === "finish") {
							finishReason = event.reason;
							if (typeof event.totalTokens === "number" && Number.isSafeInteger(event.totalTokens) && event.totalTokens >= 0) roundUsage.total = event.totalTokens;
						}
					}
				} catch (error) {
					if (rounds > 0) {
						if (options?.signal?.aborted) throw new AdapterLlmError("deepseek-web 请求被调用方取消", "ABORTED", { cause: error });
						roundError = error instanceof AdapterLlmError ? error : new AdapterLlmError(`deepseek-web 自动续写失败：${error?.message ?? error}`, "TRANSPORT", { cause: error });
						logger?.warn?.(`deepseek-web: 自动续写第 ${rounds} 轮失败，保留已输出部分：${roundError.message}`);
					} else throw error;
				}
				const reasoningTail = reasoningSanitizer.flush();
				if (reasoningTail) {
					const block = openReasoning();
					if (!reasoningStarted) {
						reasoningStarted = true;
						yield {
							type: "block-start",
							index: block.index,
							blockType: "reasoning"
						};
					}
					block.text += reasoningTail;
					yield {
						type: "reasoning-delta",
						index: block.index,
						text: reasoningTail
					};
				}
				const drained = drainTextPipeline(filter, boilerplate, echoGuard, false);
				if (drained.echoed) echoedTranscript = true;
				if (drained.disclaimers > 0) disclaimerStripped = true;
				const markerPending = systemMarkerFilter.push(drained.text);
				const markerEnd = systemMarkerFilter.flush();
				const tailText = markerPending.text + markerEnd.text;
				if (markerPending.stripped || markerEnd.stripped);
				if (tailText) {
					const block = openText();
					if (!textStarted) {
						textStarted = true;
						yield {
							type: "block-start",
							index: block.index,
							blockType: "text"
						};
					}
					block.text += tailText;
					yield {
						type: "text-delta",
						index: block.index,
						text: tailText
					};
				}
				if (drained.calls.length > 0) yield* emitCalls(drained.calls, drained.fenced);
				if (drained.rejected) {
					dumpRejectedPayload(drained.rejected.raw, drained.rejected.mode, drained.rejected.reason ?? "unparsable", logger);
					logger?.warn?.(`deepseek-web: 工具调用${drained.rejected.mode === "xml" ? "（XML）" : ""}解析失败[${drained.rejected.reason ?? "unparsable"}]，已丢弃 ${drained.rejected.raw.length} 字符（原文不落盘；以下片段仅写入宿主日志）：` + drained.rejected.raw.slice(0, 2e3));
					if (rounds === 0) {
						rejectedProtocol = drained.rejected.raw;
						rejectedReason = drained.rejected.reason ?? "unparsable";
					} else {
						const notice = `\n[deepseek-web] 本次输出的一个工具调用因格式无法解析（${drained.rejected.reason ?? "unparsable"}）被丢弃，该调用未执行；请改用约定的 JSON 格式重发。\n`;
						const noticeBlock = openText();
						if (!textStarted) {
							textStarted = true;
							yield {
								type: "block-start",
								index: noticeBlock.index,
								blockType: "text"
							};
						}
						noticeBlock.text += notice;
						yield {
							type: "text-delta",
							index: noticeBlock.index,
							text: notice
						};
					}
				}
				const partial = textBlock?.text ?? "";
				const roundChars = partial.length - textLenAtRoundStart;
				const maxRounds = deps.config.maxContinuations ?? 2;
				const cutByServer = finishReason === void 0;
				const midSentence = looksMidSentence(partial);
				logger?.info?.(`deepseek-web: 第 ${rounds + 1} 轮流结束：[本轮 ${roundChars} 字 / 累计 ${partial.length} 字 / 耗时 ${Date.now() - roundStartedAt}ms] finish=${finishReason ?? "(无 FINISHED → 服务端截断)"}${midSentence ? "，尾部是句中" : ""}${roundChars === 0 && rounds === 0 ? toolCallCount > 0 ? "（本轮正文 0 字，但已提取到工具调用 —— 正常形态）" : "（本轮正文 0 字、且无工具调用 —— 内容可能全在思考通道）" : ""}`);
				const eligible = allowsAutoContinue(options?.purpose) && roundError === void 0 && deps.config.autoContinue !== false && rounds < maxRounds && toolCallCount === 0 && !options?.signal?.aborted && partial.length > 0 && roundChars > 0 && (midSentence || cutByServer);
				const unexecutedProgram = !eligible && allowsAutoContinue(options?.purpose) && roundError === void 0 && deps.config.autoContinue !== false && rounds < maxRounds && toolCallCount === 0 && !toolCallRetried && !options?.signal?.aborted && partial.length > 0 && looksLikeUnexecutedToolProgram(partial);
				if (!eligible && !unexecutedProgram) break;
				rounds += 1;
				if (unexecutedProgram) toolCallRetried = true;
				logger?.info?.(unexecutedProgram ? `deepseek-web: 本轮把工具程序写进了正文（零工具调用），已要求它改发工具调用（第 ${rounds}/${maxRounds} 轮）……` : `deepseek-web: 回答疑似在句中被截，自动续写（第 ${rounds}/${maxRounds} 轮）……`);
				promptParts = serializePromptParts({
					system: options?.system,
					messages: [
						...options?.messages ?? [],
						{
							role: "assistant",
							content: [{
								type: "text",
								text: partial
							}]
						},
						{
							role: "user",
							content: [{
								type: "text",
								text: unexecutedProgram ? TOOL_CALL_RETRY_INSTRUCTION : CONTINUE_INSTRUCTION
							}]
						}
					],
					tools: options?.tools ?? [],
					maxChars: deps.config.maxPromptChars ?? 4e5,
					serialToolCalls: deps.config.serialToolCalls !== false
				});
				currentPrompt = promptParts.full;
				filter = new ToolCallStreamFilter(knownNames, toolParamNames);
				reasoningSanitizer = new ReasoningSanitizer();
				echoGuard = new TranscriptEchoGuard();
				systemMarkerFilter = new SystemMarkerStreamFilter();
				boilerplate = new BoilerplateFilter();
			}
		} catch (error) {
			if (error instanceof AdapterLlmError) throw error;
			if (options?.signal?.aborted) throw new AdapterLlmError("deepseek-web 请求被调用方取消", "ABORTED", { cause: error });
			throw new AdapterLlmError(`deepseek-web 流失败：${error?.message ?? error}`, "TRANSPORT", { cause: error });
		}
		if (echoedTranscript && toolCallCount === 0 && textBlock && textBlock.text.length > 0) {
			const echoNotice = "\n\n[deepseek-web] 本轮有一部分「历史回放格式」的内容被过滤（未上屏），回答可能因此不完整。\n";
			textBlock.text += echoNotice;
			echoNoticeChars = 54;
			yield {
				type: "text-delta",
				index: textBlock.index,
				text: echoNotice
			};
		}
		if (reasoningBlock) yield {
			type: "block-end",
			index: reasoningBlock.index,
			block: {
				type: "reasoning",
				text: reasoningBlock.text
			}
		};
		if (textBlock) yield {
			type: "block-end",
			index: textBlock.index,
			block: {
				type: "text",
				text: textBlock.text
			}
		};
		const outputChars = (textBlock?.text?.length ?? 0) + (reasoningBlock?.text?.length ?? 0) - echoNoticeChars;
		let inputTokens = 0, outputTokens = 0;
		let serverTotal = usageRounds.length > 0;
		for (const round of usageRounds) {
			const estimateOutput = Math.ceil(round.outputChars / 3.2);
			if (round.total !== void 0) {
				const output = Math.min(round.total, estimateOutput);
				outputTokens += output;
				inputTokens += round.total - output;
			} else {
				serverTotal = false;
				outputTokens += estimateOutput;
				inputTokens += estimateTokens(round.prompt);
			}
		}
		yield {
			type: "usage",
			usage: {
				inputTokens,
				outputTokens,
				serverTotal,
				...reasoningBlock ? { reasoningTokens: Math.min(outputTokens, estimateTokens(reasoningBlock.text)) } : {}
			}
		};
		if (toolCallCount > 0) {
			noteCallShape(callShape ?? "none", logger);
			yield {
				type: "finish",
				reason: { kind: "tool-calls" },
				callShape
			};
			return;
		}
		const hasVisibleText = (textBlock?.text?.length ?? 0) > 0;
		if (echoedTranscript) logger?.warn?.("deepseek-web: 模型回声了「对话转写格式」（[Tool Result for …] / User: / Assistant: 等），该段已丢弃、不上屏");
		if (disclaimerStripped) logger?.info?.("deepseek-web: 已剥离网页端免责声明（本回答由 AI 生成，内容仅供参考，请仔细甄别）");
		if (echoedTranscript && !hasVisibleText && toolCallCount === 0) {
			yield {
				type: "finish",
				reason: {
					kind: "error",
					failure: {
						message: "DeepSeek 网页端把「对话转写格式」当成回答输出了（已丢弃，未上屏），本次没有产生有效内容。",
						code: "EMPTY_RESPONSE"
					}
				}
			};
			return;
		}
		if (rejectedProtocol) {
			yield {
				type: "finish",
				reason: {
					kind: "error",
					failure: {
						message: rejectedReason === "echo" ? "网页端本次输出的是一段历史内容回放（不是真要执行调用），已丢弃并自动重试；无需处理。" : rejectedReason === "unbalanced" ? "网页端本次输出被截断，调用没收全，已丢弃并自动重试；无需处理。" : "网页端本次的调用格式无法解析，已丢弃并自动重试；无需处理。",
						code: "EMPTY_RESPONSE"
					}
				}
			};
			return;
		}
		if (!hasVisibleText) {
			yield {
				type: "finish",
				reason: {
					kind: "error",
					failure: {
						message: outputChars > 0 ? "DeepSeek 网页端本轮没有正文、也没有工具调用（内容可能全落在思考通道 —— 通常是思考不收敛后被截断），已按可重试错误上报" : "DeepSeek 网页端返回了空响应（可能触发频控或长上下文截断）",
						code: "EMPTY_RESPONSE"
					}
				}
			};
			return;
		}
		if (textBlock?.text && looksMidSentence(textBlock.text)) {
			if (!allowsAutoContinue(options?.purpose)) logger?.info?.(`deepseek-web: 内部用途（purpose=${String(options?.purpose)}）的回答以非标点收尾，按约定不自动续写，正常收尾（尾部：${JSON.stringify(textBlock.text.slice(-40))}）`);
			else logger?.warn?.(`deepseek-web: 回答在句中被截且自动续写额度已用尽，按正常完成上报（尾部：${JSON.stringify(textBlock.text.slice(-60))}）`);
		}
		noteCallShape("none", logger);
		yield {
			type: "finish",
			reason: { kind: "stop" }
		};
	}
	return adapter;
}
/** 供 UI 展示的账号摘要。 */
function describeAuth(auth) {
	if (!hasUsableAuth(auth)) return {
		loggedIn: false,
		hasCookie: false,
		hasFingerprint: false
	};
	let wasmHost;
	try {
		wasmHost = auth.wasmUrl ? new URL(auth.wasmUrl).host : void 0;
	} catch {
		wasmHost = void 0;
	}
	return {
		loggedIn: true,
		...auth.user?.display ? { display: maskIdentifier(auth.user.display) } : auth.user?.id ? { display: `id:${maskIdentifier(auth.user.id)}` } : {},
		...auth.capturedAt ? { capturedAt: auth.capturedAt } : {},
		hasCookie: !!auth.cookie,
		hasFingerprint: !!(auth.hifDliq || auth.hifLeim),
		...wasmHost ? { wasmHost } : {},
		...auth.unverified ? { unverified: true } : {},
		tokenLength: auth.token.length,
		...(() => {
			const life = summarizeCookieLife(auth.cookieMeta);
			return life ? { cookieLife: life } : {};
		})()
	};
}
//#endregion
//#region src/auto-switch.ts
/**
* 自动切换账号 —— **纯逻辑**（不碰 fs、不碰网络，便于单测）。
*
* 定位：按时间把当前账号轮换到下一个，让每个账号分到的请求都变少（摊薄单账号密度）。
*
* 主路径是**按时间均衡轮换**：每个号的密度都斜下来，是**分散**。
*
* ⚠️ 但"遇限流就换"曾经是明确不做的 —— 同一个出口 IP 上多号交替活跃，更像"有组织的规避"。
* 0.5.2 起改成一个**受限的**第三条路径（见 `isThrottleSwitchAllowed`）：
*   - 只在"**刚**被限流"（窗口内）且距上次换号已过冷却期时才换；
*   - 换完就清标记、并按冷却期挡住下一次 ⇒ 不会因为"每个号都被限流"而连环换完整个账号库。
* 取舍：限流时那个号本来就发不出去，干等退避只是把整轮任务卡死（实测退避 20s 后重试策略
* 直接放弃了）；换号能让任务接着跑。代价是交替比纯定时轮换密一点 —— 用冷却把上限压住。
*
* 真正的执行在宿主（`index.ts` 的切号钩子）：它才有探活与 `setActiveAccount`。
* 本模块只回答两个问题：**该不该切**、**切给谁**。
*/
/**
* 「刚被限流」的判定窗口：限流发生在这么久以内，才认为"现在换号有用"。
*
* 取值依据（本机台账实测 9 次限流）：限流解除后成功的间隔落在 27.8s ~ 593s，
* 说明限流窗口至少几十秒、可能十几分钟 ⇒ 太短的窗口会漏掉"还在窗口里"的情况，
* 太长则会在限流早就过去之后还多换一次号。3 分钟是这两者的折中。
*/
const THROTTLE_SWITCH_WINDOW_MS = 18e4;
/** 这个账号**现在**能用吗（未失效、未受限）。 */
function isUsable(account, now) {
	if (account.lastVerifyError) return false;
	const until = Number(account.limit?.untilMs);
	if (Number.isFinite(until) && until > now) return false;
	return true;
}
/**
* 到点了吗。
*
* `lastSwitchAt` 由调用方负责给一个有意义的起点（插件启动时刻、或用户上次手动切号的时刻），
* 并**每次成功切换后刷新** —— 否则用户刚手动切完，1 分钟后又被自动切走。
* 没有起点（≤ 0）时**不切**：宁可不动，也不要在不知道"已经用了多久"的情况下贸然换号。
*/
function isSwitchDue(minutes, lastSwitchAt, now) {
	if (!Number.isFinite(minutes) || minutes <= 0) return false;
	if (!Number.isFinite(lastSwitchAt) || lastSwitchAt <= 0) return false;
	return now - lastSwitchAt >= minutes * 6e4;
}
/**
* 「刚被限流 ⇒ 可以换号」这条路径的判据。
*
* 🔴 这个函数是**单一来源**：`decideAutoSwitch`（决定重发时到底换不换）与宿主的
* `canFailover`（决定失败时给短退避还是长退避）**必须**都走它，否则会出现最难查的一类故障 ——
* **给了短退避让重试快点发生，而重发时其实并不换号** ⇒ 更快地撞同一个限流，比不给短退避还糟。
*
* 三个条件缺一不可：被限流过、还在"有用"的窗口里、距上次换号已过冷却期。
*/
function isThrottleSwitchAllowed(params) {
	const { throttledAt, lastSwitchAt, now } = params;
	const windowMs = params.windowMs ?? 18e4;
	const cooldownMs = params.cooldownMs ?? 18e4;
	if (!Number.isFinite(throttledAt) || !throttledAt || throttledAt <= 0) return false;
	if (now - throttledAt > windowMs) return false;
	if (Number.isFinite(lastSwitchAt) && lastSwitchAt > 0 && now - lastSwitchAt < cooldownMs) return false;
	return true;
}
/**
* 从「各账号被限流的时刻」里，筛出**还在窗口内**的那些 id（含当前账号）。
*
* 用途有两个：① 判断当前账号是不是"刚被限流"；② 把它当作**排除项**传给 `pickNextAccount`,
* 免得切到一个同样刚被限流的号 —— 那会白搭一轮全量重发（换号的代价本来就不小）。
*/
function freshThrottledIds(throttledAt, now, windowMs = THROTTLE_SWITCH_WINDOW_MS) {
	const fresh = /* @__PURE__ */ new Set();
	if (!throttledAt) return fresh;
	for (const [id, at] of throttledAt) if (Number.isFinite(at) && at > 0 && now - at <= windowMs) fresh.add(id);
	return fresh;
}
/**
* 挑下一个可切换的账号。
*
* 规则：先滤掉不可用的，再取**当前账号之后的第一个**（走到末尾绕回开头）。
*
* 为什么是"当前账号的下一个"而不是"每次都取第一个可用的"：
*   后者会让列表里的第二个账号成为唯一被切到的目标，其余永远不动 —— 那还是集中，不是分散。
*
* 边界：
*   - 一个可用的都没有 ⇒ undefined（不切）
*   - 当前账号自己不可用（失效/受限）⇒ 取第一个可用的（这是"救急"路径，本来就该切走）
*   - 可用的只有当前这一个 ⇒ undefined（切了还是它，没意义）
*
* `excludeIds`：本轮**不该切过去**的账号（用在"刚被限流"上 —— 切到一个同样发不出请求的号，
* 只会白搭一轮全量重发）。当前账号若在被排除之列，`findIndex` 返回 -1 ⇒ 取第一个可用的，
* 正好也是"救急"该做的。
*/
function pickNextAccount(accounts, currentId, now, excludeIds) {
	const usable = accounts.filter((account) => isUsable(account, now) && !excludeIds?.has(account.id));
	if (usable.length === 0) return void 0;
	const index = usable.findIndex((account) => account.id === currentId);
	if (index < 0) return usable[0]?.id;
	if (usable.length === 1) return void 0;
	return usable[(index + 1) % usable.length]?.id;
}
/**
* 「这次失败能不能靠**换个号**接着干」—— `canFailover` 的纯判据（宿主三种 kind 共用同一条）。
*
* 抽出来是为了能单测：`canFailover` 本身是 `apply()` 里的闭包，拿不到；而这条判据正是
* 「自动换号没生效」类故障最该被守住的地方（0.6.8 的实测现场：凭证被服务端作废，
* 报 AUTH 之后一直不换号）。
*
* 三条边界都实测踩过：
*  - 自动换号关着（`minutes <= 0`）⇒ **不是**能换号（默认关闭的语义就是"别偷偷把我换到别的号上"）。
*  - 正在切换 ⇒ 不是（别叠加）。
*  - 候选里没有**别的**可用账号 ⇒ 不是（切了还是自己，白等一轮）。
*/
function hasFailoverCandidate(params) {
	if (!Number.isFinite(params.minutes) || params.minutes <= 0) return false;
	if (params.switching) return false;
	return pickNextAccount(params.accounts, params.currentId, params.now, params.excludeIds) !== void 0;
}
/**
* 把上面的判断合成一次决策。三条切号路径，按优先级排：
*
* 1. **当前账号不可用**（失效 / 受限未解除）—— 例外优先，哪怕没到点也要切走：
*    让用户在一个失效的账号上继续等满 N 分钟是没有意义的（每个请求都会失败）。
* 2. **当前账号刚被限流**（`throttledAt`）—— 见 `isThrottleSwitchAllowed`：受窗口与冷却双重约束。
* 3. **到点了**（`isSwitchDue`）—— 主路径，按时间均衡轮换。
*
* ⚠️ `throttledAt` 是**限流**（瞬时）而不是**封禁**（账号级状态）：封禁走 `limit` 字段、
* 落在第 1 条上；限流不进账号记录，所以单独传进来。
*/
function decideAutoSwitch(params) {
	const { minutes, lastSwitchAt, now, accounts, currentId } = params;
	if (!Number.isFinite(minutes) || minutes <= 0) return {
		action: "skip",
		reason: "off"
	};
	const fresh = freshThrottledIds(params.throttledAt, now, params.throttleWindowMs);
	const current = accounts.find((account) => account.id === currentId);
	const currentUnusable = current !== void 0 && !isUsable(current, now);
	const throttleSwitch = isThrottleSwitchAllowed({
		throttledAt: currentId === void 0 ? void 0 : params.throttledAt?.get(currentId),
		lastSwitchAt: params.lastSwitchedAt ?? 0,
		now,
		...params.throttleWindowMs === void 0 ? {} : { windowMs: params.throttleWindowMs },
		...params.throttleCooldownMs === void 0 ? {} : { cooldownMs: params.throttleCooldownMs }
	});
	if (!currentUnusable && !throttleSwitch && !isSwitchDue(minutes, lastSwitchAt, now)) return {
		action: "skip",
		reason: "not-due"
	};
	const nextId = pickNextAccount(accounts, currentId, now, fresh);
	if (!nextId) return {
		action: "skip",
		reason: accounts.some((account) => isUsable(account, now) && !fresh.has(account.id)) ? "no-other-account" : "no-candidate"
	};
	return {
		action: "switch",
		nextId,
		reason: currentUnusable ? "current-unusable" : throttleSwitch ? "recently-throttled" : "due"
	};
}
let startedAt = null;
/** 进入添加模式（点「登录新账号」时调用）。 */
function beginAddAccount(now = Date.now()) {
	startedAt = now;
}
/** 当前是否处于添加模式（超时即失效并自行清除）。 */
function addModeActive(now = Date.now()) {
	if (startedAt === null) return false;
	if (now - startedAt > 9e5) {
		startedAt = null;
		return false;
	}
	return true;
}
/** 退出添加模式（捕获完成 / 用户又点了退出或切换 —— 那些是明确的"改当前账号"动作）。 */
function endAddAccount() {
	startedAt = null;
}
let reloginTarget = null;
/** 进入"重新登录"意图（点某个账号那行的「重新登录」时调用）。 */
function beginRelogin(id, now = Date.now()) {
	reloginTarget = {
		id,
		at: now
	};
}
/** 退出意图（捕获完成时消费；用户又去点别的动作时也可以显式清掉）。 */
function endRelogin() {
	reloginTarget = null;
}
/** 取当前待生效的重新登录目标（超时即失效并自行清除）。 */
function pendingReloginTarget(now = Date.now()) {
	if (!reloginTarget) return void 0;
	if (now - reloginTarget.at > 36e5) {
		reloginTarget = null;
		return;
	}
	return reloginTarget.id;
}
/**
* 这次捕获的凭证是不是"就是那条记录对应的账号"。
*
* 捕获本身只拿到 token/cookie，**没有身份**；认不出身份时按"就是它"处理 ——
* 因为意图是用户刚刚在本机点出来的（且只有 TTL 内有效），
* 而"认得出、但明显是另一个号"时才必须放行成新增，免得把别人的记录覆盖掉。
*/
function sameAccount(existing, auth) {
	const incoming = auth;
	const incomingId = incoming.serverId ?? incoming.user?.id;
	const knownId = existing.serverId ?? existing.user?.id;
	if (!incomingId || !knownId) return true;
	return incomingId === knownId;
}
/**
* 捕获到凭证后的统一落库动作。
*
* 默认（非添加模式）：`writeAuth()` —— 写入并设为当前，行为与以前完全一致。
* 添加模式：`upsertAccount()` —— 只入库；当前账号**原样不动**。
*/
function commitCapturedAuth(auth, now = Date.now()) {
	const target = pendingReloginTarget(now);
	if (target) try {
		const existing = readAccount(target);
		if (existing && sameAccount(existing, auth)) {
			const record = upsertAccount(auth, { id: target });
			updateAccount(target, {
				lastVerifyError: void 0,
				lastCheckError: void 0
			});
			return {
				mode: "relogin",
				created: false,
				recordId: record.id
			};
		}
	} finally {
		endAddAccount();
		endRelogin();
	}
	if (!addModeActive(now)) {
		writeAuth(auth);
		const active = activeAccountId();
		return {
			mode: "switch",
			...active ? { recordId: active } : {}
		};
	}
	const before = new Set(listAccounts().map((item) => item.id));
	const hadActive = activeAccountId() !== void 0;
	try {
		const record = upsertAccount(auth);
		if (!hadActive) setActiveAccount(record.id);
		return {
			mode: "add",
			created: !before.has(record.id),
			recordId: record.id
		};
	} finally {
		endAddAccount();
	}
}
//#endregion
//#region src/login.ts
/**
* 网页登录：Electron 独立分区窗口（persist:dsh-deepseek-web-login）。
*
* 为什么用 Electron 窗口而不是外部浏览器 + 扩展/CDP：
*   DSH Desktop 本身就是 Electron 主进程，插件直接开窗口即可 ——
*   窗口内用户正常完成手机号/密码/验证码登录，插件旁路捕获：
*     1) webRequest.onBeforeSendHeaders 抓 /api/* 的真实 Authorization（权威 token）、
*        Cookie、x-hif-* 指纹头、x-client-* 版本头
*     2) 读 localStorage —— ⚠️ 实测（2026-09）新版网页端的 userToken 是 AppKit 包装的
*        JSON：`{"value":"<token>",...}`，必须解包；早期版本才是裸字符串。
*        把包装 JSON 原文当 token 会被服务端判 40003 Authorization Failed。
*     3) 校验通过即落盘；**校验不通过也先落盘（fail-open）**，避免出现
*        「用户已登录成功、但校验端点不配合 → 凭证永远拿不到」的死局。
* 非 Electron 环境（纯 web profile）自动降级为「手动粘贴 token」。
*/
const PARTITION = "persist:dsh-deepseek-web-login";
const LOGIN_URL = `${DS_BASE}/`;
/** 当前运行环境对应的平台串（与 Chromium 的取值一致）。 */
function platformToken() {
	if (process.platform === "win32") return "Windows NT 10.0; Win64; x64";
	if (process.platform === "darwin") return "Macintosh; Intel Mac OS X 10_15_7";
	return "X11; Linux x86_64";
}
/**
* 构造干净的 Chrome UA（剔除 Electron/应用名）。
* Chromium 大版本取当前运行时真实版本，避免出现「UA 版本与能力不符」这类更明显的矛盾。
*/
function buildLoginUserAgent(chromiumVersion = process.versions.chrome) {
	const major = String(chromiumVersion ?? "").split(".")[0] || "131";
	return `Mozilla/5.0 (${platformToken()}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}
/**
* 清掉 UA-CH（Sec-CH-UA*）里的 Electron/应用品牌 —— 只改 UA 字符串是不够的：
* Chromium 还会通过 client hints 把品牌列表发出去，里面同样带着非浏览器品牌。
* 纯函数，便于单测。
*/
function sanitizeClientHints(headers) {
	const out = { ...headers };
	for (const key of Object.keys(out)) {
		const lower = key.toLowerCase();
		if (lower !== "sec-ch-ua" && lower !== "sec-ch-ua-full-version-list" && lower !== "user-agent") continue;
		const value = String(out[key]);
		if (lower === "user-agent") {
			if (/electron/i.test(value)) out[key] = buildLoginUserAgent();
			continue;
		}
		const brands = value.split(",").map((part) => part.trim()).filter((part) => part && !/electron/i.test(part));
		out[key] = brands.length > 0 ? brands.join(", ") : "\"Chromium\";v=\"131\", \"Not_A Brand\";v=\"24\"";
	}
	return out;
}
/** 把干净指纹应用到分区与窗口（session 管网络，webContents 管页面里的 navigator.userAgent）。 */
function applyBrowserFingerprint(ses, win) {
	const ua = buildLoginUserAgent();
	try {
		ses.setUserAgent(ua);
	} catch {}
	try {
		win.webContents.setUserAgent(ua);
	} catch {}
}
/**
* 页面内归一化 + 回读「网页端实际看到的指纹」。
*
* 为什么要回读：服务端对两种 UA 返回的 HTML 完全一样（实测 2026-09-11 探针），
* 说明「使用环境异常」是**页面内 JS**判定的。既然如此，就必须能看到**页面到底看到了什么**，
* 否则永远只能猜（UA 改没改对、品牌列表脏不脏、webdriver 是不是 true）。
*
* 归一化只动「非浏览器品牌」与 webdriver 这两个明确属于自动化痕迹的字段；
* 没有 Electron 痕迹时不做任何改写。
*/
function observePageFingerprint(win, report) {
	const script = `(() => {
    const bad = /electron|dsh|deepseek-harness/i
    let patchedBrands = null
    try {
      const data = navigator.userAgentData
      if (data && Array.isArray(data.brands)) {
        const dirty = data.brands.filter((b) => bad.test(String(b.brand)))
        if (dirty.length > 0) {
          const clean = data.brands.filter((b) => !bad.test(String(b.brand)))
          try {
            Object.defineProperty(Object.getPrototypeOf(data), 'brands', { get: () => clean, configurable: true })
          } catch {}
        }
      }
    } catch {}
    try {
      if (navigator.webdriver) {
        Object.defineProperty(Object.getPrototypeOf(navigator), 'webdriver', { get: () => false, configurable: true })
      }
    } catch {}
    try {
      const data = navigator.userAgentData
      patchedBrands = data && Array.isArray(data.brands) ? data.brands.map((b) => b.brand + '/' + b.version) : null
    } catch {}
    return JSON.stringify({
      ua: navigator.userAgent,
      brands: patchedBrands,
      webdriver: !!navigator.webdriver,
    })
  })()`;
	const read = () => {
		try {
			const promise = win.webContents.executeJavaScript(script, true);
			Promise.resolve(promise).then((raw) => {
				try {
					const info = JSON.parse(String(raw));
					report.pageUa = String(info.ua ?? "");
					report.pageBrands = Array.isArray(info.brands) ? info.brands.map(String) : void 0;
					report.pageWebdriver = !!info.webdriver;
					fingerprintReport = {
						...fingerprintReport ?? {
							at: (/* @__PURE__ */ new Date()).toISOString(),
							url: LOGIN_URL,
							stripped: []
						},
						...report
					};
				} catch {}
			}).catch(() => {});
		} catch {}
	};
	try {
		win.webContents.on("dom-ready", read);
		win.webContents.on("did-finish-load", read);
	} catch {}
}
let loginWindow = null;
/**
* 停止当前登录轮询：清定时器 **并且**取消进行中的校验。
* F08 之前存的是定时器句柄，`clearInterval` 只能阻止"下一轮"，
* 拦不住已经在 await 里的那一轮 —— 窗口关闭后它照样会把凭证写回来。
*/
let stopPolling = null;
let progress = { open: false };
let lastResult;
let fingerprintReport;
function getFingerprintReport() {
	return fingerprintReport;
}
/**
* 用系统浏览器打开登录页。
*
* ⚠️ 2026-09-13 第二轮审计 N10：旧实现在 `spawn(...)` 之后立刻 `return {ok:true}`，
* 外面那层 try/catch **只能接同步异常**；`error` 是 EventEmitter 在下一个事件循环异步发出的，
* 没有监听就意味着**未处理错误 → 宿主进程直接退出**（同一类问题在 browser-login.ts 修过，
* 这条路径漏了）。现在等 `spawn`/`error` 之一落地再返回。
*/
async function openExternalLogin() {
	if (canOpenElectronWindow()) try {
		await createRequire(import.meta.url)("electron").shell.openExternal(LOGIN_URL);
		return {
			ok: true,
			url: LOGIN_URL,
			via: "electron-shell"
		};
	} catch {}
	const failed = (error) => ({
		ok: false,
		url: LOGIN_URL,
		message: `${error instanceof Error ? error.message : String(error)} —— 请手动在浏览器打开 ${LOGIN_URL}`
	});
	try {
		const command = process.platform === "win32" ? "cmd" : process.platform === "darwin" ? "open" : "xdg-open";
		const args = process.platform === "win32" ? [
			"/c",
			"start",
			"",
			LOGIN_URL
		] : [LOGIN_URL];
		return await new Promise((resolve) => {
			const child = (0, createRequire(import.meta.url)("node:child_process").spawn)(command, args, {
				stdio: "ignore",
				detached: true
			});
			child.once("error", (error) => resolve(failed(error)));
			child.once("spawn", () => {
				child.unref?.();
				resolve({
					ok: true,
					url: LOGIN_URL,
					via: command
				});
			});
		});
	} catch (error) {
		return failed(error);
	}
}
function getLoginProgress() {
	return progress;
}
function getLastLoginResult() {
	return lastResult;
}
/**
* 本进程能否**真的开 Electron 窗口**（= Electron 主进程，且 electron 模块带 session/BrowserWindow）。
*
* ⚠️ 旧实现只检查 `process.versions.electron`，在 DSH 把插件宿主挪到 **utility 进程**之后成了**假阳性**：
* `process.versions.electron` 依然有值，但 utility 进程里 `require('electron')` 拿不到
* `BrowserWindow` / `session`（它们是主进程专属 API）→ 检查通过、随后炸在 `session.fromPartition`
* （实测：`Cannot read properties of undefined (reading 'fromPartition')`，面板表现是「窗口登录打不开」）。
*/
function canOpenElectronWindow() {
	return canOpenElectronWindowWith({
		versions: process.versions,
		processType: process.type,
		loadElectron: () => createRequire(import.meta.url)("electron")
	});
}
/**
* canOpenElectronWindow 的纯函数内核（便于用真实事故参数做单测）。
* 判定条件三条缺一不可：① 是 Electron 运行时；② 进程类型是主进程；③ electron 模块真的带窗口 API。
*/
function canOpenElectronWindowWith(deps) {
	if (!deps.versions?.electron) return false;
	if (deps.processType && deps.processType !== "browser") return false;
	try {
		const electron = deps.loadElectron();
		if (!electron || typeof electron === "string") return false;
		return !!(electron.session && electron.BrowserWindow);
	} catch {
		return false;
	}
}
/** 兼容旧调用点：语义即「能否使用 Electron 能力」，因此等同于 canOpenElectronWindow。 */
function electronAvailable() {
	return canOpenElectronWindow();
}
function isLoginWindowOpen() {
	return !!loginWindow;
}
function cleanup() {
	if (stopPolling) {
		try {
			stopPolling();
		} catch {}
		stopPolling = null;
	}
	loginWindow = null;
	progress = {
		...progress,
		open: false
	};
}
/**
* 登录轮询（F08）。三条不变量都在这里守住，抽成独立函数是为了**能离线验证**——
* 原来它写在 Electron 的 `setInterval` 回调里，一条都测不了。
*
*  ① **串行**：一轮跑完才排下一轮（旧写法是 `setInterval` + 异步体，
*     校验耗时超过 2 秒时会有多轮同时在跑）；
*  ② **至多提交一次**：`committed` 先占位再提交，成功与 fail-open 两条路都走它
*     （旧写法下第二轮会把"添加新账号"再提交一次，而添加模式已被消费 → 变成普通切换）；
*  ③ **停止后不写回**：`stop()` 之后，已经在 `await` 里的那一轮结果一律丢弃。
*
* 返回的 `stop()` 可重复调用。
*/
function startCapturePoll(options) {
	const intervalMs = Number.isFinite(options.intervalMs) && options.intervalMs > 0 ? options.intervalMs : 2e3;
	const maxAttempts = Number.isFinite(options.maxAttempts) && options.maxAttempts > 0 ? options.maxAttempts : 3;
	const abort = new AbortController();
	let timer = null;
	let stopped = false;
	let committed = false;
	let running = false;
	let attempts = 0;
	const stop = () => {
		stopped = true;
		abort.abort();
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
	};
	const schedule = () => {
		if (stopped || committed) return;
		timer = setTimeout(() => {
			round();
		}, intervalMs);
		timer.unref?.();
	};
	const round = async () => {
		timer = null;
		if (stopped || committed || running) return;
		running = true;
		try {
			const candidates = await options.capture();
			if (stopped || committed) return;
			options.onCaptured?.();
			if (!candidates.length) return;
			attempts += 1;
			let lastError = "";
			for (const token of candidates) {
				const check = await options.verify(token);
				if (stopped || committed) return;
				if (check.ok) {
					committed = true;
					stop();
					await options.commit(token, true);
					return;
				}
				lastError = check.error ?? "validation failed";
			}
			options.onError?.(lastError);
			if (attempts >= maxAttempts) {
				committed = true;
				stop();
				await options.commit(candidates[0], false);
			}
		} catch (error) {
			if (!stopped || committed) {
				options.onError?.("登录捕获或保存失败，请重新发起登录");
				options.logger?.warn?.(`deepseek-web: 登录捕获或保存失败: ${error?.message ?? error}`);
			}
		} finally {
			running = false;
			schedule();
		}
	};
	timer = setTimeout(() => {
		round();
	}, intervalMs);
	timer.unref?.();
	return stop;
}
/** 页面内取值脚本：处理 AppKit 包装（{"value":...}）与裸值两种形态。 */
const PAGE_READ_SCRIPT = `JSON.stringify({
  userToken: (function () {
    try {
      var raw = localStorage.getItem('userToken')
      if (!raw) return ''
      if (raw.charAt(0) === '{') {
        var parsed = JSON.parse(raw)
        return typeof parsed.value === 'string' ? parsed.value : ''
      }
      return raw
    } catch (e) { return '' }
  })(),
  userInfo: (function () {
    try {
      var raw = localStorage.getItem('__appKit_userInfo')
      if (!raw) return ''
      var parsed = JSON.parse(raw)
      var value = parsed && parsed.value ? parsed.value : parsed
      return JSON.stringify({ id: value && value.id, name: value && (value.name || value.nickname) })
    } catch (e) { return '' }
  })(),
  hifLeim: (function () {
    try {
      var raw = localStorage.getItem('hif_leim_cached')
      if (!raw) return ''
      if (raw.charAt(0) === '"') return JSON.parse(raw)
      return raw
    } catch (e) { return '' }
  })(),
  wasm: (function () {
    try {
      return performance.getEntriesByType('resource').map(function (r) { return r.name })
        .find(function (n) { return /sha3[^\\s]*\\.wasm/.test(n) }) || ''
    } catch (e) { return '' }
  })()
})`;
function successPage(message) {
	const html = `<!doctype html><meta charset="utf-8"><title>DSH · 登录成功</title>
<style>
 body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;
      background:#0f1115;color:#e6e6e6;font:15px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
 .card{text-align:center;padding:36px 48px;border:1px solid #2a2f3a;border-radius:14px;background:#151922}
 .ok{font-size:44px;margin-bottom:10px}
 .sub{color:#8b93a3;font-size:13px;margin-top:8px}
</style>
<div class="card"><div class="ok">✅</div><div>${message}</div>
<div class="sub">此窗口将自动关闭，可回到 DSH 继续使用</div></div>`;
	return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
function newBuffer() {
	return {
		headerToken: "",
		localToken: "",
		cookie: "",
		cookieMeta: [],
		hifDliq: "",
		hifLeim: "",
		wasmUrl: "",
		userAgent: "",
		extraHeaders: {},
		user: {}
	};
}
/** 候选 token：请求头里的（服务端实际在用，权威）优先，其次 localStorage。 */
function tokenCandidates(buffer) {
	return [...new Set([buffer.headerToken, buffer.localToken].filter((token) => !!token && token.length > 8))];
}
function buildAuth(buffer, token, unverified) {
	const extraHeaders = Object.keys(buffer.extraHeaders).length > 0 ? buffer.extraHeaders : void 0;
	const defect = captureDefect({
		token,
		cookie: buffer.cookie,
		extraHeaders
	});
	return {
		token,
		cookie: buffer.cookie,
		cookieMeta: buffer.cookieMeta,
		hifDliq: buffer.hifDliq,
		hifLeim: buffer.hifLeim,
		wasmUrl: buffer.wasmUrl || "https://fe-static.deepseek.com/chat/static/sha3_wasm_bg.7b9ca65ddd.wasm",
		userAgent: buffer.userAgent || "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
		...extraHeaders ? { extraHeaders } : {},
		capturedAt: (/* @__PURE__ */ new Date()).toISOString(),
		...unverified ? { unverified: true } : {},
		...defect ? { captureWarning: defect } : {},
		...Object.keys(buffer.user).length > 0 ? { user: buffer.user } : {}
	};
}
function progressFrom(buffer) {
	return {
		token: tokenCandidates(buffer).length > 0,
		cookie: !!buffer.cookie,
		fingerprint: !!(buffer.hifDliq || buffer.hifLeim),
		wasm: !!buffer.wasmUrl
	};
}
async function readCookies(ses, buffer) {
	try {
		const relevant = (await ses.cookies.get({})).filter((cookie) => String(cookie?.domain ?? "").includes("deepseek.com"));
		if (relevant.length > 0) {
			buffer.cookie = relevant.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
			buffer.cookieMeta = pickCookieMeta(relevant, (domain) => String(domain ?? "").includes("deepseek.com"));
		}
	} catch {}
}
async function readPage(win, buffer) {
	try {
		const raw = await win.webContents.executeJavaScript(PAGE_READ_SCRIPT, true);
		const info = typeof raw === "string" ? JSON.parse(raw) : raw;
		const token = unwrapStoredToken(info?.userToken);
		if (token) buffer.localToken = token;
		if (info?.hifLeim) buffer.hifLeim = String(info.hifLeim);
		if (info?.wasm) buffer.wasmUrl = String(info.wasm);
		if (info?.userInfo) try {
			const parsed = JSON.parse(String(info.userInfo));
			if (parsed?.id) buffer.user.id = String(parsed.id);
			if (parsed?.name) buffer.user.display = String(parsed.name);
		} catch {}
	} catch {}
}
/**
* 在 session 上挂请求头捕获钩子（同时负责剔除 Electron 指纹）。
* ⚠️ 一个 session 只能注册一个 onBeforeSendHeaders 处理器（后注册会覆盖先注册），
* 所以「清理指纹」必须合并在同一个回调里，不能另开一个。
*/
function hookHeaders(ses, buffer, onRewrite) {
	ses.webRequest.onBeforeSendHeaders({ urls: ["https://chat.deepseek.com/*", "https://*.deepseek.com/*"] }, (details, callback) => {
		const headers = { ...details?.requestHeaders ?? {} };
		const lower = {};
		for (const [key, value] of Object.entries(headers)) lower[key.toLowerCase()] = String(value);
		const sanitized = sanitizeClientHints(headers);
		const stripped = [];
		for (const key of Object.keys(headers)) if (String(headers[key]) !== String(sanitized[key])) stripped.push(key.toLowerCase());
		for (const key of Object.keys(headers)) delete headers[key];
		Object.assign(headers, sanitized);
		if (stripped.length > 0) onRewrite?.({
			url: String(details?.url ?? ""),
			stripped
		});
		const cleanLower = {};
		for (const [key, value] of Object.entries(headers)) cleanLower[key.toLowerCase()] = String(value);
		if (String(details?.url ?? "").includes("/api/")) {
			if (!buffer.userAgent && cleanLower["user-agent"]) buffer.userAgent = cleanLower["user-agent"];
			const authHeader = cleanLower["authorization"];
			if (authHeader?.toLowerCase().startsWith("bearer ")) buffer.headerToken = authHeader.slice(7).trim();
			if (cleanLower["cookie"]) buffer.cookie = cleanLower["cookie"];
			if (cleanLower["x-hif-dliq"]) buffer.hifDliq = cleanLower["x-hif-dliq"];
			if (cleanLower["x-hif-leim"]) buffer.hifLeim = cleanLower["x-hif-leim"];
			if (!buffer.extraHeaders["x-client-version"]) buffer.extraHeaders = pickExtraHeaders(cleanLower);
		}
		callback({ requestHeaders: headers });
	});
}
/**
* 打开登录窗口并开始捕获（分区已登录时几乎是瞬间完成）。
*/
async function openLoginWindow(logger) {
	if (!electronAvailable()) return {
		started: false,
		reason: "not-electron"
	};
	if (loginWindow) {
		try {
			loginWindow.focus();
		} catch {}
		return {
			started: true,
			reason: "already-open"
		};
	}
	const { BrowserWindow, session } = createRequire(import.meta.url)("electron");
	const buffer = newBuffer();
	fingerprintReport = void 0;
	progress = {
		open: true,
		startedAt: (/* @__PURE__ */ new Date()).toISOString(),
		captured: progressFrom(buffer)
	};
	const ses = session.fromPartition(PARTITION);
	try {
		hookHeaders(ses, buffer, (info) => {
			if (!fingerprintReport) {
				fingerprintReport = {
					at: (/* @__PURE__ */ new Date()).toISOString(),
					url: info.url,
					stripped: info.stripped
				};
				logger?.info?.(`deepseek-web login: 已剔除 Electron 指纹头 [${info.stripped.join(", ")}]`);
			} else fingerprintReport = {
				...fingerprintReport,
				stripped: info.stripped
			};
		});
	} catch (error) {
		logger?.warn?.(`deepseek-web login: header capture unavailable: ${error?.message ?? error}`);
	}
	const captureAbort = new AbortController();
	const win = new BrowserWindow({
		width: 1180,
		height: 840,
		title: "DSH · 登录 DeepSeek 网页版（登录后自动捕获）",
		autoHideMenuBar: true,
		webPreferences: {
			session: ses,
			nodeIntegration: false,
			contextIsolation: true
		}
	});
	loginWindow = win;
	win.on("closed", () => cleanup());
	applyBrowserFingerprint(ses, win);
	observePageFingerprint(win, {});
	try {
		await win.loadURL(LOGIN_URL);
	} catch (error) {
		logger?.warn?.(`deepseek-web login: load failed: ${error?.message ?? error}`);
	}
	const finish = async (auth, verified) => {
		const commit = commitCapturedAuth(auth);
		const tail = commit.mode === "add" ? "（已加入账号库，当前账号未改动）" : "";
		lastResult = {
			ok: true,
			message: (verified ? `登录成功${auth.user?.display ? `（${maskIdentifier(auth.user.display)}）` : ""}，凭证已保存并校验通过` : "已捕获并保存凭证，但服务端校验未通过（可用「发送测试」做真实判定）") + tail,
			at: (/* @__PURE__ */ new Date()).toISOString()
		};
		logger?.info?.(`deepseek-web login: credentials saved (verified=${verified}, mode=${commit.mode})`);
		progress = {
			...progress,
			finished: true
		};
		if (!verified) {
			try {
				win.setTitle("DSH · 已捕获凭证（未通过服务端校验，可直接关闭此窗口）");
			} catch {}
			return;
		}
		try {
			await win.loadURL(successPage("已捕获 DeepSeek 网页端登录状态"));
		} catch {}
		setTimeout(() => {
			try {
				win.close();
			} catch {}
		}, 3500);
	};
	let verifiedAuth;
	stopPolling = startCapturePoll({
		capture: async () => {
			await readPage(win, buffer);
			await readCookies(ses, buffer);
			return tokenCandidates(buffer);
		},
		verify: async (token) => {
			const auth = buildAuth(buffer, token, false);
			const check = await validateAuth(auth, AbortSignal.any([captureAbort.signal, AbortSignal.timeout(15e3)]));
			if (check.ok) verifiedAuth = withVerifiedIdentity(auth, check.user);
			return {
				ok: !!check.ok,
				...check.error ? { error: check.error } : {}
			};
		},
		commit: async (token, verified) => {
			const auth = verified && verifiedAuth ? verifiedAuth : buildAuth(buffer, token, true);
			await finish(auth, verified);
		},
		onCaptured: () => {
			progress.captured = progressFrom(buffer);
		},
		onError: (message) => {
			progress = {
				...progress,
				lastError: message
			};
		},
		logger
	});
	return { started: true };
}
/**
* 从已登录的持久化分区恢复凭证（免重新登录）。
* 用于凭证文件被删/未落盘、或重启后快速恢复。
*/
async function captureFromPartition(logger) {
	if (!electronAvailable()) return {
		ok: false,
		verified: false,
		message: "当前环境不是 Electron 桌面端"
	};
	const { BrowserWindow, session } = createRequire(import.meta.url)("electron");
	const ses = session.fromPartition(PARTITION);
	const buffer = newBuffer();
	let win;
	try {
		win = new BrowserWindow({
			show: false,
			width: 1e3,
			height: 720,
			webPreferences: {
				session: ses,
				nodeIntegration: false,
				contextIsolation: true
			}
		});
		try {
			hookHeaders(ses, buffer);
		} catch {}
		await win.loadURL(LOGIN_URL);
		for (let i = 0; i < 10; i++) {
			await new Promise((resolve) => setTimeout(resolve, 1e3));
			await readPage(win, buffer);
			if (buffer.headerToken || buffer.localToken) break;
		}
		await readCookies(ses, buffer);
	} catch (error) {
		try {
			if (win && !win.isDestroyed()) win.close();
		} catch {}
		return {
			ok: false,
			verified: false,
			message: `打开分区失败：${error?.message ?? error}`
		};
	}
	try {
		if (win && !win.isDestroyed()) win.close();
	} catch {}
	const candidates = tokenCandidates(buffer);
	if (candidates.length === 0) return {
		ok: false,
		verified: false,
		message: "分区里没有登录态：请先用「浏览器窗口登录」登录一次"
	};
	for (const token of candidates) {
		const auth = buildAuth(buffer, token, false);
		const check = await validateAuth(auth);
		if (check.ok) {
			const commit = commitCapturedAuth(withVerifiedIdentity(auth, check.user));
			const tail = commit.mode === "add" ? "（已加入账号库，当前账号未改动）" : "";
			lastResult = {
				ok: true,
				message: "已从已登录窗口恢复凭证（校验通过）" + tail,
				at: (/* @__PURE__ */ new Date()).toISOString()
			};
			logger?.info?.(`deepseek-web login: recovered credentials from partition (verified, mode=${commit.mode})`);
			return {
				ok: true,
				verified: true,
				message: "已从已登录窗口恢复凭证（校验通过）" + tail
			};
		}
	}
	const fallback = commitCapturedAuth(buildAuth(buffer, candidates[0], true));
	const tail = fallback.mode === "add" ? "（已加入账号库，当前账号未改动）" : "";
	lastResult = {
		ok: true,
		message: "已从已登录窗口恢复凭证（未通过服务端校验）" + tail,
		at: (/* @__PURE__ */ new Date()).toISOString()
	};
	logger?.info?.(`deepseek-web login: recovered credentials from partition (unverified, mode=${fallback.mode})`);
	return {
		ok: true,
		verified: false,
		message: "已恢复凭证，但服务端校验未通过（可用「发送测试」验证）" + tail
	};
}
/** 手动粘贴 token 登录（非 Electron 环境 / 用户偏好）。 */
async function loginWithToken(token, cookie, logger) {
	const raw = String(token ?? "").trim();
	if (raw.startsWith("{") && !unwrapStoredToken(token)) return {
		ok: false,
		error: "粘贴的内容像 localStorage 包装 JSON，但解不出 token（value 为空或已损坏）——请只复制其中的字符串值，或直接粘贴裸 token"
	};
	const trimmed = unwrapStoredToken(token) || raw;
	if (trimmed.length < 8) return {
		ok: false,
		error: "token 太短，请确认复制的是 chat.deepseek.com 的登录 token"
	};
	const auth = {
		token: trimmed,
		cookie: String(cookie ?? "").trim(),
		hifDliq: "",
		hifLeim: "",
		wasmUrl: DEFAULT_WASM_URL,
		userAgent: FALLBACK_UA,
		capturedAt: (/* @__PURE__ */ new Date()).toISOString()
	};
	const check = await validateAuth(auth);
	if (!check.ok) {
		commitCapturedAuth({
			...auth,
			unverified: true
		});
		lastResult = {
			ok: true,
			message: `凭证已保存，但服务端校验未通过：${check.error ?? ""}`,
			at: (/* @__PURE__ */ new Date()).toISOString()
		};
		logger?.info?.("deepseek-web login: token saved (unverified)");
		return {
			ok: true,
			error: `已保存（未通过校验：${check.error ?? "unknown"}）`
		};
	}
	commitCapturedAuth(withVerifiedIdentity(auth, check.user));
	lastResult = {
		ok: true,
		message: `token 校验通过，凭证已保存${check.user?.display ? `（${maskIdentifier(check.user.display)}）` : ""}`,
		at: (/* @__PURE__ */ new Date()).toISOString()
	};
	logger?.info?.("deepseek-web login: token saved");
	return {
		ok: true,
		...check.user?.display ? { display: maskIdentifier(check.user.display) } : {}
	};
}
/**
* 清掉登录窗口所在 Electron 分区里的 **chat.deepseek.com 站点数据**（cookie / localStorage）。
*
* 为什么必须做：只删本地凭证文件的话，浏览器分区里仍是同一个账号的登录态 ——
* 于是「退出当前账号」之后：
*   1) 再点「从已登录窗口恢复」会把**同一个账号**原样抓回来（用户以为退不掉）；
*   2) 点「浏览器窗口登录」打开的是已登录页面，根本没法换号。
* 只清 deepseek 域，不动分区里的其它数据；失败静默（退出登录本身必须成功）。
*/
/**
* 登录前清掉「登录态存放处」—— 独立 profile 目录 + Electron 登录分区。
*
* 只有**明确需要从零开始**的入口才该调它：
*  - 「登录新账号（添加）」：不清的话新窗口一打开就是旧账号，抓回来还是它（等于没加）；
*  - 「用浏览器登录」主按钮：登录前按 `fresh: true` 请求清理；
*  - 「退出并登录其它账号」：走 `logout()`，那边已清。
*
* ⚠️ **「重登」有意不清** —— 留着登录态才可能一打开就复用、一个密码都不用敲
* （见 `beginRelogin` 那条路由的日志）。所以这里是"按需清理"，不是路由的默认行为。
*
* 拆成函数是为了能单测：删目录这种事，值得有一条用例盯着它真的删掉了。
*/
async function clearLoginState(options = {}) {
	return {
		profileCleared: clearBrowserLoginProfile(options.profileDir),
		partitionCleared: await clearLoginPartition().catch(() => false)
	};
}
async function clearLoginPartition() {
	if (!electronAvailable()) return false;
	try {
		await createRequire(import.meta.url)("electron").session.fromPartition(PARTITION).clearStorageData({
			origin: "https://chat.deepseek.com",
			storages: [
				"cookies",
				"localstorage",
				"indexdb",
				"cachestorage",
				"serviceworkers",
				"websql"
			]
		});
		return true;
	} catch {
		return false;
	}
}
/**
* 退出登录：关闭登录窗口 → 清除本地凭证 → **清除浏览器分区里的站点登录态**。
*
* 最后一步是 2026-09-11 补的：此前只有前两步，导致「退出」在网页端看来根本没退出
* （同一个账号随时能被恢复回来，也无法切换到另一个账号）。
*/
/**
* 只关闭登录窗口（不动凭证）。
* 卸载/热重载插件时用它 —— 卸载插件不应该把用户登出（这是旧实现的一个隐患：
* 卸载时它调用的是 logout()，会把凭证一起删掉）。
*/
function closeLoginWindow() {
	if (loginWindow) try {
		loginWindow.close();
	} catch {}
	cleanup();
}
async function logout() {
	closeLoginWindow();
	clearAuth();
	const browserProfileCleared = clearBrowserLoginProfile();
	const partitionOK = await clearLoginPartition().catch(() => false) || !electronAvailable();
	const cleared = browserProfileCleared && partitionOK;
	lastResult = {
		ok: true,
		message: cleared ? "已退出登录：本地凭证与浏览器登录态都已清除" : !browserProfileCleared ? "已退出登录：本地凭证已清除，但**浏览器登录态未清掉**（浏览器窗口还开着或进程残留）——下次「浏览器窗口登录」会直接复用旧登录态，相当于没退出；请关掉浏览器后重试" : "已退出登录：本地凭证已清除（浏览器分区清理失败，登录窗口可能仍是旧账号，请手动退出网页端）",
		at: (/* @__PURE__ */ new Date()).toISOString()
	};
	return cleared;
}
//#endregion
//#region src/relogin.ts
/**
* 邮箱密码凭证库（自动重登用）—— 存储、与账号记录的匹配、以及"哪些号该重登"的判据。
*
* ## 为什么要这个
*
* 实测（2026-09-30）网页端凭证的寿命只有 **≈2 小时**（三个号分别活 88 / 119 / 120 分钟），
* 到期后服务端回 `40003 invalid token`，面板显示"需要重新登录"——**账号本身没问题**。
* 而官方桌面端里插件是纯 Node 子进程（拿不到 Electron / 浏览器分区），
* 「从已登录窗口恢复」那条路直接返回"当前环境不是 Electron 桌面端"。
*
* 于是唯一可行的免人工路径是：**驱动本机真实浏览器**跑一次登录（见 `browser-login.ts`），
* 那需要邮箱 + 密码 —— 就是这个文件存的东西。
*
* ## 存放位置与安全边界（都是刻意的）
*
* - 单独文件 `~/.dsh/web-login/credentials.json`，**不写进账号记录** ⇒
*   账号导出/导入（`exportAccounts` / `importAccounts`）不会把密码带出去。
* - **明文**存放。没有做任何"看起来安全"的加密：密钥就在同一台机器上，那种加密只是障眼法。
*   本模块只保证：不写日志、不打除 `chat.deepseek.com` 以外的任何地方。
* - 匹配用服务端的**脱敏规则**（见 `maskLocalPart`）而不是猜，匹配不上就明说匹配不上。
*/
/** 凭证文件的绝对路径。 */
function credentialsPath() {
	return join(webLoginDir(), "credentials.json");
}
/**
* 按服务端的规则把邮箱本地部分脱敏，用来跟 `user.display` 对齐。
*
* 实测规则（2026-09-30，两条真实样本）：
*   `davidciwu33+w4` → `davi*******+w4`   （首 4 + 7 星 + 末 3）
*   `zanaphiwu69+w68` → `zana********w68` （首 4 + 8 星 + 末 3）
* 两端固定留 4 / 3，中间一律星号 ⇒ 中间长度 = len - 7。
* 短于 8 个字符的本地部分服务端另有一套规则，我们**不猜**：返回 undefined，调用方按"匹配不上"处理。
*/
function maskLocalPart(email) {
	const at = email.lastIndexOf("@");
	if (at <= 0) return void 0;
	const local = email.slice(0, at);
	const domain = email.slice(at);
	if (local.length < 8) return void 0;
	return `${local.slice(0, 4)}${"*".repeat(local.length - 7)}${local.slice(-3)}${domain}`;
}
/** 容忍坏文件的读取：解析不了、结构不对都当"没有凭证"（不许因此崩掉面板）。 */
function readCredentialEntries() {
	const file = credentialsPath();
	if (!existsSync(file)) return [];
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		if (!Array.isArray(parsed?.entries)) return [];
		return parsed.entries.filter((e) => e && typeof e.email === "string" && typeof e.password === "string").map((e) => ({
			email: e.email.trim(),
			password: e.password
		})).filter((e) => e.email.length > 0 && e.password.length > 0);
	} catch {
		return [];
	}
}
/**
* 用账号记录里的脱敏 display 找对应的凭证。
* 只按"脱敏后完全相等"匹配（含域名），匹配不上就 undefined —— 不猜前缀、不猜后缀。
*/
function credentialForDisplay(display, entries = readCredentialEntries()) {
	const needle = (display ?? "").trim();
	if (!needle) return void 0;
	return entries.find((e) => maskLocalPart(e.email) === needle);
}
/**
* 挑出该重登的账号。
*
* `onlyStale = true`（自动续期）只挑**已失效**或**捕获超过 100 分钟**的；
* `onlyStale = false`（手动「一键重登」）把所有能匹配到凭证的号都挑出来 ——
* 用户按的是"全刷一遍"，这时候"还没到期"不是跳过它的理由。
*
* 挑不出凭证的账号**不会**出现在结果里（调用方据此回一句"没有可用的密码凭证"，
* 而不是静默什么都不做）。
*/
function selectReloginTargets(input) {
	const now = input.now ?? Date.now();
	const out = [];
	for (const account of input.accounts) {
		const entry = credentialForDisplay(account.user?.display, input.entries);
		if (!entry) continue;
		const expired = Boolean(account.lastVerifyError);
		const born = account.capturedAt ? Date.parse(account.capturedAt) : NaN;
		const age = Number.isFinite(born) ? now - born : NaN;
		const expiring = Number.isFinite(age) && age >= 6e6;
		if (input.onlyStale && !expired && !expiring) continue;
		out.push({
			accountId: account.id,
			email: entry.email,
			display: account.user?.display ?? entry.email,
			reason: expired ? "expired" : expiring ? "expiring" : "manual"
		});
	}
	return out;
}
//#endregion
//#region src/transport-heartbeat.ts
/**
* 判定当前状态。`observed` 为 `null` 表示**探测本身失败**（浏览器不在了 / CDP 断了）。
*/
function judgeObservation(observed, origin) {
	if (!observed) return {
		state: "dead",
		reason: "探测不到页面（浏览器可能已退出）"
	};
	const url = String(observed.url ?? "");
	/**
	* ⚠️ 必须连**域名边界**一起比：`startsWith(origin)` 会把
	* `https://chat.deepseek.com.evil.com/` 判成"在站点上"（前缀相同）。
	* 站点 origin 后面只允许是 `/`（或就是 origin 本身）。
	*/
	if (url !== origin && !url.startsWith(`${origin}/`)) return {
		state: "off-origin",
		reason: `页面已不在站点 origin：${url.slice(0, 120)}`
	};
	if (!String(observed.userToken ?? "").trim()) return {
		state: "logged-out",
		reason: "页面里没有登录态（站点自己的 JS 会以为未登录）"
	};
	return { state: "alive" };
}
/**
* 下一次探测的间隔：`base * [0.6, 1.4]`。
*
* 🔴 抖动是**故意的**：固定周期是最容易识别的模式之一；而且抖动也让多窗口之间不至于同步。
*/
function pickIntervalMs(baseMs, random = Math.random) {
	if (!Number.isFinite(baseMs) || baseMs <= 0) throw new Error(`baseMs 非法：${baseMs}`);
	const factor = .6 + clamp01(random()) * .8;
	return Math.max(1e3, Math.round(baseMs * factor));
}
function clamp01(value) {
	if (!Number.isFinite(value)) return .5;
	return Math.min(1, Math.max(0, value));
}
const DEFAULT_BASE_MS = 6e4;
const DEFAULT_STOP_AFTER = 3;
function createTransportHeartbeat(options) {
	const baseMs = options.baseMs ?? DEFAULT_BASE_MS;
	const stopAfter = options.stopAfterFailures ?? DEFAULT_STOP_AFTER;
	const now = options.now ?? (() => Date.now());
	const random = options.random ?? Math.random;
	const log = options.log ?? (() => {});
	const setTimer = options.setTimer ?? ((fn, ms) => {
		const handle = setTimeout(fn, ms);
		if (handle && typeof handle.unref === "function") handle.unref();
		return handle;
	});
	const clearTimer = options.clearTimer ?? ((handle) => {
		clearTimeout(handle);
	});
	let snapshot = {
		state: "idle",
		at: 0,
		beats: 0,
		recoveries: 0,
		consecutiveFailures: 0
	};
	let timer;
	let inFlight = false;
	function schedule() {
		if (timer !== void 0) return;
		const ms = pickIntervalMs(baseMs, random);
		timer = setTimer(() => {
			timer = void 0;
			beatOnce().then(() => {
				if (snapshot.consecutiveFailures < stopAfter) schedule();
			});
		}, ms);
	}
	async function beatOnce() {
		if (inFlight) return snapshot;
		inFlight = true;
		try {
			let observed = null;
			try {
				observed = await options.probe();
			} catch (error) {
				observed = null;
				log(`传输层心跳：探测抛错（按不可用处理）：${error?.message ?? error}`);
			}
			const judged = judgeObservation(observed, SITE_ORIGIN);
			const previous = snapshot.state;
			snapshot = {
				...snapshot,
				state: judged.state,
				at: now(),
				beats: snapshot.beats + 1,
				consecutiveFailures: judged.state === "dead" ? snapshot.consecutiveFailures + 1 : 0,
				...judged.reason ? { lastReason: judged.reason } : {}
			};
			if (judged.state !== previous) await recover(judged.state);
			return snapshot;
		} finally {
			inFlight = false;
		}
	}
	async function recover(state) {
		try {
			if (state === "logged-out") {
				await options.onLoggedOut();
				log("传输层心跳：页面未登录 ⇒ 作废登录态签名，下次请求会重装");
			} else if (state === "off-origin") {
				await options.onOffOrigin();
				log("传输层心跳：页面被导航走了 ⇒ 导航回站点 origin");
			} else if (state === "dead") {
				await options.onDead();
				log(snapshot.consecutiveFailures >= stopAfter ? `传输层心跳：连续 ${snapshot.consecutiveFailures} 次探测不到页面 ⇒ 停表（下次请求会重新拉起）` : "传输层心跳：探测不到页面 ⇒ 标记会话失效（下次请求会重新拉起）");
			} else return;
			snapshot = {
				...snapshot,
				recoveries: snapshot.recoveries + 1
			};
		} catch (error) {
			snapshot = {
				...snapshot,
				lastReason: `恢复动作失败（${state}）：${error?.message ?? error}`
			};
			log(`传输层心跳：恢复动作失败：${error?.message ?? error}`);
		}
	}
	return {
		start() {
			if (timer !== void 0 || inFlight) return;
			if (snapshot.consecutiveFailures >= stopAfter) return;
			schedule();
		},
		stop() {
			if (timer === void 0) return;
			clearTimer(timer);
			timer = void 0;
		},
		running: () => timer !== void 0,
		noteTransportUsed() {
			if (snapshot.consecutiveFailures !== 0) snapshot = {
				...snapshot,
				consecutiveFailures: 0
			};
			if (timer === void 0 && !inFlight) schedule();
		},
		beatOnce,
		snapshot: () => ({ ...snapshot })
	};
}
/**
* 站点 origin 与传输层模块保持一致（那边是唯一权威，这里引用是为了不hardcode两处）。
* 用 `require` 式的延迟引用会让纯逻辑模块也能被独立单测 —— 所以这里直接写常量并在
* `check-transport-heartbeat` 里断言它与 `TRANSPORT_SITE_ORIGIN` 相等。
*/
const SITE_ORIGIN = "https://chat.deepseek.com";
//#endregion
//#region src/transport-idle.ts
const DEFAULT_SET_TIMER = (fn, ms) => {
	const handle = setTimeout(fn, ms);
	handle?.unref?.();
	return handle;
};
function createTransportIdleWatch(options) {
	const log = options.log ?? (() => {});
	const setTimer = options.setTimer ?? DEFAULT_SET_TIMER;
	const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));
	let suspended = options.initiallySuspended === true;
	let timer;
	function disarm() {
		if (timer === void 0) return;
		clearTimer(timer);
		timer = void 0;
	}
	function arm() {
		if (!(options.idleMs > 0)) return;
		if (timer !== void 0) return;
		timer = setTimer(() => {
			timer = void 0;
			suspended = true;
			log(`传输层空闲超过 ${Math.round(options.idleMs / 6e4)} 分钟 ⇒ 关闭浏览器（下次使用自动重开）`);
			(async () => options.onIdle())().catch((error) => {
				log(`传输层空闲关闭失败：${error?.message ?? error}`);
			});
		}, options.idleMs);
	}
	return {
		noteUse() {
			suspended = false;
			disarm();
			arm();
		},
		stop() {
			disarm();
		},
		resume() {
			disarm();
			suspended = false;
		},
		suspend() {
			disarm();
			suspended = true;
		},
		suspended: () => suspended,
		running: () => timer !== void 0
	};
}
const TRANSPORT_HINT = "Chrome 网络栈会跟随「系统代理」（Node 则完全无视代理）。若梯子关闭时系统代理仍指向 127.0.0.1:7897，切到 Chrome 后请求会失败 —— 这时切回 Node 即可。";
/** 取 Electron 的 `net.fetch`；不可用（非 Electron 环境 / 未暴露 net）返回 undefined。 */
function electronNetFetch() {
	try {
		const impl = createRequire(import.meta.url)("electron")?.net?.fetch;
		return typeof impl === "function" ? impl : void 0;
	} catch {
		return;
	}
}
function transportSettingsPath() {
	return join(resolveDshHome(), "web-login", "transport.json");
}
function readTransportSetting() {
	try {
		const file = transportSettingsPath();
		if (!existsSync(file)) return void 0;
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		return parsed?.transport === "node" || parsed?.transport === "chromium" ? parsed.transport : void 0;
	} catch {
		return;
	}
}
function writeTransportSetting(kind) {
	const file = transportSettingsPath();
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, JSON.stringify({ transport: kind }, null, 2) + "\n", "utf8");
}
function readTransportIdleShutdownMs() {
	try {
		const file = transportSettingsPath();
		if (!existsSync(file)) return void 0;
		const value = JSON.parse(readFileSync(file, "utf8"))?.idleShutdownMs;
		return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : void 0;
	} catch {
		return;
	}
}
/**
* 决定实际用哪个。
*
* 优先级：electron.net.fetch > 系统浏览器代理 > Node fetch。
* 降级只在**启动时**按能力判定，**不做「请求失败后自动换一条重试」** ——
* 完成请求一旦重发可能就是一次重复生成，代价比"切错了手动改回来"大得多。
*/
function resolveTransportState(requested) {
	const electronFetch = electronNetFetch();
	const chromiumAvailable = electronFetch !== void 0;
	const browserAvailable = systemBrowserAvailable();
	if (requested === "chromium") {
		if (electronFetch) return {
			requested,
			effective: "chromium",
			degraded: false,
			chromiumAvailable: true,
			browserAvailable,
			viaBrowserProxy: false
		};
		if (browserAvailable) return {
			requested,
			effective: "chromium",
			degraded: false,
			chromiumAvailable: false,
			browserAvailable: true,
			viaBrowserProxy: true
		};
		return {
			requested,
			effective: "node",
			degraded: true,
			chromiumAvailable: false,
			browserAvailable: false,
			viaBrowserProxy: false
		};
	}
	return {
		requested,
		effective: "node",
		degraded: false,
		chromiumAvailable,
		browserAvailable,
		viaBrowserProxy: false
	};
}
let appliedBrowserFetch;
let currentEffectiveKind = "node";
/**
* 传输层保活心跳（单例）。
*
* 起表时机：**第一次真正用过浏览器传输层之后**（那时会话一定已经存在）。
* 绝不在 `applyTransportState` 里就起表 —— 那时浏览器还没拉起，探测必然读不到页面，
* 会被判成"死了"从而把正在启动/即将启动的会话标记失效。
*/
let transportHeartbeat;
function transportHeartbeatSnapshot() {
	return transportHeartbeat?.snapshot();
}
/**
* 空闲看门狗：**没人用就退场**。
*
* 背景（2026-10-15 用户实测）：探活（启动 20s 一次、之后每 30 分钟）每次都走传输层 ⇒
* Edge 一旦拉起就永不退场 —— DSH 刚打开 20 秒就多出一个完整 Edge 实例，用户感知是
* "打开 DSH 都变慢、一直有个大浏览器挂着"。
* ⇒ **初始即挂起**：浏览器只在第一次真实使用后才拉起（探活跳过）；空闲满
*   `idleShutdownMs`（transport.json 可配，默认 10 分钟；0 = 永不退场）自动关闭。
*/
const idleWatch = createTransportIdleWatch({
	idleMs: readTransportIdleShutdownMs() ?? 6e5,
	initiallySuspended: true,
	onIdle: () => {
		stopTransportHeartbeat();
		return shutdownBrowserTransport();
	},
	log: (message) => console.log(`[deepseek-web] ${message}`)
});
/** 探活据此跳过：浏览器没在跑时，探活只会把它重新拉起来（违背"没人用就退场"）。 */
function transportSuspended() {
	return idleWatch.suspended();
}
/** 传输层被用过一次 ⇒ 起表（幂等）。 */
function noteTransportUsed() {
	idleWatch.noteUse();
	if (!transportHeartbeat) transportHeartbeat = createTransportHeartbeat({
		probe: readTransportPageState,
		onLoggedOut: markTransportPageSessionStale,
		onOffOrigin: navigateTransportToSite,
		onDead: invalidateTransportSession
	});
	transportHeartbeat.noteTransportUsed();
}
/** 传输层关停时一并停表（否则会对着一个不存在的会话空转）。 */
function stopTransportHeartbeat() {
	transportHeartbeat?.stop();
}
/** 当前实际生效的 fetch 实现与它是哪一种 Chrome/Node 网络栈。 */
function currentEffectiveFetch() {
	if (currentEffectiveKind === "browser" && appliedBrowserFetch) return {
		fetch: appliedBrowserFetch,
		kind: "browser"
	};
	const electron = electronNetFetch();
	if (currentEffectiveKind === "electron" && electron) return {
		fetch: electron,
		kind: "electron"
	};
	return {
		fetch: globalThis.fetch,
		kind: "node"
	};
}
/** 把状态落到 webapi 的注入层（`undefined` 即还原为 Node 全局 fetch）。 */
function applyTransportState(state) {
	if (state.effective === "chromium" && state.viaBrowserProxy) {
		const rawBrowserFetch = createBrowserFetch();
		/**
		* 包一层只为一件事：**用完一次之后开始保活**。
		* （不在建 fetch 时起表 —— 那时会话还不存在，探测必然读不到页面。）
		*/
		appliedBrowserFetch = (async (...args) => {
			/**
			* ⚠️ 用 finally：**失败的请求也算"用过"**。
			* 否则会出现"浏览器因为一次失败请求被拉起，但空闲计时器从未起表"⇒ 它永远不退场
			* （2026-10-15 实测：AUTH 秒拒的请求把 Edge 拉起来后一直挂着）。
			*/
			try {
				return await rawBrowserFetch(...args);
			} finally {
				noteTransportUsed();
			}
		});
		idleWatch.suspend();
		setFetchImpl(appliedBrowserFetch);
		currentEffectiveKind = "browser";
		return;
	}
	if (appliedBrowserFetch) {
		stopTransportHeartbeat();
		idleWatch.stop();
		shutdownBrowserTransport();
		appliedBrowserFetch = void 0;
	}
	idleWatch.resume();
	if (state.effective === "chromium" && electronNetFetch()) {
		setFetchImpl(electronNetFetch());
		currentEffectiveKind = "electron";
		return;
	}
	setFetchImpl(void 0);
	currentEffectiveKind = "node";
}
/** 读设置 → 解析 → 应用，一步到位。 */
function applyTransport(requested) {
	const state = resolveTransportState(requested);
	applyTransportState(state);
	return state;
}
//#endregion
//#region src/net-diagnostics.ts
/**
* net.fetch 诊断 —— 验证「把网页端请求从 Node 网络栈切到 Chromium 网络栈」是否可行。
*
* 背景（2026-09-12 实测）：
*  - 用 Node 的 fetch（undici）与 Chrome 分别请求 tls.peet.ws，指纹差异是**结构性**的：
*    JA4 的 h1 vs h2、Node 无 GREASE、cipher 55 个 vs 15 个、扩展集合完全不同。
*    也就是说请求在 TLS 层就能被判定为「非浏览器客户端」。
*  - 参考项目 cuckoo-code / deepseek-pp 都**不让 Node 发请求**（前者内嵌浏览器、后者 hook 用户浏览器），
*    从未被风控 —— 印证了"请求从哪出去"才是关键差异。
*  - DSH 本体是 Electron，插件宿主是 **utility 进程**。官方文档：`net` 模块适用 Main + Utility，
*    且 utility 的网络请求默认走 Chromium 的 system network context。
*  - 实测能力探测（2026-09-12）确认：utility 进程里 `require('electron')` 只暴露
*    `net` 与 `systemPreferences`，其中 **`net.fetch` 是 function** ✅
*
* 所以理论上不必引入 uTLS / curl-impersonate，换一处传输层就能拿到浏览器指纹。
* 但动主路径之前必须先坐实三件事，本模块就是干这个的：
*  ① TLS/HTTP2 指纹是否真的变成浏览器（请求第三方检测站，零额度）
*  ② **能否读流式响应**（`response.body` + AbortSignal）—— 这是成败点：
*     拿不到 body 就没法读 SSE，整条改造路线直接作废。用**本地分块服务**测，
*     确定性、零外部依赖、零额度。
*  ③ 鉴权是否照常（header / cookie 原样透传：请求 DeepSeek 的 users/current，只读不生成）
*
* 另有一个可选档 `stream`：再跑一次迷你 completion（**会消耗一点额度**），
* 端到端验证 DeepSeek 的 SSE 流。默认不跑。
*
* 触发方式（两种共用同一份实现）：
*  - 接口：`POST /deepseek-web-login/api/diagnostics/net-fetch`，body `{"mode":"probe"|"stream"}`
*  - 启动时：往 `<DSH_HOME>/web-login/probe-request.json` 写 `{"mode":"probe"}` 后重启 DSH
*    （宿主进程的 HTTP 端点只有 DSH 自己的同源页面打得通，从外部 curl 会撞同源守卫；
*    读完会把文件改名为 `*.done-<时间>`，不删文件）
*/
/**
* 用一次本地分块响应，验证指定 fetch 能否**增量读流**并支持 AbortSignal。
* 导出是为了单测 —— 这条判据本身必须可被正/反向验证（见 tests/check-net-diagnostics.mjs）。
*
* 为什么不直接打远程：这一步只关心传输实现的流式能力，本地服务是确定性的 ——
* 不受外网抖动/代理影响，也不会产生任何真实请求。服务器写满 50 个分片才算完，
* 我们读到 3 个就 abort，同时观察服务端是否看到连接被断开。
*/
async function probeStreamingSupport(fetchImpl) {
	const evidence = {
		chunks: 0,
		abortedEarly: false
	};
	let server;
	let reader;
	let timer;
	let aborted = false;
	try {
		server = createServer((req, res) => {
			res.writeHead(200, {
				"content-type": "text/event-stream",
				"cache-control": "no-cache"
			});
			let n = 0;
			timer = setInterval(() => {
				n += 1;
				res.write(`data: chunk-${n}\n\n`);
				if (n >= 50) {
					if (timer) clearInterval(timer);
					res.end();
				}
			}, 20);
			req.on("close", () => {
				aborted = true;
				if (timer) clearInterval(timer);
			});
		});
		await new Promise((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => resolve());
		});
		server.unref();
		evidence.url = `http://127.0.0.1:${server.address()?.port}/`;
		const controller = new AbortController();
		const response = await fetchImpl(evidence.url, { signal: controller.signal });
		evidence.status = response.status;
		evidence.hasBody = !!response.body;
		if (!response.body) {
			evidence.ok = false;
			evidence.error = "response.body 为空 —— 无法读 SSE，改造路线不成立";
			return evidence;
		}
		reader = response.body.getReader();
		const decoder = new TextDecoder();
		let text = "";
		while (evidence.chunks < 3) {
			const { value, done } = await reader.read();
			if (done) break;
			evidence.chunks += 1;
			text += decoder.decode(value, { stream: true });
		}
		evidence.sample = text.slice(0, 60);
		controller.abort();
		await new Promise((resolve) => setTimeout(resolve, 150));
		evidence.abortedEarly = aborted;
		evidence.ok = evidence.chunks >= 3 && evidence.abortedEarly;
		if (evidence.chunks < 3) evidence.error = `只读到 ${evidence.chunks} 个分片，疑似被整体缓冲`;
		else if (!evidence.abortedEarly) evidence.error = "abort 之后服务端仍认为连接开着，AbortSignal 可能未生效";
		return evidence;
	} catch (error) {
		evidence.ok = false;
		evidence.error = error?.message ?? String(error);
		return evidence;
	} finally {
		try {
			await reader?.cancel();
		} catch {}
		if (timer) clearInterval(timer);
		try {
			server?.closeAllConnections?.();
			server?.close();
		} catch {}
	}
}
/**
* 跑一轮诊断。
*
* `probe`（默认，**零额度**）：指纹 + 流式能力 + 鉴权，三步都不产生生成请求。
* `stream`：在 probe 之上再跑一次迷你 completion（**会消耗一点额度**），端到端验证 DeepSeek 的 SSE。
*
* 整个过程**不改变主请求路径** —— 注入的传输层用完即还原（finally 保证）。
*/
async function runNetFetchDiagnostics(auth, mode = "probe") {
	const { fetch: netFetch, kind: transportKind } = currentEffectiveFetch();
	if (transportKind === "node") return {
		ok: false,
		error: "当前实际生效的是 Node fetch，未启用 Chrome 网络栈"
	};
	const transportLabel = transportKind === "browser" ? "浏览器代理" : "electron.net.fetch";
	const transportBefore = fetchImplKind();
	const results = [];
	try {
		const response = await netFetch("https://tls.peet.ws/api/all");
		const payload = await response.json();
		results.push({
			step: `① ${transportLabel} → tls.peet.ws（指纹）`,
			ok: true,
			status: response.status,
			ja3_hash: payload?.tls?.ja3_hash,
			ja4: payload?.tls?.ja4,
			http2_hash: payload?.http2?.akamai_fingerprint_hash,
			http_version: payload?.http_version,
			ua: String(payload?.user_agent ?? "").slice(0, 70)
		});
	} catch (error) {
		results.push({
			step: `① ${transportLabel} → tls.peet.ws（指纹）`,
			ok: false,
			error: error?.message ?? String(error)
		});
	}
	results.push({
		step: `② ${transportLabel} 本地分块流（response.body + AbortSignal）`,
		...await probeStreamingSupport(netFetch)
	});
	if (!auth) results.push({
		step: `③ ${transportLabel} → users/current（鉴权）`,
		ok: false,
		error: "尚未登录"
	});
	else try {
		const started = Date.now();
		const response = await netFetch("https://chat.deepseek.com/api/v0/users/current", {
			headers: buildDsHeaders(auth),
			signal: AbortSignal.timeout(2e4)
		});
		const text = await response.text();
		results.push({
			step: `③ ${transportLabel} → users/current（鉴权）`,
			ok: response.ok,
			status: response.status,
			ms: Date.now() - started,
			body: text.slice(0, 240)
		});
	} catch (error) {
		results.push({
			step: `③ ${transportLabel} → users/current（鉴权）`,
			ok: false,
			error: error?.message ?? String(error)
		});
	}
	if (mode === "stream" && auth) {
		setFetchImpl(netFetch);
		try {
			const started = Date.now();
			let chunks = 0;
			let sample = "";
			for await (const event of streamWebCompletion(auth, {
				prompt: "只回复两个字：好的",
				thinkingEnabled: false,
				modelType: "default",
				refFileIds: [],
				idleTimeoutMs: 3e4,
				onDeleteSession: (sessionId) => scheduleDeleteSession(auth, sessionId)
			})) if (event?.kind === "text") {
				chunks += 1;
				sample += String(event.text ?? "");
				if (chunks >= 6) break;
			}
			results.push({
				step: `④ ${transportLabel} → DeepSeek 流式 completion（端到端）`,
				ok: true,
				text_chunks: chunks,
				ms: Date.now() - started,
				sample: sample.slice(0, 80)
			});
		} catch (error) {
			results.push({
				step: `④ ${transportLabel} → DeepSeek 流式 completion（端到端）`,
				ok: false,
				code: error?.code,
				error: error?.message ?? String(error)
			});
		} finally {
			if (transportBefore === "injected") setFetchImpl(netFetch);
			else setFetchImpl();
			const now = fetchImplKind();
			results.push({
				step: "传输层已还原",
				ok: now === transportBefore,
				was: transportBefore,
				now,
				...now === transportBefore ? {} : { error: "还原后与诊断前不一致，请重启 DSH" }
			});
		}
	}
	return {
		ok: true,
		mode,
		transportKind,
		transportBefore,
		transportAfter: fetchImplKind(),
		results
	};
}
/** 启动探测的标记文件路径（与 gate.json 同目录，沿用 DSH_HOME 约定）。 */
function probeRequestPath() {
	return join(resolveDshHome(), "web-login", "probe-request.json");
}
/**
* 读并"消费"启动探测请求。读到就返回 mode，并把文件改名为 `*.done-<时间戳>`
* （本机禁止删除文件，用改名表示已执行；也留作历史记录）。
*/
function consumeProbeRequest() {
	const file = probeRequestPath();
	try {
		if (!existsSync(file)) return void 0;
		let mode = "probe";
		try {
			if (JSON.parse(readFileSync(file, "utf8"))?.mode === "stream") mode = "stream";
		} catch {}
		const stamp = (/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-");
		renameSync(file, `${file}.done-${stamp}`);
		return mode;
	} catch {
		return;
	}
}
/** 单日文件软上限：超过就不再追加（避免异常情况下把磁盘写爆）。 */
const DAY_FILE_SOFT_LIMIT_BYTES$1 = 2097152;
function ledgerDir() {
	return join(webLoginDir(), "ledger");
}
function dayFile$1(at) {
	const date = new Date(at);
	const stamp = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
	return join(ledgerDir(), `${stamp}.jsonl`);
}
function listDayFiles$1() {
	try {
		return readdirSync(ledgerDir()).filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort();
	} catch {
		return [];
	}
}
/**
* 追加一条。**永不抛错** —— 台账是旁路设施，绝不能因为它写失败而影响调用。
*/
function noteCall(entry) {
	try {
		const file = dayFile$1(entry.at);
		mkdirSync(join(file, ".."), { recursive: true });
		try {
			if (statSync(file).size > DAY_FILE_SOFT_LIMIT_BYTES$1) return;
		} catch {}
		appendFileSync(file, `${JSON.stringify(entry)}\n`, "utf8");
	} catch {}
}
/** 删除超过保留期的台账文件（插件自己的数据，按天滚动清理）。 */
function pruneLedger(keepDays = 7) {
	const cutoff = Date.now() - keepDays * 864e5;
	let removed = 0;
	for (const name of listDayFiles$1()) {
		const stamp = name.replace(/\.jsonl$/, "");
		const at = Date.parse(`${stamp}T00:00:00`);
		if (!Number.isFinite(at) || at >= cutoff) continue;
		try {
			rmSync(join(ledgerDir(), name), { force: true });
			removed += 1;
		} catch {}
	}
	return removed;
}
function readEntries$1(sinceMs) {
	const out = [];
	for (const name of listDayFiles$1()) {
		const stamp = name.replace(/\.jsonl$/, "");
		const dayEnd = Date.parse(`${stamp}T23:59:59.999`);
		if (Number.isFinite(dayEnd) && dayEnd < sinceMs) continue;
		let text = "";
		try {
			text = readFileSync(join(ledgerDir(), name), "utf8");
		} catch {
			continue;
		}
		for (const line of text.split("\n")) {
			if (!line) continue;
			try {
				const parsed = JSON.parse(line);
				if (Number.isFinite(parsed?.at) && parsed.at >= sinceMs) out.push(parsed);
			} catch {}
		}
	}
	out.sort((a, b) => a.at - b.at);
	return out;
}
/** 失败分类：把语义错误码翻成"人话"，同类合并。 */
function failureBucket(entry) {
	if (entry.muted) return "账号被限制";
	if (entry.throttled) return "限流（发太频繁）";
	if (entry.code === "RATE_LIMIT") return "限流（未分类）";
	if (entry.code === "AUTH" || entry.code === "MISSING_CREDENTIAL") return "登录态问题";
	if (entry.code === "TRANSPORT" || entry.code === "TIMEOUT") return "网络 / 超时";
	if (entry.code === "CONTEXT_WINDOW_EXCEEDED") return "上下文超限";
	if (entry.code === "ABORTED") return "被取消";
	return entry.code ? `其它（${entry.code}）` : "其它";
}
function percentile(sorted, ratio) {
	if (sorted.length === 0) return 0;
	return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * ratio)))];
}
/**
* 汇总最近 `hours` 小时。
*
* `hours` 会先**取整并夹到 1–72**：以前直接把入参喂给 `new Array(hours)`，而路由只 clamp
* 没取整 → `?hours=1.5` 直接 `RangeError`（已复现）。
*
* 间隔只统计**对话类**调用（`purpose === 'chat'`），并且**按账号分组**：
*  - 跨账号算间隔没有意义（两个号的节奏互不相干，混在一起只会把分布拉平）；
*  - `at` 是**结束**时刻，所以"这次等了多久" = `本次开始 − 上次结束`（`at - ms` 即本次开始）。
*    直接拿相邻 `at` 相减，会把上一轮的生成耗时算进"等待"里；
*  - **失败的调用同样计入**：失败也占用了等待窗口，跳过它们只会把间隔拉大。
*
* 负数保留（表示可能与上一轮重叠，例如被抢占后重发）。要毫秒级精确就得新增显式
* `startedAt` 字段，而不是从 `ms` 反推 —— 旧台账只能按现在的算法近似。
*/
function summarizeLedger(input = 24) {
	const hours = Number.isFinite(input) ? Math.min(72, Math.max(1, Math.floor(input))) : 24;
	const now = Date.now();
	const entries = readEntries$1(now - hours * 36e5).filter((entry) => entry.at <= now && Number.isFinite(entry.ms) && entry.ms >= 0);
	const failures = {};
	const hourly = new Array(hours).fill(0);
	const hourlyFailed = new Array(hours).fill(0);
	let succeeded = 0;
	const groups = /* @__PURE__ */ new Map();
	for (const entry of entries) {
		const bucket = Math.floor((now - entry.at) / 36e5);
		if (bucket >= 0 && bucket < hours) {
			hourly[hours - 1 - bucket] += 1;
			if (!entry.ok) hourlyFailed[hours - 1 - bucket] += 1;
		}
		if (entry.ok) succeeded += 1;
		else {
			const key = failureBucket(entry);
			failures[key] = (failures[key] ?? 0) + 1;
		}
		if (entry.purpose === "chat") {
			const key = entry.accountId ?? "unknown";
			const list = groups.get(key) ?? [];
			list.push(entry);
			groups.set(key, list);
		}
	}
	const gaps = [];
	for (const list of groups.values()) {
		list.sort((a, b) => a.at - a.ms - (b.at - b.ms));
		let lastEnd;
		for (const entry of list) {
			if (lastEnd !== void 0) gaps.push(entry.at - entry.ms - lastEnd);
			lastEnd = Math.max(lastEnd ?? entry.at, entry.at);
		}
	}
	gaps.sort((a, b) => a - b);
	let files = 0;
	let bytes = 0;
	for (const name of listDayFiles$1()) {
		files += 1;
		try {
			bytes += statSync(join(ledgerDir(), name)).size;
		} catch {}
	}
	return {
		hours,
		calls: entries.length,
		succeeded,
		failed: entries.length - succeeded,
		failures,
		hourlyFailed,
		gaps: gaps.length > 0 ? {
			samples: gaps.length,
			min: gaps[0],
			p50: percentile(gaps, .5),
			p90: percentile(gaps, .9),
			max: gaps[gaps.length - 1]
		} : null,
		hourly,
		footprint: {
			files,
			bytes
		},
		byAccount: Array.from(groups.entries()).map(([accountId, list]) => ({
			accountId,
			calls: list.length,
			succeeded: list.filter((entry) => entry.ok).length,
			failed: list.filter((entry) => !entry.ok).length
		}))
	};
}
/** 单日文件软上限：超过就不再追加（异常情况下别把磁盘写爆）。 */
const DAY_FILE_SOFT_LIMIT_BYTES = 2097152;
/**
* 把适配器的一次上报整理成一条记录。宿主 `recordCallOutcome` 直接调它。
*
* 抽成纯函数是因为**它是唯一一段"没人守"的胶水**：适配器那边有用例（noteCall 收到了 token）、
* 存储这边也有（noteUsage 读得回来），中间这几行一旦写错（比如把 `server` 恒写成 true，
* 界面就会把估算值说成服务端口径）没有任何断言会响。
*/
function usageEntryFrom(info, at) {
	const safe = (value) => {
		const n = Number(value);
		return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
	};
	return {
		at,
		...info.accountId ? { accountId: info.accountId } : {},
		purpose: info.purpose,
		...info.model ? { model: info.model } : {},
		ok: info.ok,
		in: safe(info.tokens?.inputTokens),
		out: safe(info.tokens?.outputTokens),
		...Number.isFinite(info.tokens?.reasoningTokens) ? { reasoning: safe(info.tokens?.reasoningTokens) } : {},
		...info.tokens ? { server: info.tokens.serverTotal === true } : {}
	};
}
function usageDir() {
	return join(webLoginDir(), "usage");
}
/** 本地时区的 `YYYY-MM-DD`。**不能用 toISOString**（那是 UTC，晚上 8 点后会把日期算到明天）。 */
function localDateKey(at) {
	const date = new Date(at);
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
function dayFile(at) {
	return join(usageDir(), `${localDateKey(at)}.jsonl`);
}
function listDayFiles() {
	try {
		return readdirSync(usageDir()).filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort();
	} catch {
		return [];
	}
}
/**
* 追加一条。**永不抛错** —— 用量是旁路设施，绝不能因为它写失败而影响调用。
*/
function noteUsage(entry) {
	try {
		const file = dayFile(entry.at);
		mkdirSync(usageDir(), { recursive: true });
		try {
			if (statSync(file).size > DAY_FILE_SOFT_LIMIT_BYTES) return;
		} catch {}
		appendFileSync(file, `${JSON.stringify(entry)}\n`, "utf8");
	} catch {}
}
/** 删除超过保留期的文件（插件自己的数据，按天滚动清理）。 */
function pruneUsage(keepDays = 90) {
	const cutoff = Date.now() - keepDays * 864e5;
	let removed = 0;
	for (const name of listDayFiles()) {
		const stamp = name.replace(/\.jsonl$/, "");
		const at = Date.parse(`${stamp}T00:00:00`);
		if (!Number.isFinite(at) || at >= cutoff) continue;
		try {
			rmSync(join(usageDir(), name), { force: true });
			removed += 1;
		} catch {}
	}
	return removed;
}
/** 规整天数参数：非数 → 默认 30；越界 → 夹到 0~USAGE_MAX_DAYS；**必须取整**。 */
function clampUsageDays(value, fallback = 30) {
	const n = Number(value);
	if (!Number.isFinite(n)) return fallback;
	return Math.max(0, Math.min(90, Math.floor(n)));
}
function readEntries(sinceMs) {
	const out = [];
	for (const name of listDayFiles()) {
		const stamp = name.replace(/\.jsonl$/, "");
		const dayEnd = Date.parse(`${stamp}T23:59:59.999`);
		if (Number.isFinite(dayEnd) && dayEnd < sinceMs) continue;
		let text = "";
		try {
			text = readFileSync(join(usageDir(), name), "utf8");
		} catch {
			continue;
		}
		for (const line of text.split("\n")) {
			if (!line) continue;
			try {
				const parsed = JSON.parse(line);
				if (Number.isFinite(parsed?.at) && parsed.at >= sinceMs) out.push(parsed);
			} catch {}
		}
	}
	out.sort((a, b) => a.at - b.at);
	return out;
}
function emptyDay(date) {
	return {
		date,
		calls: 0,
		ok: 0,
		in: 0,
		out: 0,
		serverCalls: 0
	};
}
function bumpGroup(map, key, entry) {
	const item = map.get(key) ?? {
		key,
		calls: 0,
		in: 0,
		out: 0
	};
	item.calls += 1;
	item.in += entry.in;
	item.out += entry.out;
	map.set(key, item);
}
/** 分组结果按 token 总量降序（界面直接照顺序画横条，不用再排）。 */
function sortedGroups(map) {
	return Array.from(map.values()).sort((a, b) => b.in + b.out - (a.in + a.out) || b.calls - a.calls);
}
/**
* 纯聚合：喂条目数组出汇总。**刻意不碰 fs** —— 这样用例可以直接喂字面量测边界
* （空数据、跨天、只有失败、没有服务端口径…），不用造临时目录。
*
* `days` = 0 表示"全部（受保留期约束）"；否则从"今天"往前数 `days` 天，
* **并把没有调用的日子补齐成 0**（趋势图需要等距时间轴）。
*
* 🔴 **只聚合落在时间轴内的条目**：窗口外的条目直接丢掉，而不是只从柱子里漏掉。
* 否则「总计」和图上画出来的会不一致 —— 那种"数字对不上"的现象最难排查。
*/
function aggregateUsage(entries, options = {}) {
	const now = options.now ?? Date.now();
	const days = clampUsageDays(options.days ?? 30);
	const DAY = 864e5;
	const earliest = entries.reduce((min, item) => {
		const key = localDateKey(item.at);
		return min === null || key < min ? key : min;
	}, null);
	const axisStart = days > 0 ? localDateKey(now - (days - 1) * DAY) : earliest ?? localDateKey(now);
	const axisEnd = localDateKey(now);
	const byModel = /* @__PURE__ */ new Map();
	const byAccount = /* @__PURE__ */ new Map();
	const byPurpose = /* @__PURE__ */ new Map();
	const byDate = /* @__PURE__ */ new Map();
	let calls = 0;
	let ok = 0;
	let inSum = 0;
	let outSum = 0;
	let serverCalls = 0;
	let from = null;
	let to = null;
	for (const entry of entries) {
		const date = localDateKey(entry.at);
		if (date < axisStart || date > axisEnd) continue;
		calls += 1;
		if (entry.ok) ok += 1;
		inSum += entry.in;
		outSum += entry.out;
		if (entry.server) serverCalls += 1;
		if (from === null || date < from) from = date;
		if (to === null || date > to) to = date;
		const day = byDate.get(date) ?? emptyDay(date);
		day.calls += 1;
		if (entry.ok) day.ok += 1;
		day.in += entry.in;
		day.out += entry.out;
		if (entry.server) day.serverCalls += 1;
		byDate.set(date, day);
		bumpGroup(byModel, entry.model || "(未标注)", entry);
		bumpGroup(byAccount, entry.accountId ?? "(未知账号)", entry);
		bumpGroup(byPurpose, entry.purpose, entry);
	}
	const series = [];
	const startNoon = Date.parse(`${axisStart}T12:00:00`);
	const endNoon = Date.parse(`${axisEnd}T12:00:00`);
	const steps = Math.max(0, Math.min(91, Math.round((endNoon - startNoon) / DAY)));
	for (let i = 0; i <= steps; i++) {
		const key = localDateKey(startNoon + i * DAY);
		series.push(byDate.get(key) ?? emptyDay(key));
	}
	let files = 0;
	let bytes = 0;
	for (const name of listDayFiles()) {
		files += 1;
		try {
			bytes += statSync(join(usageDir(), name)).size;
		} catch {}
	}
	return {
		days,
		totals: {
			calls,
			ok,
			failed: calls - ok,
			in: inSum,
			out: outSum,
			total: inSum + outSum,
			serverCalls,
			avgPerCall: calls > 0 ? Math.round((inSum + outSum) / calls) : 0
		},
		series,
		byModel: sortedGroups(byModel),
		byAccount: sortedGroups(byAccount),
		byPurpose: sortedGroups(byPurpose),
		coverage: {
			from,
			to,
			files,
			bytes
		}
	};
}
/** 读盘 + 聚合。入参可以是查询串里拿到的字符串（路由直接透传 URL 参数，别在调用处各转一次）。 */
function summarizeUsage(input = 30) {
	const days = clampUsageDays(input);
	const now = Date.now();
	return aggregateUsage(readEntries(days > 0 ? (/* @__PURE__ */ new Date(now - (days - 1) * 864e5)).setHours(0, 0, 0, 0) : 0), {
		days,
		now
	});
}
/** 目录是否存在（界面用来区分"还没跑过"与"跑了但没数据"）。 */
function usageExists() {
	try {
		return existsSync(usageDir());
	} catch {
		return false;
	}
}
//#endregion
//#region src/update-check.ts
/**
* 检查更新 —— 比对自身版本与 GitHub Releases 的 latest。
*
* 借鉴 workbuddy-switch 的「自动更新」。它是 Tauri 桌面 App，能签名校验后**整包升级**；
* 我们是 DSH 插件，**装不了包**，所以只做"检查 + 告诉你 + 给链接"这一段。
*
* ⚠️ 三个必须守住的点：
*  1. **短超时 + 优雅失败**：GitHub API 在国内常常连不上（或要走代理）。
*     查更新失败绝不能把设置页卡住或让它报错 —— 失败就如实说"没查到"。
*  2. **走当前传输层**：用插件自己的 fetch（默认 Chromium 网络栈），
*     这样"系统代理开着"时也能跟着走，和网页端请求的环境一致。
*  3. **只读**：只 GET 一个 releases 接口，不带任何凭证。
*/
/** 仓库地址（发布源）。 */
const RELEASE_REPO = "cv-superding/dsh-deepseek-web-login";
/** 把 `v1.2.3` / `1.2.3-beta.1` 解析成可比较的数字数组（只取前三段数字）。 */
function parseVersion(input) {
	const match = /v?(\d+)\.(\d+)\.(\d+)/.exec(String(input ?? "").trim());
	if (!match) return void 0;
	return [
		Number(match[1]),
		Number(match[2]),
		Number(match[3])
	];
}
/** a 是否严格大于 b（无法解析时返回 false —— 宁可说"没有更新"）。 */
function isNewer(a, b) {
	const left = parseVersion(a);
	const right = parseVersion(b);
	if (!left || !right) return false;
	for (let i = 0; i < 3; i += 1) if (left[i] !== right[i]) return left[i] > right[i];
	return false;
}
/**
* 查一次最新版本。
*
* @param current 当前版本
* @param fetchImpl 注入的 fetch（默认由宿主传入当前传输层）
*/
async function checkForUpdate(current, fetchImpl) {
	const checkedAt = (/* @__PURE__ */ new Date()).toISOString();
	const base = {
		ok: false,
		current,
		hasUpdate: false,
		checkedAt
	};
	try {
		const response = await fetchImpl(`https://api.github.com/repos/${RELEASE_REPO}/releases/latest`, {
			headers: {
				accept: "application/vnd.github+json",
				"user-agent": `${RELEASE_REPO}-plugin`
			},
			signal: AbortSignal.timeout(8e3)
		});
		if (!response.ok) return {
			...base,
			error: `GitHub 返回 HTTP ${response.status}${response.status === 403 ? "（可能是接口限流，稍后再试）" : ""}`
		};
		const payload = await response.json();
		const latest = String(payload?.tag_name ?? "").replace(/^v/, "");
		if (!latest) return {
			...base,
			error: "Release 数据里没有版本号"
		};
		return {
			ok: true,
			current,
			latest,
			hasUpdate: isNewer(latest, current),
			...typeof payload?.html_url === "string" ? { url: payload.html_url } : {},
			...typeof payload?.published_at === "string" ? { publishedAt: payload.published_at } : {},
			...typeof payload?.body === "string" ? { notes: payload.body.split("\n").slice(0, 6).join("\n") } : {},
			checkedAt
		};
	} catch (error) {
		const message = error?.name === "TimeoutError" || /timeout|aborted/i.test(String(error?.message)) ? "连接 GitHub 超时（国内常见；梯子开着的话它会跟随系统代理）" : `连接 GitHub 失败：${error?.message ?? error}`;
		return {
			...base,
			error: message
		};
	}
}
//#endregion
//#region src/version.ts
/**
* 本插件版本号 —— 单一事实来源是 `package.json`，这里做一层运行时读取 + 兜底常量。
*
* 为什么要兜底常量：`package.json` 相对 `lib/index.js` 在上一级目录，
* 正常安装（作为 npm 包）一定在；但 bunder/注入式装配不一定。
* 兜底常量与 package.json 的一致性由 `tests/check-smoke.mjs` 守着，不会漂。
*/
/** 与 package.json 保持一致的兜底版本（由测试保证不会漂）。 */
const FALLBACK_VERSION = "2.4.1";
let cached;
/** 本插件版本（如 `0.1.26`）。 */
function pluginVersion() {
	if (cached) return cached;
	try {
		const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
		const parsed = JSON.parse(raw);
		if (typeof parsed?.version === "string" && parsed.version) {
			cached = parsed.version;
			return cached;
		}
	} catch {}
	cached = FALLBACK_VERSION;
	return cached;
}
//#endregion
//#region src/credentials.ts
/**
* 本机保存的登录凭据（**仅用于一键重登**）。
*
* 为什么需要：网页版的会话 cookie 里有三项是**会话级**的 —— 浏览器进程一退出就没了，
* 而站点刷新令牌/换登录都会让插件手里那份失效。于是"重登"成了高频动作，每敲一次手机号+密码
* 都很烦（用户 2026-11-04 明确要求）。
*
* 🔴 安全边界（必须让用户知道，不玩"伪加密"）：
*  - 文件是 **明文** `~/.dsh/web-login/credentials.json`，权限 `0600`；
*  - 只在本机、只在用户**显式勾选"记住密码"**时写入；
*  - 不写进账号记录（那是会被导出/备份的），单独一个文件，删它一个就清干净；
*  - 登录仍在**页面上下文**里做（`browserLogin({credentials})`），不在 Node 侧发密码 ——
*    直连会被判 `RISK_DEVICE_DETECTED`。
*/
function filePath$1() {
	return join(webLoginDir(), "credentials.json");
}
function readStore() {
	try {
		const raw = readFileSync(filePath$1(), "utf8");
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
	} catch {
		return {};
	}
}
function writeStore(store) {
	const path = filePath$1();
	const dir = webLoginDir();
	if (!existsSync(dir)) mkdirSync(dir, {
		recursive: true,
		mode: 448
	});
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, JSON.stringify(store, null, 2), {
		encoding: "utf8",
		mode: 384
	});
	renameSync(tmp, path);
	try {
		chmodSync(path, 384);
	} catch {}
}
/** 读某个 key（账号 id 或邮箱）的凭据。 */
function loadCredential(key) {
	if (!key) return void 0;
	const store = readStore();
	const hit = store[key];
	if (hit && typeof hit.email === "string" && typeof hit.password === "string") return hit;
	return Object.values(store).find((item) => item?.email === key);
}
/** 任意一条可用凭据（重登时账户 id 可能对不上，用它兜底）。 */
function anyCredential() {
	return Object.values(readStore()).find((item) => item?.email && item?.password);
}
/** 保存/更新。key 建议用账号 id；同时按邮箱存一份，便于换 key 后仍能找回。 */
function saveCredential(key, credentials) {
	const email = String(credentials.email ?? "").trim();
	const password = String(credentials.password ?? "");
	if (!email || !password) return;
	const store = readStore();
	const entry = {
		email,
		password,
		savedAt: (/* @__PURE__ */ new Date()).toISOString()
	};
	if (key) store[key] = entry;
	store[email] = entry;
	writeStore(store);
}
/** 删除（key 与对应邮箱两条都删）。 */
function clearCredential(key) {
	if (!key) return false;
	const store = readStore();
	let removed = false;
	const email = store[key]?.email;
	if (store[key]) {
		delete store[key];
		removed = true;
	}
	if (email && store[email]) {
		delete store[email];
		removed = true;
	}
	if (removed) writeStore(store);
	return removed;
}
/** 有没有保存过（只报布尔，不吐密码）。 */
function hasSavedCredential(key) {
	return Boolean(loadCredential(key) || anyCredential());
}
//#endregion
//#region src/login-guard.ts
/**
* 登录熔断：**别让用户在"环境已被站点限制"的时候一直点登录**。
*
* 现场（2026-11-04 用户截图）：`chat.deepseek.com/sign_in` 弹出
* 「由于违规次数过多，你的账户已被临时停用」—— 换任何账号都一样。
* 这是**环境级**（IP / 设备指纹）判定，重试只会加重；而面板上"登录"按钮
* 每点一次都是一次新的登录尝试，用户自然会一直点。
*
* 策略（简单、可解释）：
*  - 连续失败 3 次 ⇒ 冷却 **30 分钟**；
*  - 连续失败 5 次 ⇒ 冷却 **6 小时**（基本就是"这台机器今天别试了"）；
*  - 成功一次 ⇒ 计数清零。
* 状态落盘在 `~/.dsh/web-login/login-guard.json`（重启也记得住，否则重启即"解锁"）。
*/
const COOLDOWN_STEPS = [{
	failures: 5,
	ms: 216e5,
	hint: "连续失败太多，冷却 6 小时"
}, {
	failures: 3,
	ms: 18e5,
	hint: "连续失败，冷却 30 分钟"
}];
function filePath() {
	return join(webLoginDir(), "login-guard.json");
}
function read() {
	try {
		const parsed = JSON.parse(readFileSync(filePath(), "utf8"));
		return {
			failures: Number(parsed?.failures) || 0,
			blockedUntil: Number(parsed?.blockedUntil) || 0,
			lastFailureAt: Number(parsed?.lastFailureAt) || 0,
			lastReason: typeof parsed?.lastReason === "string" ? parsed.lastReason : void 0
		};
	} catch {
		return {
			failures: 0,
			blockedUntil: 0,
			lastFailureAt: 0
		};
	}
}
function write(state) {
	try {
		const dir = webLoginDir();
		if (!existsSync(dir)) mkdirSync(dir, {
			recursive: true,
			mode: 448
		});
		const path = filePath();
		const tmp = `${path}.tmp-${process.pid}`;
		writeFileSync(tmp, JSON.stringify(state, null, 2), {
			encoding: "utf8",
			mode: 384
		});
		renameSync(tmp, path);
	} catch {}
}
/** 现在能不能发起登录。 */
function canAttemptLogin(now = Date.now()) {
	const state = read();
	if (state.blockedUntil > now) {
		const waitMinutes = Math.max(1, Math.ceil((state.blockedUntil - now) / 6e4));
		return {
			allowed: false,
			waitMinutes,
			message: `登录冷却中（还需 ${waitMinutes} 分钟）—— 站点可能已对这台机器/这个网络做了限制（常见提示："由于违规次数过多，你的账户已被临时停用"）。冷却期内继续尝试只会加重判定：请换网络（手机热点/另一条宽带）或等冷却结束再试。`
		};
	}
	return { allowed: true };
}
/** 记一次失败；到阈值就进入冷却。 */
function recordLoginFailure(reason, now = Date.now()) {
	const state = read();
	state.failures += 1;
	state.lastFailureAt = now;
	state.lastReason = reason;
	const step = COOLDOWN_STEPS.find((item) => state.failures >= item.failures);
	if (step) {
		state.blockedUntil = now + step.ms;
		write(state);
		return canAttemptLogin(now);
	}
	write(state);
	return { allowed: true };
}
/** 记一次成功：清零。 */
function recordLoginSuccess() {
	write({
		failures: 0,
		blockedUntil: 0,
		lastFailureAt: 0
	});
}
/** 面板展示用（不改状态）。 */
function loginGuardStatus(now = Date.now()) {
	const state = read();
	return {
		...state,
		cooling: state.blockedUntil > now
	};
}
/** `~/.dsh/web-login/sessions-in-use.json`（与 gate.json / 账号库同目录）。 */
function sessionJournalPath() {
	return join(webLoginDir(), "sessions-in-use.json");
}
function sanitizeEntry(raw) {
	const accountId = typeof raw?.accountId === "string" ? raw.accountId.trim() : "";
	const sessionId = typeof raw?.sessionId === "string" ? raw.sessionId.trim() : "";
	if (!accountId || !sessionId) return void 0;
	return {
		accountId,
		sessionId,
		pid: Number.isFinite(raw?.pid) ? Math.floor(raw.pid) : 0,
		at: Number.isFinite(raw?.at) ? Math.floor(raw.at) : 0,
		state: raw?.state === "queued" ? "queued" : "slot"
	};
}
/**
* 读日志。文件不存在 / 损坏 / 结构不对一律当作**空**（绝不因此让插件启动失败）；
* 单条坏记录被丢掉，其余照常可用。
*/
function readJournal(file = sessionJournalPath()) {
	try {
		if (!existsSync(file)) return [];
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		const raw = Array.isArray(parsed) ? parsed : parsed?.entries;
		if (!Array.isArray(raw)) return [];
		const out = [];
		for (const item of raw) {
			const entry = sanitizeEntry(item);
			if (entry) out.push(entry);
		}
		return out;
	} catch {
		return [];
	}
}
/** 原子写：先写同目录临时文件再 rename，避免中途被杀留下半截 JSON。 */
function writeJournal(entries, file = sessionJournalPath()) {
	const dir = dirname(file);
	try {
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	} catch {}
	const payload = `${JSON.stringify({
		version: 1,
		entries
	}, null, 2)}\n`;
	const tmp = `${file}.tmp-${process.pid}`;
	try {
		writeFileSync(tmp, payload, {
			encoding: "utf8",
			mode: 384
		});
		try {
			renameSync(tmp, file);
		} catch {
			writeFileSync(file, payload, {
				encoding: "utf8",
				mode: 384
			});
			try {
				unlinkSync(tmp);
			} catch {}
		}
	} catch {}
}
/** 记一条（同一 sessionId 覆盖）。 */
function upsertJournalEntry(entry, file = sessionJournalPath()) {
	const next = {
		accountId: entry.accountId,
		sessionId: entry.sessionId,
		pid: entry.pid ?? process.pid,
		at: entry.at ?? Date.now(),
		state: entry.state ?? "slot"
	};
	const entries = readJournal(file).filter((item) => item.sessionId !== next.sessionId);
	entries.push(next);
	writeJournal(entries, file);
}
/** 确认删掉 → 摘掉这条。 */
function removeJournalEntry(sessionId, file = sessionJournalPath()) {
	const entries = readJournal(file);
	const kept = entries.filter((item) => item.sessionId !== sessionId);
	if (kept.length === entries.length) return;
	writeJournal(kept, file);
}
/** 进程是否还活着（判断"写记录的那个进程走了没有"）。 */
function isProcessAlive(pid) {
	if (!Number.isFinite(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code === "EPERM";
	}
}
/**
* 纯决策：每一条记录该怎么办。**不碰磁盘、不发请求**，可离线测。
*
* 判定顺序有意如此：
*   ① 进程还活着 → 保留（多实例共用同一个 DSH_HOME 时，别删另一个实例正在用的会话）；
*   ② 用户不允许删（`keep` / `deleteWebSessions: false`）→ 保留，等以后允许了再扫；
*   ③ 账号已被移除 → 放弃（没凭证，留着也删不掉）；
*   ④ 其余 → 补删。
*/
function planStartupSweep(entries, options) {
	const isAlive = options.isAlive ?? isProcessAlive;
	const plan = {
		toDelete: [],
		dropped: [],
		kept: []
	};
	for (const entry of entries) {
		if (entry.pid === options.ownPid || isAlive(entry.pid)) {
			plan.kept.push(entry);
			continue;
		}
		if (!options.deleteEnabled || options.mode === "keep") {
			plan.kept.push(entry);
			continue;
		}
		if (!options.accountExists(entry.accountId)) {
			plan.dropped.push(entry);
			continue;
		}
		plan.toDelete.push(entry);
	}
	return plan;
}
/**
* 启动扫尾：读日志 → 决策 → 对每条该补删的调用 `onSweep`（由调用方排进清理器，
* 那里才有账号凭证与节流）。
*
* **不在这里清记录**：记录要留到"确认删掉"（`removeJournalEntry` 由删除回执触发）。
* 这样即使本次删除失败、或者进程又在中途被杀，下次启动还能再补。
* 唯一会立刻移除的是 `dropped`（账号没了，永远删不掉）。
*/
function runStartupSweep(options) {
	const file = options.file ?? sessionJournalPath();
	const entries = readJournal(file);
	if (entries.length === 0) return {
		scheduled: 0,
		dropped: 0,
		kept: 0
	};
	const plan = planStartupSweep(entries, options);
	let scheduled = 0;
	for (const entry of plan.toDelete) try {
		options.onSweep(entry);
		scheduled += 1;
	} catch {
		plan.kept.push(entry);
	}
	if (plan.dropped.length > 0) writeJournal([...plan.kept, ...plan.toDelete], file);
	if (scheduled > 0) options.log?.(`deepseek-web: 上次退出遗留了 ${scheduled} 个临时会话，已交给清理器补删`);
	if (plan.dropped.length > 0) options.log?.(`deepseek-web: ${plan.dropped.length} 个遗留会话的账号已不在账号库里，无法回收（已从记录移除）`);
	return {
		scheduled,
		dropped: plan.dropped.length,
		kept: plan.kept.length
	};
}
//#endregion
//#region src/account-groups.ts
/**
* 账号分组：组定义落盘 + 列表按组分区。
*
* ── 为什么要单独一个文件，而不是把组名写进每条账号记录 ──
*
* 1. 组要能**改名** —— 写进账号记录的话，改一次要遍历所有账号文件；
* 2. 组要能**排序** —— 否则"组之间"照样乱（这次要解决的正是"顺序不受控"）；
* 3. 账号记录里只留一个 `groupId` 指针 ⇒ 删组不会留下散落的组名，也不会误删账号。
*
* 因此分工是：`groups.json` 存**组的定义**（id / name / order），
* 账号记录里只存 `groupId`。**组不存在（被删了）或没设组的账号 ⇒ 一律归入「未分组」**，
* 一个都不会从列表里消失。
*
* 纯函数（normalizeGroupList / createGroup / renameGroup / removeGroup / partitionByGroup）
* 不碰磁盘，便于单测；读写只有 readGroups / writeGroups 两个口子。
*
* ⚠️ 分组的定位是**只影响显示**：切号、会话复用槽、会话清理一律不感知组。
* 让分组参与调度会把"插件什么时候建会话/删会话"变得难以预测，收益却很小。
*/
/** 未分组的伪组 key（不会与真实组 id 冲突：真实 id 一律以 `g_` 开头）。 */
const UNGROUPED_KEY = "__ungrouped__";
const UNGROUPED_NAME = "未分组";
function groupsFilePath() {
	return join(webLoginDir(), "groups.json");
}
/**
* 规整组名：去首尾空白、把连续空白折成一个空格、去掉换行与控制字符、截断到上限。
*
* 为什么要去掉换行：组名会进 `title` / `option` 这类文本节点，带换行的名字在界面上会撑破一行，
* 而且用户从别处粘贴时很容易把换行一起带进来。
*/
function normalizeGroupName(raw) {
	if (typeof raw !== "string") return "";
	return raw.replace(/[\u0000-\u001f\u007f\u200b-\u200f\ufeff]/g, "").replace(/\s+/g, " ").trim().slice(0, 20);
}
/**
* 读盘容错：只收形状正确的条目，丢掉的坏数据**不会**让整个分组表读不出来。
*
* 与账号记录的姿态一致（那边也是"形状不对的条目丢掉、不让整条记录失败"）：
* 分组只是展示辅助，宁可少显示一个组，也不要因为一条脏数据让面板报错。
* 读回后按 order 重排（顺序值可能是手改过的、重复的、非整数的）。
*/
function normalizeGroupList(raw) {
	if (!Array.isArray(raw)) return [];
	const seen = /* @__PURE__ */ new Set();
	const out = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const id = typeof item.id === "string" ? item.id.trim() : "";
		const name = normalizeGroupName(item.name);
		if (!id || !name || seen.has(id)) continue;
		const orderRaw = item.order;
		const order = Number.isFinite(orderRaw) ? Number(orderRaw) : out.length;
		seen.add(id);
		out.push({
			id,
			name,
			order
		});
	}
	out.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
	return out.slice(0, 12).map((group, index) => ({
		...group,
		order: index
	}));
}
function readGroups() {
	try {
		const file = groupsFilePath();
		if (!existsSync(file)) return [];
		return normalizeGroupList(JSON.parse(readFileSync(file, "utf8")));
	} catch {
		return [];
	}
}
function writeGroups(list) {
	const file = groupsFilePath();
	mkdirSync(join(file, ".."), { recursive: true });
	const tmp = `${file}.tmp-${process.pid}`;
	writeFileSync(tmp, JSON.stringify(normalizeGroupList(list), null, 2), {
		encoding: "utf8",
		mode: 384
	});
	try {
		renameSync(tmp, file);
	} catch (error) {
		try {
			rmSync(tmp, { force: true });
		} catch {}
		throw error;
	}
}
function newGroupId(taken) {
	const used = new Set(taken);
	for (let i = 0; i < 32; i += 1) {
		const id = `g_${randomBytes(4).toString("hex")}`;
		if (!used.has(id)) return id;
	}
	return `g_${randomBytes(6).toString("hex")}`;
}
/**
* 新建组。名字为空 / 重名 / 超过组数上限时返回 `error`（不改动 `list`）。
*
* 重名判定用**规整后的名字**：`" 工作 "` 与 `"工作"` 算同一个，免得界面上出现两个看起来一样的组。
*/
function createGroup(list, rawName) {
	const current = normalizeGroupList(list);
	const name = normalizeGroupName(rawName);
	if (!name) return {
		list: current,
		error: "组名不能为空"
	};
	if (current.length >= 12) return {
		list: current,
		error: `最多 12 个组`
	};
	if (current.some((group) => group.name === name)) return {
		list: current,
		error: `已经有一个叫「${name}」的组了`
	};
	const group = {
		id: newGroupId(current.map((item) => item.id)),
		name,
		order: current.length
	};
	return {
		list: [...current, group],
		group
	};
}
function renameGroup(list, id, rawName) {
	const current = normalizeGroupList(list);
	const name = normalizeGroupName(rawName);
	if (!name) return {
		list: current,
		error: "组名不能为空"
	};
	if (!current.some((group) => group.id === id)) return {
		list: current,
		error: "组不存在"
	};
	if (current.some((group) => group.id !== id && group.name === name)) return {
		list: current,
		error: `已经有一个叫「${name}」的组了`
	};
	return { list: current.map((group) => group.id === id ? {
		...group,
		name
	} : group) };
}
/**
* 删除组定义。
*
* ⚠️ **只删组、不删账号**：账号记录里的 `groupId` 会变成一个"指向不存在组"的悬挂指针，
* 而 `partitionByGroup` 对这种情况的处理就是把它归入「未分组」——
* 所以调用方不需要（也不应该）去逐个改账号文件。
*/
function removeGroup(list, id) {
	return normalizeGroupList(list).filter((group) => group.id !== id).map((group, index) => ({
		...group,
		order: index
	}));
}
/**
* 把账号切成「按组分区」的若干段，供面板直接渲染。
*
* 排序规则（用户 2026-09-16 明确要的）：
*  1. **当前账号所在的组置顶** —— 常用号不因为新加账号而沉下去；
*  2. 其余组按 `order`；
*  3. **未分组垫底**（含 `groupId` 指向已删除组的账号）。
*
* 组内顺序**保持传入顺序**（`listAccounts()` 已按捕获时间倒序），不再排序 ——
* 组的意义是"分类"，组内再按捕获时间排就是用户熟悉的既有行为。
*
* 空组**照样返回**：新建完组要能立刻看见它，否则"建了组却没反应"。
* 未分组为空时**不返回**（没意义的一行）。
*/
function partitionByGroup(accounts, groups, activeId) {
	const normalized = normalizeGroupList(groups);
	const known = new Set(normalized.map((group) => group.id));
	const buckets = /* @__PURE__ */ new Map();
	const ungrouped = [];
	for (const account of accounts) {
		const gid = account.groupId && known.has(account.groupId) ? account.groupId : "";
		if (!gid) {
			ungrouped.push(account);
			continue;
		}
		const bucket = buckets.get(gid);
		if (bucket) bucket.push(account);
		else buckets.set(gid, [account]);
	}
	const activeGroupId = accounts.find((account) => account.id === activeId)?.groupId ?? "";
	const pinned = activeGroupId && known.has(activeGroupId) ? activeGroupId : "";
	const sections = [];
	const ordered = pinned ? [...normalized.filter((group) => group.id === pinned), ...normalized.filter((group) => group.id !== pinned)] : normalized;
	for (const group of ordered) sections.push({
		key: group.id,
		name: group.name,
		groupId: group.id,
		accounts: buckets.get(group.id) ?? []
	});
	if (ungrouped.length) sections.push({
		key: UNGROUPED_KEY,
		name: UNGROUPED_NAME,
		groupId: null,
		accounts: ungrouped
	});
	return sections;
}
//#endregion
//#region src/index.ts
/**
* dsh-deepseek-web-login — 插件入口（host）。
*
* 做三件事：
*  1) 把 deepseek-web 适配器注册进 ctx.llm（注册即绑定本插件 fiber，热重载即净）
*  2) 挂 webServer 前缀 API /deepseek-web-login/api/*（client 面板消费）
*  3) 提供设置页（client 侧 slots: settings.section）所需的状态/登录/测试接口
*
* 设计约束：宿主自包含打包（除 node: 与 electron 外全部 bundle），
* 不依赖 DSH 内部包的可解析性 —— 任何装配路径（注入 / bundle / patch）都能加载。
*/
const name = "dsh-deepseek-web-login";
const inject = ["llm", "webServer"];
/** 账号备份导入的大小上限 —— 与前端 `IMPORT_FILE_LIMIT_BYTES` 保持一致（实测单账号
*  ~1.7 KB、账号数上限 500 → ~850 KB，取 2 MiB 留 2 倍余量）。 */
const IMPORT_FILE_LIMIT_BYTES = 2097152;
const API_PREFIX = "/deepseek-web-login/api";
function normalizeLogger(logger) {
	if (!logger) return {};
	return {
		info: typeof logger.info === "function" ? (message) => logger.info(message) : void 0,
		warn: typeof logger.warn === "function" ? (message) => logger.warn(message) : void 0,
		debug: typeof logger.debug === "function" ? (message) => logger.debug(message) : void 0
	};
}
/**
* 读取并解析 JSON 请求体。
*
* ⚠️ 审计 F16 修的三件事：
*  - **生命周期**：客户端只触发 `close`/`aborted`（不发 `end`/`error`）时，旧实现会**永不结算**，
*    那个 Promise 连同它的监听器一起挂着；现在把 close/aborted 也当"结束"，并且**每种结局都清监听**。
*  - **应用层超时**：慢速上传没有 deadline，一个连接可以永远占着；现在 10 秒截止。
*  - **结构化错误**：超限旧实现是 `destroy()` 后 resolve(undefined)，调用方只能报"缺少 payload"，
*    客户端更可能只看到断连。现在抛带状态码的 BodyError，由 handler 统一回 413/400/408。
*/
var BodyError = class extends Error {
	status;
	constructor(status, message) {
		super(message);
		this.status = status;
	}
};
async function readJsonBody(req, limitBytes = 262144) {
	return await new Promise((resolve, reject) => {
		let size = 0;
		let settled = false;
		const chunks = [];
		const cleanup = () => {
			clearTimeout(timer);
			req.off("data", onData);
			req.off("end", onEnd);
			req.off("error", onError);
			req.off("aborted", onAborted);
			req.off("close", onClose);
		};
		const done = (error, value) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (error) {
				try {
					req.resume?.();
				} catch {}
				reject(error);
			} else resolve(value);
		};
		const onData = (chunk) => {
			const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			size += bytes.byteLength;
			if (size > limitBytes) {
				done(new BodyError(413, `请求体过大（上限 ${Math.floor(limitBytes / 1024)} KiB）`));
				return;
			}
			chunks.push(bytes);
		};
		const onEnd = () => {
			if (chunks.length === 0) {
				done(void 0, {});
				return;
			}
			try {
				done(void 0, JSON.parse(Buffer.concat(chunks).toString("utf8")));
			} catch {
				done(new BodyError(400, "请求体不是合法 JSON"));
			}
		};
		const onError = () => done(new BodyError(400, "读取请求体失败"));
		const onAborted = () => done(new BodyError(400, "请求已中止"));
		const onClose = () => {
			if (!req.complete) onAborted();
		};
		const timer = setTimeout(() => done(new BodyError(408, "读取请求体超时")), 1e4);
		req.on("data", onData);
		req.on("end", onEnd);
		req.on("error", onError);
		req.on("aborted", onAborted);
		req.on("close", onClose);
	});
}
function sendJson(res, status, payload) {
	const text = JSON.stringify(payload);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store"
	});
	res.end(text);
}
/** `/accounts/refresh` 的互斥：手动刷新是串行探活，狂点按钮不该叠起来打。 */
let accountsRefreshInFlight = false;
function apply(ctx, config = {}) {
	const logger = normalizeLogger(ctx.logger);
	try {
		const electron = createRequire(import.meta.url)("electron");
		const net = electron?.net;
		const keys = electron && typeof electron === "object" ? Object.keys(electron).sort() : [];
		logger.info?.(`deepseek-web: [能力探测] process.type=${process.type ?? "-"} electron=${process.versions?.electron ?? "-"} | electron:${typeof electron} keys=[${keys.join(",")}] | net=${typeof net} net.fetch=${typeof net?.fetch} net.request=${typeof net?.request} | shell=${typeof electron?.shell} session=${typeof electron?.session} BrowserWindow=${typeof electron?.BrowserWindow}`);
	} catch (error) {
		logger.info?.(`deepseek-web: [能力探测] require('electron') 失败：${error?.message ?? error}`);
	}
	const startupProbe = consumeProbeRequest();
	if (startupProbe) (async () => {
		try {
			const result = await runNetFetchDiagnostics(readAuth(), startupProbe);
			logger.info?.(`deepseek-web: [net-fetch 探测] ${JSON.stringify(result)}`);
		} catch (error) {
			logger.info?.(`deepseek-web: [net-fetch 探测] 失败：${error?.message ?? error}`);
		}
	})();
	const savedGate = readGateSettings();
	const cleanupMode = savedGate?.sessionCleanup ?? config.sessionCleanup ?? DEFAULT_SESSION_CLEANUP.mode;
	const cleanupBatchRange = savedGate?.cleanupBatch ?? DEFAULT_CLEANUP_BATCH;
	const cleanupDelayRange = savedGate?.cleanupDelayMs ?? DEFAULT_CLEANUP_DELAY_MS;
	const cleanupGapRange = savedGate?.cleanupGapMs ?? DEFAULT_CLEANUP_GAP_MS;
	const gate = createRequestGate({
		allowConcurrent: savedGate?.allowConcurrent ?? config.allowConcurrent === true,
		minIntervalMs: savedGate?.minRequestIntervalMs ?? config.minRequestIntervalMs ?? 2e3,
		maxIntervalMs: savedGate?.maxRequestIntervalMs ?? config.maxRequestIntervalMs ?? 4e3,
		longRunThreshold: savedGate?.longRunThreshold ?? 15,
		maxPromptChars: savedGate?.maxPromptChars ?? config.maxPromptChars ?? 4e5,
		maxRefImages: savedGate?.maxRefImages ?? config.maxRefImages ?? 24,
		contextWindow: savedGate?.contextWindow ?? 1048576,
		autoSwitchMinutes: savedGate?.autoSwitchMinutes ?? 0,
		serialToolCalls: savedGate?.serialToolCalls !== false,
		autoRelogin: savedGate?.autoRelogin === true,
		freshSessionOnRestart: savedGate?.freshSessionOnRestart === true,
		longRunBreakMs: savedGate?.longRunBreakMs,
		sessionCleanup: cleanupMode,
		cleanupBatch: cleanupBatchRange,
		cleanupDelayMs: cleanupDelayRange,
		cleanupGapMs: cleanupGapRange,
		logger
	});
	applyFreshSessionOnRestart(gate.settings().freshSessionOnRestart === true);
	const migratedAccount = migrateLegacyAuthIfNeeded();
	if (migratedAccount) logger.info?.(`deepseek-web: 已把旧的单账号凭证迁移进账号库（${migratedAccount.id}）`);
	else {
		const migrationError = legacyMigrationError();
		if (migrationError) logger.warn?.(`deepseek-web: ${migrationError}`);
	}
	let transportState = applyTransport(readTransportSetting() ?? (config.transport === "node" ? "node" : "chromium"));
	logger.info?.(`deepseek-web: 传输层=${transportState.effective}` + (transportState.degraded ? "（配置要求 Chrome，但本环境没有 electron.net.fetch 也没有系统浏览器，已降级为 Node）" : transportState.viaBrowserProxy ? "（通过系统 Edge/Chrome 进程代理）" : ""));
	let lastAutoSwitchAt = Date.now();
	/**
	* 上一次**真正换过号**的时刻（自动或手动），0 = 本次启动还没换过。
	*
	* 🔴 为什么不能用上面那个 `lastAutoSwitchAt` 代替：它在启动时被初始化成"启动时刻"
	* （`isSwitchDue` 要的是"从启动算起过了多久"）。而限流换号有自己的**冷却**（距上次换号
	* 至少 3 分钟），若拿"启动时刻"当"上次换号"，就会**每次重启后都开出一段"限流也不换号"
	* 的窗口** —— 实测 2026-09-27：插件 10:56:30 启动、10:57:54 撞限流，距启动只有 73 秒
	* ⇒ 被自己的冷却挡掉，用户看到的是"依旧没有自动切换账号"。
	* 用它之后语义才对：**没换过号 ⇒ 不套冷却**（限流是明确的坏状态，值得立刻换走）。
	*
	* 只在**换号成功**（含手动切号）时更新；探活失败、换号抛错都不算换过号。
	*/
	let lastSwitchedAt = 0;
	/**
	* 最近一次**自动**换号的记录（只给界面显示用，不落盘）。
	*
	* 只记自动换号：手动切号是用户自己的操作，界面不需要"提示"他刚做过什么。
	* 刻意只放内存 —— 换号是运行时的行为，重启后从"还没有记录"开始，比留一份过期时间更诚实。
	*/
	let lastAutoSwitch;
	let autoSwitching = false;
	/** 本轮探活失败过的账号 —— 不选它们，避免在同一个坏号上反复试。进程重启即清空。 */
	const autoSwitchSkip = /* @__PURE__ */ new Set();
	/**
	* 各账号最近一次**被限流**（throttled，不是封禁）的时刻 —— 只放内存，进程重启即清空。
	*
	* 为什么不写进账号记录：限流是**瞬时**反馈（窗口几十秒到十几分钟），而账号记录里的 `limit`
	* 表达的是"服务端给了明确解除时间的账号级限制"。混在一起会让界面把"刚才发太快了"
	* 显示成"账号受限"，而且那记录会一直留在库里。
	*
	* 两个用途：① 判断当前账号是不是"刚被限流"（该不该为它提前换号）
	* ② 作为**排除项**（`freshThrottledIds`）—— 别切到另一个同样刚被限流的号上，那是白换一轮。
	*/
	const throttleAt = /* @__PURE__ */ new Map();
	async function maybeAutoSwitch() {
		if (autoSwitching) return;
		const minutes = gate.settings().autoSwitchMinutes ?? 0;
		if (!Number.isFinite(minutes) || minutes <= 0) return;
		const accounts = listAccounts().filter((account) => !autoSwitchSkip.has(account.id));
		const decision = decideAutoSwitch({
			minutes,
			lastSwitchAt: lastAutoSwitchAt,
			now: Date.now(),
			accounts,
			currentId: activeAccountId(),
			throttledAt: throttleAt,
			lastSwitchedAt
		});
		if (decision.action !== "switch") return;
		autoSwitching = true;
		try {
			const target = readAccount(decision.nextId);
			if (!target) return;
			const probed = await probeOnce(target, {
				info: (message) => logger.info?.(message),
				warn: (message) => logger.warn?.(message)
			});
			if (probed && !probed.ok) {
				autoSwitchSkip.add(decision.nextId);
				lastAutoSwitchAt = Date.now();
				logger.warn?.(`deepseek-web: 自动切号跳过 ${decision.nextId}（探活未通过：${probed.error ?? "未知原因"}）`);
				return;
			}
			const fromId = activeAccountId();
			if (!setActiveAccount(decision.nextId)) return;
			lastAutoSwitchAt = Date.now();
			lastSwitchedAt = Date.now();
			const fromRecord = fromId ? readAccount(fromId) : void 0;
			lastAutoSwitch = {
				at: lastAutoSwitchAt,
				from: fromRecord ? accountTitle(fromRecord, maskIdentifier) : "（未知）",
				to: accountTitle(target, maskIdentifier),
				reason: decision.reason
			};
			logger.info?.(`deepseek-web: 已自动切换账号到 ${decision.nextId}（每 ${minutes} 分钟轮换` + (decision.reason === "current-unusable" ? "；原账号不可用，提前切走" : decision.reason === "recently-throttled" ? "；原账号刚被限流，提前切走" : "") + "）—— 换号会让投喂链断掉，下一轮会全量重发");
		} catch (error) {
			lastAutoSwitchAt = Date.now();
			logger.warn?.(`deepseek-web: 自动切换账号失败（不影响本次请求）：${error?.message ?? error}`);
		} finally {
			autoSwitching = false;
		}
	}
	/**
	* 「当前账号被限时，换个号还能不能接着干」—— 只决定失败该给长退避还是短退避。
	*
	* ⚠️ 只在用户**明确开了**自动换号（间隔 > 0）时才为真。默认关闭 ⇒ 保持原行为
	* （长退避 ⇒ 重试策略放弃），免得把一个没打算换号的用户悄悄换到别的账号上。
	*
	* `kind` 区分成因：封禁（'muted'）是"这个号暂时废了"，换了就走；限流（'throttled'）
	* 则要过窗口与冷却（见 `isThrottleSwitchAllowed`）—— 否则"每个号都被限流"时会一路换下去。
	*/
	const canFailover = (kind) => {
		const minutes = gate.settings().autoSwitchMinutes ?? 0;
		const now = Date.now();
		if (kind === "throttled" && !isThrottleSwitchAllowed({
			throttledAt: now,
			lastSwitchAt: lastSwitchedAt,
			now
		})) return false;
		const candidate = hasFailoverCandidate({
			minutes,
			switching: autoSwitching,
			accounts: listAccounts().filter((account) => !autoSwitchSkip.has(account.id)),
			currentId: activeAccountId(),
			now,
			excludeIds: freshThrottledIds(throttleAt, now)
		});
		if (!candidate) logger.info?.(`deepseek-web: 本次 ${kind ?? "未知"} 失败无法换号（自动换号=${Number.isFinite(minutes) && minutes > 0 ? `${minutes} 分钟` : "关闭"}${autoSwitching ? "，正在切换中" : ""}）—— 不重试，交给用户处理`);
		return candidate;
	};
	let contextMode = applyContextMode(readContextModeSetting() ?? (config.contextMode === "chained" ? "chained" : "chained"));
	logger.info?.(`deepseek-web: 上下文投喂=${contextMode}` + (contextMode === "chained" ? "（只发增量 + parent 指向上一条回答）" : "（每轮重发全量 prompt）"));
	const adapterConfig = {
		maxPromptChars: savedGate?.maxPromptChars ?? config.maxPromptChars ?? 4e5,
		maxRefImages: savedGate?.maxRefImages ?? config.maxRefImages ?? 24,
		contextWindow: savedGate?.contextWindow ?? 1048576,
		idleTimeoutMs: config.idleTimeoutMs ?? 12e4,
		deleteWebSessions: config.deleteWebSessions !== false,
		sessionReuseTurns: config.sessionReuseTurns ?? 20,
		autoContinue: config.autoContinue !== false,
		maxContinuations: config.maxContinuations ?? 2,
		allowConcurrent: gate.settings().allowConcurrent,
		minRequestIntervalMs: gate.settings().minRequestIntervalMs,
		maxRequestIntervalMs: gate.settings().maxRequestIntervalMs,
		logger
	};
	const sessionCleaner = createSessionCleaner({
		manualOnly: contextMode === "chained",
		policy: {
			mode: cleanupMode,
			delayMs: cleanupMode === "immediate" ? 1500 : config.sessionCleanupDelayMs ?? DEFAULT_SESSION_CLEANUP.delayMs,
			batchSize: cleanupMode === "immediate" ? 1 : config.sessionCleanupBatchSize ?? DEFAULT_SESSION_CLEANUP.batchSize,
			...cleanupMode === "immediate" ? {} : {
				batchRange: cleanupBatchRange,
				delayRange: cleanupDelayRange,
				gapRange: cleanupGapRange
			}
		},
		logger
	});
	async function commitBrowserAuth(auth, log) {
		const check = await validateAuth(auth).catch(() => void 0);
		const verified = !!check?.ok;
		const commit = commitCapturedAuth(verified ? withVerifiedIdentity(auth, check?.user) : auth);
		if (verified && check?.user && commit.recordId) {
			const record = listAccounts().find((item) => item.id === commit.recordId);
			const verifiedId = typeof check.user.id === "string" ? String(check.user.id) : "";
			updateAccount(commit.recordId, {
				user: {
					...record?.user ?? {},
					...check.user
				},
				...verifiedId ? { serverId: verifiedId } : {}
			});
		}
		if (!verified) log.warn?.(`deepseek-web: 捕获到的凭证未通过校验（${check?.error ?? "未知"}）`);
		return {
			...commit.recordId ? { recordId: commit.recordId } : {},
			...check?.user?.display ? { display: check.user.display } : {},
			verified
		};
	}
	/**
	* 用存的邮箱密码自动重登**一条**账号（0.6.14）。
	*
	* 返回结构化结果而不是抛异常；失败时把原因写清楚，交给调用方决定话术
	* （面板上"密码不对"和"被风控"要能区分开）。
	*/
	async function autoReloginOne(targetId, log) {
		const target = readAccount(targetId);
		if (!target) return {
			ok: false,
			message: "账号不存在（可能已被移除）",
			error: "missing-account"
		};
		if (hasKnownRestriction(target)) return {
			ok: false,
			message: "账号访问受限：已跳过自动重登并保留凭证，请等待服务限制解除后复查",
			error: "access-restricted"
		};
		const entry = credentialForDisplay(target.user?.display);
		if (!entry) return {
			ok: false,
			message: `没有这条账号的邮箱密码凭证（${maskIdentifier(target.user?.display ?? target.id)}）——请用「登录新账号」补一次，或把密码加进凭证库`,
			error: "no-credential"
		};
		log.info?.(`deepseek-web: 自动重登 ${maskIdentifier(target.user?.display ?? target.id)} …`);
		beginRelogin(targetId);
		try {
			const outcome = await browserLogin({
				credentials: entry,
				timeoutMs: 12e4,
				onProgress: (message) => log.info?.(`deepseek-web auto-relogin: ${message}`)
			});
			if (!outcome.ok || !outcome.auth) {
				endRelogin();
				return {
					ok: false,
					message: outcome.message,
					error: outcome.autoLoginError ?? outcome.reason ?? "login-failed"
				};
			}
			const committed = await commitBrowserAuth(outcome.auth, log);
			return {
				ok: true,
				verified: committed.verified,
				...committed.display ? { display: maskIdentifier(committed.display) } : {},
				message: committed.verified ? `已自动重登${committed.display ? `（${maskIdentifier(committed.display)}）` : ""}` : "已自动重登，但服务端校验未通过（可用「发送测试」再确认）"
			};
		} finally {
			endRelogin();
		}
	}
	let autoRenewBusy = false;
	setInterval(() => {
		(async () => {
			if (autoRenewBusy) return;
			if (readGateSettings()?.autoRelogin !== true) return;
			const targets = selectReloginTargets({
				accounts: listAccounts().map((record) => ({
					id: record.id,
					...record.capturedAt ? { capturedAt: record.capturedAt } : {},
					lastVerifyError: record.lastVerifyError ?? null,
					...record.user ? { user: record.user } : {}
				})),
				entries: readCredentialEntries(),
				onlyStale: true
			});
			if (targets.length === 0) return;
			autoRenewBusy = true;
			logger.info?.(`deepseek-web: 自动重登开始（${targets.length} 个账号到期/将到期）`);
			try {
				for (const item of targets) {
					const auto = await autoReloginOne(item.accountId, logger);
					logger.info?.(`deepseek-web: 自动重登 ${item.display} → ${auto.ok ? "成功" : `失败（${auto.message}）`}`);
				}
			} finally {
				autoRenewBusy = false;
			}
		})();
	}, 6e5).unref?.();
	const journalEnabled = adapterConfig.deleteWebSessions !== false && cleanupMode !== "keep";
	/** 会话所属账号 —— 删除必须用它自己的凭证（拿 A 的凭证删 B 的会话会被服务端拒，见 F07）。 */
	const accountIdOfAuth = (auth) => {
		const token = auth?.token;
		if (!token) return activeAccountId();
		return listAccounts().find((account) => account.token === token)?.id;
	};
	setSessionLifecycleHook((event) => {
		if (event.kind === "deleted" || event.kind === "abandoned") {
			removeJournalEntry(event.sessionId);
			return;
		}
		if (!journalEnabled) return;
		const accountId = accountIdOfAuth(event.auth);
		if (!accountId) return;
		upsertJournalEntry({
			accountId,
			sessionId: event.sessionId,
			state: event.kind === "queued" ? "queued" : "slot"
		});
	});
	if (journalEnabled) try {
		runStartupSweep({
			ownPid: process.pid,
			accountExists: (id) => readAccount(id) !== void 0,
			deleteEnabled: adapterConfig.deleteWebSessions !== false,
			mode: cleanupMode,
			onSweep: (entry) => {
				const account = readAccount(entry.accountId);
				if (!account) throw new Error("账号已不在账号库里");
				sessionCleaner.schedule(account, entry.sessionId);
			},
			log: (message) => logger.info?.(message)
		});
	} catch (error) {
		logger.warn?.(`deepseek-web: 启动补删失败（不影响使用）：${error?.message ?? error}`);
	}
	const getAuth = () => readAuth();
	try {
		const pruned = pruneLedger(7);
		if (pruned > 0) logger.info?.(`deepseek-web: 已清理 ${pruned} 个过期台账文件`);
	} catch {}
	try {
		const pruned = pruneUsage(90);
		if (pruned > 0) logger.info?.(`deepseek-web: 已清理 ${pruned} 个过期用量文件`);
	} catch {}
	/**
	* 每次模型调用的结果上报（adapter 的 noteCall 钩子）。做三件事：
	*
	*  1. **把"账号级限制"学到账号上**。这个状态只能在生成请求被拒时学到
	*     （受限期间 `users/current` 依然 200），所以必须在这里记；成功一次且已过解除时间就清掉。
	*  2. 写本地台账，供设置页看请求密度与失败分类（保留 7 天）。
	*  3. 写本地用量，供设置页的「Token 统计」页看长期趋势（保留 90 天）。
	*
	* 全程 try/catch：旁路设施绝不能影响调用本身。
	*/
	const recordCallOutcome = (info) => {
		try {
			const accountId = info.accountId ?? activeAccountId();
			if (!info.ok && info.throttled && accountId) throttleAt.set(accountId, Date.now());
			const muted = Number.isFinite(info.mutedUntilMs);
			if (!info.ok && muted && accountId) {
				updateAccount(accountId, { limit: {
					untilMs: Number(info.mutedUntilMs),
					observedAt: (/* @__PURE__ */ new Date()).toISOString()
				} });
				logger.warn?.(`deepseek-web: 账号被临时限制，已记录解除时间 ${new Date(Number(info.mutedUntilMs)).toLocaleString()}`);
			}
			if (!info.ok && info.code === "ACCESS_DENIED" && accountId) updateAccount(accountId, { lastCheckError: {
				at: (/* @__PURE__ */ new Date()).toISOString(),
				message: "HTTP 403：访问受限，请等待服务限制解除后复查"
			} });
			if (!info.ok && info.code === "AUTH" && accountId) {
				const record = listAccounts().find((item) => item.id === accountId);
				if (record) validateAuth(record, AbortSignal.timeout(2e4)).then((verdict) => {
					if (readAccount(accountId)?.token !== record.token) return;
					if (verdict.ok) {
						const at = (/* @__PURE__ */ new Date()).toISOString();
						updateAccount(accountId, {
							lastVerifyError: void 0,
							lastCheckError: restrictionCheckError(readAccount(accountId)?.lastCheckError, verdict.limit, at),
							lastVerifiedAt: at,
							...verdict.limit ? { limit: verdict.limit.muted && verdict.limit.untilMs ? {
								untilMs: verdict.limit.untilMs,
								observedAt: at
							} : void 0 } : {}
						});
						const nextStep = hasKnownRestriction(readAccount(accountId)) ? "访问限制尚未确认解除，请停止请求并等待复查" : "本轮仍按失败计，可稍后重试";
						logger.info?.(`deepseek-web: 账号 ${accountId} 请求被判 AUTH，但只读探活通过 —— 按端点级误判处理，不标记失效（${nextStep}）`);
						return;
					}
					const failure = {
						at: (/* @__PURE__ */ new Date()).toISOString(),
						message: String(verdict.error ?? info.message ?? "状态校验未通过")
					};
					if ((verdict.errorKind ?? checkErrorKind(verdict.error)) === "auth") {
						updateAccount(accountId, {
							lastVerifyError: failure,
							lastCheckError: void 0
						});
						logger.warn?.(`deepseek-web: 账号 ${accountId} AUTH 复核确认凭证失效（${failure.message}），已标记为「需要重新登录」`);
					} else {
						updateAccount(accountId, { lastCheckError: (verdict.errorKind ?? checkErrorKind(verdict.error)) === "transport" ? restrictionCheckError(readAccount(accountId)?.lastCheckError, void 0, failure.at) ?? failure : failure });
						logger.warn?.(`deepseek-web: 账号 ${accountId} AUTH 复核未确认凭证失效（${failure.message}），仅记录校验问题、不锁定账号`);
					}
				}).catch((error) => {
					logger.warn?.(`deepseek-web: 账号 ${accountId} AUTH 复核未完成（${String(error?.message ?? error)}），暂不标记`);
				});
			}
			if (info.ok && accountId) {
				const record = listAccounts().find((item) => item.id === accountId);
				if (record?.limit && Date.now() >= record.limit.untilMs) {
					updateAccount(accountId, { limit: void 0 });
					logger.info?.("deepseek-web: 账号级限制已解除，已清除本地的限制标记");
				}
			}
			noteCall({
				at: Date.now(),
				...accountId ? { accountId } : {},
				purpose: info.purpose,
				ok: info.ok,
				ms: info.ms,
				...info.code ? { code: info.code } : {},
				...muted ? { muted: true } : {},
				...info.throttled ? { throttled: true } : {}
			});
			noteUsage(usageEntryFrom(info, Date.now()));
		} catch {}
	};
	const probeIntervalMs = config.probeIntervalMs ?? 18e5;
	ctx.effect(() => startProbeLoop({
		intervalMs: probeIntervalMs,
		getAuth: () => readAuth(),
		shouldRun: () => !transportSuspended(),
		logger
	}));
	logger.info?.(probeIntervalMs > 0 ? `deepseek-web: 登录态探活已开启，每 ${Math.round(probeIntervalMs / 6e4)} 分钟一次（只读、零额度）` : "deepseek-web: 登录态探活已关闭（probeIntervalMs=0）");
	const adapter = createAdapter({
		getAuth,
		noteCall: recordCallOutcome,
		currentAccountId: activeAccountId,
		gate,
		maybeAutoSwitch,
		canFailover,
		sessionCleaner,
		config: adapterConfig,
		readImage: async (ref, signal) => {
			const attachments = ctx.get?.("attachments");
			if (!attachments || typeof attachments.readImage !== "function") throw new Error("attachment service unavailable (ctx.attachments)");
			const stored = await attachments.readImage(ref, signal);
			return {
				data: stored.data,
				...stored.ref?.mediaType ? { mediaType: String(stored.ref.mediaType) } : {},
				...stored.ref?.name ? { name: String(stored.ref.name) } : {}
			};
		}
	});
	ctx.llm.registerAdapter([PROVIDER], adapter);
	logger.info?.(`deepseek-web: 已注册 provider "${PROVIDER}"（模型：${MODEL_SPECS.map((spec) => spec.id).join(", ")}）`);
	ctx.effect(() => ctx.webServer.register({
		kind: "prefix",
		path: API_PREFIX,
		handler: async (req, res) => {
			const url = new URL(String(req.url ?? "/"), "http://127.0.0.1");
			const route = url.pathname.slice(23) || "/";
			try {
				if (req.method === "GET" && route === "/gate") {
					sendJson(res, 200, {
						...gate.settings(),
						presets: INTERVAL_PRESETS.map(([lo, hi]) => ({
							min: lo,
							max: hi
						})),
						maxIntervalMs: MAX_INTERVAL_MS,
						defaultMinIntervalMs: DEFAULT_MIN_REQUEST_INTERVAL_MS,
						defaultMaxIntervalMs: DEFAULT_MAX_REQUEST_INTERVAL_MS,
						maxPromptCharsBounds: MAX_PROMPT_CHARS_BOUNDS,
						maxPromptCharsDefault: DEFAULT_MAX_PROMPT_CHARS,
						maxRefImagesBounds: MAX_REF_IMAGES_BOUNDS,
						maxRefImagesDefault: 24,
						contextWindowBounds: CONTEXT_WINDOW_BOUNDS,
						contextWindowDefault: DEFAULT_CONTEXT_WINDOW,
						contextWindowOptions: CONTEXT_WINDOW_OPTIONS,
						autoSwitchBounds: AUTO_SWITCH_BOUNDS,
						autoSwitchDefault: 0,
						lastAutoSwitch: lastAutoSwitch ?? null,
						cleanup: sessionCleaner.policy(),
						cleanupBounds: {
							batch: CLEANUP_BATCH_BOUNDS,
							delayMs: CLEANUP_DELAY_BOUNDS_MS,
							gapMs: CLEANUP_GAP_BOUNDS_MS
						},
						cleanupDefaults: {
							batch: DEFAULT_CLEANUP_BATCH,
							delayMs: DEFAULT_CLEANUP_DELAY_MS,
							gapMs: DEFAULT_CLEANUP_GAP_MS
						}
					});
					return;
				}
				if (req.method === "POST" && route === "/gate") {
					const body = await readJsonBody(req);
					if (!body || typeof body !== "object") {
						sendJson(res, 400, {
							ok: false,
							error: "请求体不是合法 JSON"
						});
						return;
					}
					const patch = {};
					if (typeof body.allowConcurrent === "boolean") patch.allowConcurrent = body.allowConcurrent;
					for (const field of ["minRequestIntervalMs", "maxRequestIntervalMs"]) {
						if (body[field] === void 0) continue;
						const ms = Number(body[field]);
						if (!Number.isFinite(ms)) {
							sendJson(res, 400, {
								ok: false,
								error: `${field} 必须是数字`
							});
							return;
						}
						patch[field] = ms;
					}
					if (body.maxPromptChars !== void 0) {
						const chars = Number(body.maxPromptChars);
						if (!Number.isFinite(chars)) {
							sendJson(res, 400, {
								ok: false,
								error: "maxPromptChars 必须是数字"
							});
							return;
						}
						const clamped = clampMaxPromptChars(chars);
						if (clamped !== chars) logger.warn?.(`deepseek-web: maxPromptChars ${chars} 越界，夹到 ${clamped}`);
						patch.maxPromptChars = clamped;
					}
					if (body.sessionCleanup !== void 0) {
						if (![
							"immediate",
							"deferred",
							"keep"
						].includes(body.sessionCleanup)) {
							sendJson(res, 400, {
								ok: false,
								error: "sessionCleanup 只能是 immediate / deferred / keep"
							});
							return;
						}
						patch.sessionCleanup = body.sessionCleanup;
					}
					for (const [field, bounds] of [
						["cleanupBatch", CLEANUP_BATCH_BOUNDS],
						["cleanupDelayMs", CLEANUP_DELAY_BOUNDS_MS],
						["cleanupGapMs", CLEANUP_GAP_BOUNDS_MS]
					]) {
						if (body[field] === void 0) continue;
						const range = normalizeCleanupRange(body[field], bounds);
						if (!range) {
							sendJson(res, 400, {
								ok: false,
								error: `${field} 需要 { min, max } 两个数字`
							});
							return;
						}
						patch[field] = range;
					}
					if (body.maxRefImages !== void 0) {
						const count = Number(body.maxRefImages);
						if (!Number.isFinite(count)) {
							sendJson(res, 400, {
								ok: false,
								error: "maxRefImages 必须是数字"
							});
							return;
						}
						patch.maxRefImages = clampMaxRefImages(count);
					}
					if (body.contextWindow !== void 0) {
						const window = Number(body.contextWindow);
						if (!Number.isFinite(window)) {
							sendJson(res, 400, {
								ok: false,
								error: "contextWindow 必须是数字"
							});
							return;
						}
						patch.contextWindow = clampContextWindow(window);
					}
					if (body.autoSwitchMinutes !== void 0) {
						const minutes = Number(body.autoSwitchMinutes);
						if (!Number.isFinite(minutes)) {
							sendJson(res, 400, {
								ok: false,
								error: "autoSwitchMinutes 必须是数字"
							});
							return;
						}
						patch.autoSwitchMinutes = clampAutoSwitchMinutes(minutes);
					}
					if (body.serialToolCalls !== void 0) {
						if (typeof body.serialToolCalls !== "boolean") {
							sendJson(res, 400, {
								ok: false,
								error: "serialToolCalls 必须是布尔值"
							});
							return;
						}
						patch.serialToolCalls = body.serialToolCalls;
					}
					if (body.freshSessionOnRestart !== void 0) {
						if (typeof body.freshSessionOnRestart !== "boolean") {
							sendJson(res, 400, {
								ok: false,
								error: "freshSessionOnRestart 必须是布尔值"
							});
							return;
						}
						patch.freshSessionOnRestart = body.freshSessionOnRestart;
					}
					if (body.autoRelogin !== void 0) {
						if (typeof body.autoRelogin !== "boolean") {
							sendJson(res, 400, {
								ok: false,
								error: "autoRelogin 必须是布尔值"
							});
							return;
						}
						patch.autoRelogin = body.autoRelogin;
					}
					if (Object.keys(patch).length === 0) {
						sendJson(res, 400, {
							ok: false,
							error: "没有可更新的字段"
						});
						return;
					}
					const applied = gate.configure(patch);
					if (applied.maxPromptChars !== void 0) adapterConfig.maxPromptChars = applied.maxPromptChars;
					if (applied.maxRefImages !== void 0) adapterConfig.maxRefImages = applied.maxRefImages;
					if (applied.contextWindow !== void 0) adapterConfig.contextWindow = applied.contextWindow;
					if (applied.serialToolCalls !== void 0) adapterConfig.serialToolCalls = applied.serialToolCalls;
					if (applied.freshSessionOnRestart !== void 0) applyFreshSessionOnRestart(applied.freshSessionOnRestart);
					if (patch.sessionCleanup) sessionCleaner.configure({ mode: patch.sessionCleanup });
					const rangePatch = {};
					if (patch.cleanupBatch) rangePatch.batchRange = patch.cleanupBatch;
					if (patch.cleanupDelayMs) rangePatch.delayRange = patch.cleanupDelayMs;
					if (patch.cleanupGapMs) rangePatch.gapRange = patch.cleanupGapMs;
					if (Object.keys(rangePatch).length > 0) sessionCleaner.configure(rangePatch);
					try {
						writeGateSettings(applied);
					} catch (error) {
						logger.warn?.(`deepseek-web: 节流设置落盘失败：${error?.message ?? error}`);
						sendJson(res, 200, {
							ok: true,
							...applied,
							persisted: false,
							warning: "已即时生效，但写入 gate.json 失败，重启后会回到旧值"
						});
						return;
					}
					sendJson(res, 200, {
						ok: true,
						...applied,
						persisted: true,
						cleanup: sessionCleaner.policy()
					});
					return;
				}
				if (req.method === "GET" && route === "/ledger") {
					sendJson(res, 200, summarizeLedger(Math.min(72, Math.max(1, Number(url.searchParams.get("hours")) || 24))));
					return;
				}
				if (req.method === "GET" && route === "/usage") {
					const raw = url.searchParams.get("days");
					sendJson(res, 200, {
						...summarizeUsage(raw === null || raw === "" ? 30 : raw),
						keepDays: 90,
						dir: usageDir(),
						hasData: usageExists()
					});
					return;
				}
				if (req.method === "POST" && route === "/update-check") {
					sendJson(res, 200, {
						...await checkForUpdate(pluginVersion(), currentFetch),
						repo: RELEASE_REPO
					});
					return;
				}
				if (req.method === "GET" && route === "/accounts") {
					const activeId = activeAccountId();
					const list = listAccounts();
					const groups = readGroups();
					const accounts = list.map((record) => ({
						id: record.id,
						title: accountTitle(record, maskIdentifier),
						display: record.user?.display ? maskIdentifier(record.user.display) : "",
						label: record.label ?? "",
						groupId: record.groupId ?? "",
						unverified: record.unverified === true,
						identifierKind: identifierKindOf(record.user),
						capturedAt: record.capturedAt,
						lastVerifiedAt: record.lastVerifiedAt ?? null,
						lastVerifyError: record.lastVerifyError ?? null,
						lastCheckError: record.lastCheckError ?? null,
						limit: record.limit ?? null,
						cookieMeta: record.cookieMeta ?? [],
						isActive: record.id === activeId
					}));
					sendJson(res, 200, {
						activeId: activeId ?? null,
						groups,
						sections: partitionByGroup(accounts, groups, activeId),
						accounts,
						footprint: accountsFootprint()
					});
					return;
				}
				if (req.method === "POST" && route === "/accounts/switch") {
					const body = await readJsonBody(req);
					const id = String(body?.id ?? "");
					endAddAccount();
					endRelogin();
					const target = id ? readAccount(id) : void 0;
					if (!target) {
						sendJson(res, 404, {
							ok: false,
							error: "账号不存在（可能已被移除）"
						});
						return;
					}
					const probed = await probeOnce(target, {
						info: (message) => logger.info?.(message),
						warn: (message) => logger.warn?.(message)
					}, { timeoutMs: SWITCH_PROBE_TIMEOUT_MS });
					const gate = switchGateFromProbe(probed);
					if (gate === "relogin") {
						sendJson(res, 200, {
							ok: false,
							needsRelogin: true,
							error: `这个号的登录态已失效（${probed?.error ?? "未知原因"}），需要重新登录一次才能切换`
						});
						return;
					}
					const warning = gate === "warn" ? `已切换，但没能校验这个号（网络问题：${probed?.error ?? "未知原因"}）—— 登录态未必失效，网络恢复后可再点「校验全部」确认` : void 0;
					if (!setActiveAccount(id)) {
						sendJson(res, 404, {
							ok: false,
							error: "账号不存在（可能已被移除）"
						});
						return;
					}
					logger.info?.(`deepseek-web: 当前账号已切换为 ${id}`);
					lastAutoSwitchAt = Date.now();
					lastSwitchedAt = Date.now();
					sendJson(res, 200, {
						ok: true,
						activeId: id,
						...warning ? { warning } : {}
					});
					return;
				}
				if (req.method === "POST" && route === "/accounts/rename") {
					const body = await readJsonBody(req);
					const id = String(body?.id ?? "");
					const label = String(body?.label ?? "").slice(0, 40);
					if (!updateAccount(id, { label })) {
						sendJson(res, 404, {
							ok: false,
							error: "账号不存在"
						});
						return;
					}
					sendJson(res, 200, {
						ok: true,
						id,
						label
					});
					return;
				}
				if (req.method === "POST" && route === "/accounts/remove") {
					const body = await readJsonBody(req);
					const id = String(body?.id ?? "");
					if (!removeAccount(id)) {
						sendJson(res, 404, {
							ok: false,
							error: "账号不存在"
						});
						return;
					}
					logger.info?.(`deepseek-web: 已从账号库移除 ${id}`);
					sendJson(res, 200, {
						ok: true,
						removed: id,
						activeId: activeAccountId() ?? null
					});
					return;
				}
				if (req.method === "POST" && route === "/accounts/group/create") {
					const body = await readJsonBody(req);
					const result = createGroup(readGroups(), body?.name);
					if (result.error || !result.group) {
						sendJson(res, 400, {
							ok: false,
							error: result.error ?? "创建失败"
						});
						return;
					}
					writeGroups(result.list);
					sendJson(res, 200, {
						ok: true,
						group: result.group,
						groups: result.list
					});
					return;
				}
				if (req.method === "POST" && route === "/accounts/group/rename") {
					const body = await readJsonBody(req);
					const result = renameGroup(readGroups(), String(body?.id ?? ""), body?.name);
					if (result.error) {
						sendJson(res, 400, {
							ok: false,
							error: result.error
						});
						return;
					}
					writeGroups(result.list);
					sendJson(res, 200, {
						ok: true,
						groups: result.list
					});
					return;
				}
				if (req.method === "POST" && route === "/accounts/group/delete") {
					const body = await readJsonBody(req);
					const id = String(body?.id ?? "");
					const next = removeGroup(readGroups(), id);
					writeGroups(next);
					logger.info?.(`deepseek-web: 已删除分组 ${id}（组内账号回到「未分组」，账号本身未动）`);
					sendJson(res, 200, {
						ok: true,
						groups: next
					});
					return;
				}
				if (req.method === "POST" && route === "/accounts/group/assign") {
					const body = await readJsonBody(req);
					const id = String(body?.id ?? "");
					const groupId = String(body?.groupId ?? "");
					if (groupId && !readGroups().some((group) => group.id === groupId)) {
						sendJson(res, 400, {
							ok: false,
							error: "分组不存在"
						});
						return;
					}
					if (!updateAccount(id, { groupId })) {
						sendJson(res, 404, {
							ok: false,
							error: "账号不存在"
						});
						return;
					}
					sendJson(res, 200, {
						ok: true,
						id,
						groupId
					});
					return;
				}
				/**
				* 手动刷新账号状态：对库里每个账号做一次**只读探活**（`users/current`，零额度），
				* 顺带把补上的显示名、清掉的失败标记写回记录（那是 probeOnce 自己干的）。
				*
				* 为什么需要它：自动探活 30 分钟才一次，而"我刚在浏览器里动过这个号，它现在到底还行不行"
				* 是随时会冒出来的问题 —— 以前只能等，或者切过去试（那要发一次生成请求，烧额度）。
				* 串行 + 互斥：单次探活虽轻，一口气并发 7 个也会像脚本；狂点按钮更不该叠起来打。
				*/
				if (req.method === "POST" && route === "/accounts/refresh") {
					const refreshBody = await readJsonBody(req);
					if (refreshBody?.id !== void 0 && (typeof refreshBody.id !== "string" || !refreshBody.id.trim())) {
						sendJson(res, 400, {
							ok: false,
							error: "账号 id 必须是非空字符串"
						});
						return;
					}
					const requestedId = typeof refreshBody?.id === "string" ? refreshBody.id : void 0;
					const requestedAccount = requestedId ? readAccount(requestedId) : void 0;
					if (requestedId && !requestedAccount) {
						sendJson(res, 404, {
							ok: false,
							error: "账号不存在或已被移除"
						});
						return;
					}
					if (accountsRefreshInFlight) {
						sendJson(res, 200, {
							ok: false,
							error: "正在刷新，请稍候"
						});
						return;
					}
					accountsRefreshInFlight = true;
					try {
						let passed = 0;
						let failed = 0;
						let authFailed = 0;
						let transportFailed = 0;
						let restricted = 0;
						for (const account of requestedAccount ? [requestedAccount] : listAccounts()) {
							const outcome = await probeOnce(account, {
								info: (message) => logger.info?.(message),
								warn: (message) => logger.warn?.(message)
							});
							if (outcome?.ok) {
								passed += 1;
								if (hasKnownRestriction(readAccount(account.id))) restricted += 1;
							} else if (outcome) {
								failed += 1;
								if (outcome.errorKind === "auth") authFailed += 1;
								else if (outcome.errorKind === "restricted") restricted += 1;
								else transportFailed += 1;
							}
						}
						logger.info?.(`deepseek-web: 手动刷新账号状态完成 —— 通过 ${passed}、授权失效 ${authFailed}、网络未能校验 ${transportFailed}、访问受限 ${restricted}`);
						sendJson(res, 200, {
							ok: true,
							checked: passed + failed,
							passed,
							failed,
							authFailed,
							transportFailed,
							restricted
						});
					} finally {
						accountsRefreshInFlight = false;
					}
					return;
				}
				if (req.method === "POST" && route === "/accounts/export") {
					try {
						sendJson(res, 200, {
							ok: true,
							...exportAccountsToFile(),
							warning: "导出文件含可完整登录的凭证，请妥善保管、勿分享"
						});
					} catch (error) {
						sendJson(res, 500, {
							ok: false,
							error: `导出失败：${error?.message ?? error}`
						});
					}
					return;
				}
				if (req.method === "POST" && route === "/accounts/export-json") {
					try {
						sendJson(res, 200, {
							ok: true,
							...exportAccounts()
						});
					} catch (error) {
						sendJson(res, 500, {
							ok: false,
							error: `导出失败：${error?.message ?? error}`
						});
					}
					return;
				}
				if (req.method === "POST" && route === "/accounts/import") {
					const body = await readJsonBody(req, IMPORT_FILE_LIMIT_BYTES);
					if (!body || typeof body !== "object") {
						sendJson(res, 400, {
							ok: false,
							error: "请提供备份内容（payload）或文件路径"
						});
						return;
					}
					let payload = body.payload;
					const path = typeof body.path === "string" ? body.path.trim() : "";
					if (payload === void 0 && path) try {
						const info = statSync(path);
						if (!info.isFile()) throw new Error("不是普通文件");
						if (info.size > IMPORT_FILE_LIMIT_BYTES) throw new Error(`文件 ${Math.ceil(info.size / 1024)} KiB，超过上限 ${Math.floor(IMPORT_FILE_LIMIT_BYTES / 1024 / 1024)} MiB`);
						payload = JSON.parse(readFileSync(path, "utf8"));
					} catch (error) {
						sendJson(res, 400, {
							ok: false,
							error: `读取导入文件失败：${error?.message ?? error}`
						});
						return;
					}
					if (payload === void 0 || payload === null) {
						sendJson(res, 400, {
							ok: false,
							error: "请提供要导入的内容或文件路径"
						});
						return;
					}
					try {
						const result = importAccounts(payload);
						logger.info?.(`deepseek-web: 账号库导入完成（新增 ${result.imported} / 更新 ${result.updated} / 跳过 ${result.skipped}）`);
						sendJson(res, 200, {
							ok: true,
							...result,
							activeId: activeAccountId() ?? null
						});
					} catch (error) {
						if (error instanceof TypeError || error instanceof RangeError) {
							sendJson(res, 400, {
								ok: false,
								error: error?.message ?? String(error)
							});
							return;
						}
						throw error;
					}
					return;
				}
				if (req.method === "GET" && route === "/transport") {
					sendJson(res, 200, {
						...transportState,
						heartbeat: transportHeartbeatSnapshot() ?? null,
						hint: TRANSPORT_HINT,
						settingsPath: transportSettingsPath()
					});
					return;
				}
				if (req.method === "POST" && route === "/transport") {
					const wanted = (await readJsonBody(req))?.transport;
					if (wanted !== "chromium" && wanted !== "node") {
						sendJson(res, 400, {
							ok: false,
							error: "transport 必须是 'chromium' 或 'node'"
						});
						return;
					}
					transportState = applyTransport(wanted);
					let persisted = true;
					try {
						writeTransportSetting(wanted);
					} catch {
						persisted = false;
					}
					logger.info?.(`deepseek-web: 传输层切换为 ${transportState.effective}` + (transportState.degraded ? "（要求 Chrome 但本环境不可用，已降级 Node）" : transportState.viaBrowserProxy ? "（通过系统 Edge/Chrome 进程代理）" : ""));
					sendJson(res, 200, {
						ok: true,
						...transportState,
						persisted,
						heartbeat: transportHeartbeatSnapshot() ?? null,
						hint: TRANSPORT_HINT,
						settingsPath: transportSettingsPath()
					});
					return;
				}
				if (req.method === "GET" && route === "/context-mode") {
					sendJson(res, 200, {
						mode: contextMode,
						hint: CONTEXT_MODE_HINT,
						settingsPath: contextModeSettingsPath(),
						chain: contextMode === "chained" ? contextChainInfo() ?? null : null
					});
					return;
				}
				if (req.method === "POST" && route === "/context-mode") {
					const wanted = (await readJsonBody(req))?.mode;
					if (wanted !== "full" && wanted !== "chained") {
						sendJson(res, 400, {
							ok: false,
							error: "mode 必须是 'full' 或 'chained'"
						});
						return;
					}
					contextMode = applyContextMode(wanted);
					if (contextMode === "full") resetContextChain();
					let persisted = true;
					try {
						writeContextModeSetting(wanted);
					} catch {
						persisted = false;
					}
					logger.info?.(`deepseek-web: 上下文投喂切换为 ${contextMode}`);
					sessionCleaner.setManualOnly(contextMode === "chained");
					sendJson(res, 200, {
						ok: true,
						mode: contextMode,
						persisted,
						hint: CONTEXT_MODE_HINT,
						settingsPath: contextModeSettingsPath(),
						chain: contextMode === "chained" ? contextChainInfo() ?? null : null,
						pendingCleanup: sessionCleaner.pendingCount()
					});
					return;
				}
				if (req.method === "POST" && route === "/cleanup") {
					const live = clearLiveSession();
					const auth = getAuth();
					if (auth) for (const id of live) sessionCleaner.schedule(auth, id);
					await sessionCleaner.flush();
					logger.info?.(`deepseek-web: 手动清理完成（退出 ${live.length} 个会话，队列已清空）`);
					sendJson(res, 200, {
						ok: true,
						cleared: live.length,
						pending: sessionCleaner.pendingCount(),
						mode: contextMode
					});
					return;
				}
				if (req.method === "POST" && route === "/diagnostics/net-fetch") {
					const mode = (await readJsonBody(req))?.mode === "stream" ? "stream" : "probe";
					const result = await runNetFetchDiagnostics(getAuth(), mode);
					sendJson(res, result.ok ? 200 : 500, result);
					return;
				}
				if (req.method === "POST" && route === "/open-web") {
					/**
					* 🔴 打开**传输层那个分区**（`transport-profile`），不是登录用的 `browser-profile`。
					*
					* 为什么改（2026-11-04 用户实测）：点开的是 `browser-profile`，页面停在 `sign_in` ——
					* 那个分区本来就没登录过（账号是靠 Chrome 捕获的），而发请求、需要过人机验证的是
					* **传输层**那个分区。开错了分区，用户面对一个空白登录页，根本没法过验证。
					*
					* 所以：① 先把无头传输关掉（让出 profile 锁，否则新窗口只会把 URL 转发给无头实例、
					* 用户什么也看不到）；② 用同一个 profile 开**可见**窗口 —— 用户在里面登录/过验证，
					* 会话就落在传输层自己的分区里，下次请求直接用上。
					*/
					const transportDir = join(webLoginDir(), "transport-profile");
					await shutdownBrowserTransport().catch(() => {});
					const opened = await openWebWindow({ profileDir: transportDir });
					sendJson(res, opened.ok ? 200 : 500, opened);
					return;
				}
				if (req.method === "POST" && route === "/credentials/clear") {
					sendJson(res, 200, {
						ok: true,
						cleared: clearCredential(activeAccountId())
					});
					return;
				}
				if (req.method === "GET" && (route === "/status" || route === "/")) {
					const light = url.searchParams.get("light") === "1";
					const auth = getAuth();
					const summary = describeAuth(auth);
					let validation;
					if (summary.loggedIn && !light) {
						const check = await probeOnce(auth, logger, { timeoutMs: 15e3 }) ?? {
							ok: false,
							error: "没有可用凭证",
							errorKind: "auth"
						};
						validation = {
							ok: check.ok,
							...check.error ? { error: check.error } : {},
							...check.errorKind ? { errorKind: check.errorKind } : {}
						};
						if (check.ok && check.user && auth && (!auth.user || auth.user.display !== check.user.display)) {
							const target = listAccounts().find((item) => item.token === auth.token);
							if (target) refreshVerifiedIdentity(target.id, target.token, check.user);
						}
					}
					const authMeta = listAccounts().find((item) => item.token === auth?.token) ?? auth;
					let registeredProviders = [];
					try {
						registeredProviders = (ctx.llm.listProviders() ?? []).map((provider) => String(provider?.id ?? provider));
					} catch {}
					sendJson(res, 200, {
						provider: PROVIDER,
						hasSavedCredential: hasSavedCredential(activeAccountId()),
						loginGuard: loginGuardStatus(),
						registeredProviders,
						electron: canOpenElectronWindow(),
						loginWindowOpen: isLoginWindowOpen(),
						loginProgress: getLoginProgress(),
						fingerprint: getFingerprintReport(),
						lastLoginResult: getLastLoginResult(),
						loginCapability: {
							processType: process.type ?? "node",
							canOpenWindow: canOpenElectronWindow(),
							browser: findSystemBrowser$1()?.name ?? null
						},
						paths: {
							webLogin: webLoginDir(),
							accounts: accountsDir(),
							ledger: ledgerDir()
						},
						auth: {
							...summary,
							limitUntilMs: Number.isFinite(authMeta?.limit?.untilMs) ? authMeta.limit.untilMs : null,
							limitObservedAt: authMeta?.limit?.observedAt ?? null,
							lastVerifiedAt: authMeta?.lastVerifiedAt ?? null,
							lastVerifyError: authMeta?.lastVerifyError ?? null,
							lastCheckError: authMeta?.lastCheckError ?? null
						},
						validation,
						models: MODEL_SPECS.map((spec) => ({
							id: spec.id,
							name: spec.name,
							description: spec.description,
							modelType: spec.modelType,
							thinking: spec.thinking,
							contextWindow: spec.contextWindow
						})),
						/**
						* ⚠️ 只放**面板真的会读**的字段。
						* 2026-11-03 审查发现这里有 5 个恒为死值的键（`idleTimeoutMs` / `deleteWebSessions` /
						* `sessionCleanupPending` / `transport` / `transportHeartbeat`）：面板一次都没读过，
						* 而 `transportHeartbeatSnapshot()` 每次轻量轮询都要算一遍。需要心跳/传输层状态的
						* 走 `GET /transport`（那里有 heartbeat 字段），别在这儿重复算。
						*/
						config: {
							maxPromptChars: adapterConfig.maxPromptChars,
							allowConcurrent: adapterConfig.allowConcurrent === true,
							minRequestIntervalMs: adapterConfig.minRequestIntervalMs ?? 2e3,
							maxRequestIntervalMs: adapterConfig.maxRequestIntervalMs ?? 4e3,
							contextMode,
							contextChain: contextChainInfo() ?? null,
							version: pluginVersion(),
							probeIntervalMs
						}
					});
					return;
				}
				if (req.method === "POST" && route === "/login/add") {
					endRelogin();
					beginAddAccount();
					const { profileCleared, partitionCleared } = await clearLoginState();
					logger.info?.(`deepseek-web: 准备添加新账号（profile=${profileCleared} partition=${partitionCleared}）—— 接下来捕获到的凭证只入库、不切换`);
					sendJson(res, 200, {
						ok: true,
						profileCleared,
						partitionCleared,
						hint: "登录窗口里登录另一个账号；它会加入账号库，但不会自动切换"
					});
					return;
				}
				if (req.method === "POST" && route === "/login/relogin") {
					const body = await readJsonBody(req);
					const id = String(body?.id ?? "");
					const target = id ? readAccount(id) : void 0;
					if (!target) {
						sendJson(res, 404, {
							ok: false,
							error: "账号不存在（可能已被移除），请刷新后重试"
						});
						return;
					}
					const probe = await probeOnce(target, {
						info: (message) => logger.info?.(message),
						warn: (message) => logger.warn?.(message)
					}).catch(() => void 0);
					const plan = probe?.ok && hasKnownRestriction(readAccount(id)) ? "restricted" : planRelogin(probe);
					if (plan === "already-valid") {
						logger.info?.(`deepseek-web: 重登前探活通过（${target.id}）—— 凭证本来就可用，不打开登录窗口、不清任何东西`);
						sendJson(res, 200, {
							ok: true,
							targetId: id,
							alreadyValid: true,
							hint: "这条账号校验通过 —— 它本来就是好的（失败的标记已清掉），不需要重新登录"
						});
						return;
					}
					if (plan === "network") {
						logger.warn?.(`deepseek-web: 重登前探活失败（网络类）—— ${probe?.error}（不清登录态、不打开窗口）`);
						sendJson(res, 200, {
							ok: false,
							network: true,
							error: `网络暂时不通，没能校验这条账号：${probe?.error ?? "未知原因"}。它的凭证没有被改动过 —— 网络恢复后再点一次即可，不需要重新登录`
						});
						return;
					}
					if (plan === "restricted") {
						const message = `服务端拒绝访问这条账号（${probe?.error ?? "账号访问受限"}），没有证据表明凭证已失效。本次未清理登录态、未打开登录窗口；请停止请求，稍后点「刷新状态」复查。`;
						logger.warn?.(`deepseek-web: 重登前探活遇到访问拒绝（${target.id}）—— 不清登录态、不打开窗口`);
						sendJson(res, 200, {
							ok: false,
							restricted: true,
							error: message
						});
						return;
					}
					const cleared = await clearLoginState();
					logger.info?.(`deepseek-web: 账号「${target.label || target.id}」授权已失效，重登不再复用登录态，先清掉（profile=${cleared.profileCleared} partition=${cleared.partitionCleared}）`);
					beginRelogin(id);
					logger.info?.(`deepseek-web: 准备重新登录「${target.label || target.id}」（登录态已失效，本次不复用）—— 捕获后原地更新这条记录，不新增、也不切换当前账号`);
					if (credentialForDisplay(target.user?.display)) {
						const auto = await autoReloginOne(id, logger);
						sendJson(res, 200, {
							ok: auto.ok,
							targetId: id,
							autoRelogin: true,
							verified: auto.verified ?? false,
							...auto.display ? { display: auto.display } : {},
							...auto.ok ? { hint: auto.message } : {
								error: auto.message,
								code: auto.error
							}
						});
						return;
					}
					sendJson(res, 200, {
						ok: true,
						targetId: id,
						keptBrowserSession: false,
						hint: "这条账号的授权确实失效了（登录态已清掉），请在打开的窗口里重新登录一次"
					});
					return;
				}
				if (req.method === "POST" && route === "/login/relogin-all") {
					const entries = readCredentialEntries();
					const targets = selectReloginTargets({
						accounts: listAccounts().map((record) => ({
							id: record.id,
							...record.capturedAt ? { capturedAt: record.capturedAt } : {},
							lastVerifyError: record.lastVerifyError ?? null,
							...record.user ? { user: record.user } : {}
						})),
						entries
					});
					if (targets.length === 0) {
						sendJson(res, 200, {
							ok: false,
							results: [],
							error: entries.length === 0 ? "本机还没有邮箱密码凭证，无法自动重登" : "现有账号都匹配不到邮箱密码凭证（脱敏名对不上）——可以用「登录新账号」手动补一条"
						});
						return;
					}
					const results = [];
					for (const item of targets) {
						const auto = await autoReloginOne(item.accountId, logger);
						results.push({
							targetId: item.accountId,
							display: item.display,
							reason: item.reason,
							ok: auto.ok,
							message: auto.message
						});
					}
					const okCount = results.filter((r) => r.ok).length;
					logger.info?.(`deepseek-web: 一键重登完成 ${okCount}/${results.length}`);
					sendJson(res, 200, {
						ok: okCount > 0,
						results,
						okCount,
						total: results.length
					});
					return;
				}
				if (req.method === "POST" && route === "/login/browser") {
					const freshBody = await readJsonBody(req).catch(() => void 0);
					if (freshBody?.fresh === true) {
						const { profileCleared, partitionCleared } = await clearLoginState();
						logger.info?.(`deepseek-web: 登录前清理登录态（profile=${profileCleared} partition=${partitionCleared}）`);
					}
					if (canOpenElectronWindow()) {
						sendJson(res, 200, {
							...await openLoginWindow(logger),
							mode: "window"
						});
						return;
					}
					/**
					* 一键重登（2026-11-04 用户要求："每次重登都要重敲账号密码，太麻烦"）。
					*
					* 三种输入：
					*  - `credentials`：面板表单里刚填的（顺手可以 `remember` 存下来）；
					*  - `useSaved: true`：没填就用本机存的那份（**重登按钮走这条**）；
					*  - 都没有 ⇒ 退回原来的"窗口里手动登录"。
					* 登录本身仍在**页面上下文**里做（见 browserLogin 的 credentials 注释），Node 侧不发密码。
					*/
					/**
					* 🔴 登录熔断（2026-11-04）：站点已经对这台机器/这个网络做了限制时
					* （页面提示"由于违规次数过多，你的账户已被临时停用"），用户会一直点登录 ——
					* 每点一次都是一次新的失败，判定只会更重。冷却期内直接拒绝，并把原因说清楚。
					*/
					{
						const guard = canAttemptLogin();
						if (!guard.allowed) {
							sendJson(res, 200, {
								started: false,
								reason: guard.message ?? "登录冷却中",
								cooldownMinutes: guard.waitMinutes
							});
							return;
						}
					}
					const credInput = freshBody?.credentials;
					const explicit = credInput && typeof credInput.email === "string" && typeof credInput.password === "string" && credInput.password ? {
						email: String(credInput.email).trim(),
						password: String(credInput.password)
					} : void 0;
					const saved = freshBody?.useSaved === true ? loadCredential(activeAccountId()) ?? anyCredential() : void 0;
					const credentials = explicit ?? saved;
					const outcome = await browserLogin({
						...credentials ? { credentials } : {},
						onProgress: (message) => logger?.info?.(`deepseek-web login(browser): ${message}`),
						signal: void 0
					});
					if (outcome.ok) recordLoginSuccess();
					else recordLoginFailure(String(outcome.reason ?? "login-failed"));
					if (outcome.ok && credentials && freshBody?.remember === true) {
						const key = activeAccountId() ?? credentials.email;
						try {
							saveCredential(key, credentials);
							logger.info?.(`deepseek-web: 已在本机保存登录凭据（${credentials.email}），下次重登免手输`);
						} catch (error) {
							logger.warn?.(`deepseek-web: 保存登录凭据失败：${String(error?.message ?? error)}`);
						}
					}
					if (outcome.ok && outcome.auth) {
						const check = await validateAuth(outcome.auth).catch(() => void 0);
						const verified = !!check?.ok;
						const commit = commitCapturedAuth(verified ? withVerifiedIdentity(outcome.auth, check?.user) : outcome.auth);
						if (verified && check?.user && commit.recordId) {
							const record = listAccounts().find((item) => item.id === commit.recordId);
							const verifiedId = typeof check.user.id === "string" ? String(check.user.id) : "";
							updateAccount(commit.recordId, {
								user: {
									...record?.user ?? {},
									...check.user
								},
								...verifiedId ? { serverId: verifiedId } : {},
								lastVerifiedAt: (/* @__PURE__ */ new Date()).toISOString(),
								lastVerifyError: void 0
							});
						}
						sendJson(res, 200, {
							started: true,
							mode: "browser",
							added: commit.mode === "add",
							relogin: commit.mode === "relogin",
							created: commit.created === true,
							activeId: activeAccountId() ?? null,
							ok: true,
							verified,
							message: verified ? `${outcome.message}，服务端校验通过` : `${outcome.message}；服务端校验未通过（${check?.error ?? "未知原因"}）——可用「发送测试」再确认`,
							display: check?.user?.display ? maskIdentifier(check.user.display) : void 0
						});
						return;
					}
					logger?.warn?.(`deepseek-web api /login/browser(browser) failed: ${outcome.reason} ${outcome.message}`);
					sendJson(res, 200, {
						started: false,
						mode: "browser",
						ok: false,
						reason: outcome.reason ?? "unknown",
						browserLeftOpen: !!outcome.browserLeftOpen,
						message: outcome.message
					});
					return;
				}
				if (req.method === "POST" && route === "/login/external") {
					sendJson(res, 200, await openExternalLogin());
					return;
				}
				if (req.method === "POST" && route === "/login/token") {
					const body = await readJsonBody(req);
					if (!body || typeof body.token !== "string") {
						sendJson(res, 400, {
							ok: false,
							error: "请求体需要 { token: string, cookie?: string }"
						});
						return;
					}
					sendJson(res, 200, await loginWithToken(body.token, typeof body.cookie === "string" ? body.cookie : void 0, logger));
					return;
				}
				if (req.method === "POST" && route === "/login/recover") {
					sendJson(res, 200, await captureFromPartition(logger));
					return;
				}
				if (req.method === "POST" && route === "/logout") {
					endAddAccount();
					endRelogin();
					sendJson(res, 200, {
						ok: true,
						partitionCleared: await logout()
					});
					return;
				}
				if (req.method === "POST" && route === "/test") {
					const body = await readJsonBody(req);
					const model = typeof body?.model === "string" ? body.model : "deepseek-chat";
					const prompt = typeof body?.prompt === "string" && body.prompt.trim() ? body.prompt : "请用一句话确认你已连通。";
					const started = Date.now();
					const text = [];
					const reasoning = [];
					const toolCalls = [];
					let finish;
					try {
						const options = {
							provider: PROVIDER,
							model,
							system: "你是连通性测试探针，回答保持简短。",
							messages: [{
								id: "dsw-test-1",
								role: "user",
								content: [{
									type: "text",
									text: prompt
								}],
								source: { kind: "user" }
							}],
							signal: AbortSignal.timeout(9e4)
						};
						for await (const chunk of adapter.stream(options)) if (chunk?.type === "text-delta") text.push(chunk.text);
						else if (chunk?.type === "reasoning-delta") reasoning.push(chunk.text);
						else if (chunk?.type === "tool-call-delta") toolCalls.push(`${chunk.name ?? "?"}(${chunk.argumentsDelta ?? ""})`);
						else if (chunk?.type === "finish") finish = chunk.reason;
					} catch (error) {
						sendJson(res, 200, {
							ok: false,
							ms: Date.now() - started,
							error: error?.message ?? String(error),
							code: error?.code ?? error?.failure?.code
						});
						return;
					}
					sendJson(res, 200, {
						ok: finish?.kind !== "error",
						ms: Date.now() - started,
						model,
						text: text.join(""),
						...reasoning.length > 0 ? { reasoning: reasoning.join("").slice(0, 800) } : {},
						...toolCalls.length > 0 ? { toolCalls } : {},
						finish
					});
					return;
				}
				if (req.method === "POST" && route === "/models") {
					sendJson(res, 200, { models: await adapter.listModels(PROVIDER) });
					return;
				}
				sendJson(res, 404, { error: `unknown route ${route}` });
			} catch (error) {
				if (error instanceof BodyError) {
					logger.warn?.(`deepseek-web api ${route} 请求体被拒：${error.message}`);
					try {
						res.shouldKeepAlive = false;
					} catch {}
					if (!res.destroyed && !res.headersSent) sendJson(res, error.status, {
						ok: false,
						error: error.message
					});
					return;
				}
				logger.warn?.(`deepseek-web api ${route} failed: ${error?.message ?? error}`);
				sendJson(res, 500, { error: error?.message ?? String(error) });
			}
		}
	}), "dsh-deepseek-web-login: api");
	ctx.effect(() => () => {
		try {
			if (isLoginWindowOpen()) closeLoginWindow();
		} catch {}
		try {
			disposeSessionReuse();
		} catch {}
		try {
			sessionCleaner.flush();
		} catch {}
		try {
			shutdownBrowserTransport();
		} catch {}
	}, "dsh-deepseek-web-login: teardown");
}
//#endregion
export { BodyError, apply, inject, name, readJsonBody };

//# sourceMappingURL=index.js.map