window.__ModuleLoader__.load({
	id: "dsh-deepseek-web-login",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		//#region src/file-picker.ts
		const win = () => globalThis;
		/**
		* 把界面选中的 File 还原成**真实磁盘路径**。
		*
		* 这一步的价值：拿到路径后，宿主可以**自己去读那个文件**，
		* 于是导入的凭证明文根本不经过 HTTP 请求体 —— 只是把"文件在哪"告诉宿主。
		* 桥不可用（宿主没注入 / 非磁盘来源的 File）就返回 undefined，调用方改用内容导入。
		*/
		function resolvePickedPath(file, w = win()) {
			if (!file) return void 0;
			try {
				const resolved = w.__DSH_DESKTOP_FILE_PATH__?.getPathForFile?.(file);
				return typeof resolved === "string" && resolved.trim() ? resolved : void 0;
			} catch {
				return;
			}
		}
		/** 渲染进程是否支持 File System Access 的「另存为」。 */
		function canSaveWithPicker(w = win()) {
			return typeof w?.showSaveFilePicker === "function";
		}
		/**
		* 备份文件建议名。
		*
		* 刻意只用 **数字 / 字母 / 短横线 / 点**：这个字符串会进系统另存为框的
		* `suggestedName`，冒号、斜杠在 Windows 上是非法文件名字符（`toISOString()` 恰好
		* 带冒号，直接拿来当文件名会踩坑）。
		*/
		function suggestedExportName(now = /* @__PURE__ */ new Date()) {
			const pad = (value) => String(value).padStart(2, "0");
			return `deepseek-accounts-${`${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`}.json`;
		}
		/** 用户取消选择时 Chromium 抛的是 AbortError，要和其他失败区分开（取消不是错误）。 */
		function isPickerCancel(error) {
			return error?.name === "AbortError";
		}
		/**
		* 弹系统「另存为」，并把 `produce()` 产出的文本写进用户选定的位置。
		*
		* ⚠️ 为什么收一个回调而不是直接收文本：**必须先弹框、再取内容**。
		* Chromium 的瞬时用户激活是有时限的，若调用方先 `await` 一次网络请求
		* （取备份内容）再弹框，很可能被判成"没有用户手势"而直接抛错。
		* 把取数包成回调，顺序就锁在这个函数里，调用方想写错都难。
		*/
		async function saveWithPicker(suggestedName, produce, w = win()) {
			if (!canSaveWithPicker(w)) return { kind: "unsupported" };
			let writable;
			try {
				const handle = await w.showSaveFilePicker({
					suggestedName,
					types: [{
						description: "JSON 备份",
						accept: { "application/json": [".json"] }
					}]
				});
				const text = await produce();
				writable = await handle.createWritable();
				await writable.write(new Blob([text], { type: "application/json" }));
				await writable.close();
				writable = void 0;
				return {
					kind: "saved",
					name: typeof handle?.name === "string" && handle.name ? handle.name : suggestedName
				};
			} catch (error) {
				if (writable) try {
					await writable.abort(error);
				} catch {}
				if (isPickerCancel(error)) return { kind: "cancelled" };
				return {
					kind: "failed",
					reason: `${error?.name ?? ""} ${error?.message ?? error}`.trim()
				};
			}
		}
		/**
		* 弹系统「打开」框选一个 JSON。返回 undefined 表示用户取消。
		*
		* 用 `<input type="file">` 而不是 `showOpenFilePicker`：前者在**任何** Chromium
		* 环境里都可用（包括跨域 iframe，Chromium 150 起第三方 iframe 是被禁止弹
		* File System Access 文件框的），是我们最可靠的"让人选文件"手段。
		*/
		function pickJsonFile(doc = document) {
			return new Promise((resolve) => {
				const input = doc.createElement("input");
				input.type = "file";
				input.accept = ".json,application/json";
				input.style.display = "none";
				let settled = false;
				const timer = setTimeout(() => finish(void 0), 6e5);
				const finish = (file) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					input.remove();
					resolve(file);
				};
				input.addEventListener("change", () => finish(input.files?.[0]));
				input.addEventListener("cancel", () => finish(void 0));
				doc.body.appendChild(input);
				input.click();
			});
		}
		/** 导入文件的大小上限：与宿主侧一致（实测单账号 ~1.7 KB、账号数上限 500 → ~850 KB，
		*  取 2 MiB 留 2 倍余量）。两边都要有 —— 前端挡是为了不白传，宿主挡才是真边界。 */
		const IMPORT_FILE_LIMIT_BYTES = 2097152;
		/**
		* 把用户选中的文件变成"宿主能用的东西"。
		*
		* 优先走路径（凭证不进 HTTP），拿不到路径才退回内容 —— 后者是必要的兜底：
		* 宿主没注入路径桥时功能不该整体失效。
		*/
		async function readImportSource(file, w = win()) {
			const name = file.name || "备份文件";
			if (typeof file.size === "number" && file.size > 2097152) return {
				kind: "unreadable",
				name,
				reason: `文件 ${Math.ceil(file.size / 1024)} KiB，超过上限 ${Math.floor(IMPORT_FILE_LIMIT_BYTES / 1024 / 1024)} MiB`
			};
			const path = resolvePickedPath(file, w);
			if (path) return {
				kind: "path",
				path,
				name
			};
			try {
				return {
					kind: "content",
					payload: JSON.parse(await file.text()),
					name
				};
			} catch (error) {
				return {
					kind: "unreadable",
					name,
					reason: `${error?.message ?? error}`
				};
			}
		}
		//#endregion
		//#region src/cookies.ts
		/**
		* 一句话说清 cookie 的寿命构成（界面直接展示）。
		*
		* ⚠️ **刻意不报"还剩多少天"**（2026-10-01 由用户反馈删掉）：那个数字来自持久级 cookie
		* （实测 `thumbcache_*` 这类还剩 399 天），而**真正鉴权的是 token，寿命只有几小时** ——
		* 两个数量级放在一起只会让人读成"这号还能用 399 天"，然后发现几小时就得重登，反而更困惑。
		* 现在只报构成（共几项 / 会话级几个 / 持久级几个），需要更细的信息去看 `/status` 原始字段。
		*/
		function describeCookieLife(summary, _now = Date.now()) {
			if (!summary) return "⚠️ 未记录";
			const parts = [`${summary.total} 项`];
			if (summary.sessionCount > 0) parts.push(`${summary.sessionCount} 会话级`);
			if (summary.persistentCount > 0) parts.push(`${summary.persistentCount} 持久级`);
			return parts.join(" · ");
		}
		//#endregion
		//#region src/account-sync.ts
		/**
		* 账号库的「什么时候该重读」判据 + 内容签名（纯函数，无依赖，便于单测）。
		*
		* ── 为什么要单独有这么一个模块（2026-09-15 用户反馈）──
		*
		* 现象：**新登录一个账号后，账号库列表不会自己更新**，要关掉设置页再打开才看得到。
		*
		* 根因：账号库列表**不在状态轮询（`/status`）里**。面板每 2 秒轮询一次，但只读
		* `/status` 并渲染**当前账号**的信息；列表本身只有 `loadAccounts()` 被显式调用的那几个
		* 时刻才重读（面板初始化 / 切号 / 移除 / 重命名 / 重新登录 / 添加 / 导入）。
		*
		* 而登录捕获**是异步落地的**：
		*  - CDP 那条路（宿主在 utility 进程时的常态）要等用户在浏览器里登录完；
		*  - 能开 Electron 窗口那条路更直接 —— `openLoginWindow()` 是"开窗即返回"，
		*    捕获发生在响应之后。
		* ⇒ 「加完账号」的捕获很可能晚于那次 `loadAccounts()`，列表就停在旧快照上，
		*   而且**此后不会再更新**（轮询不碰账号库）。
		*
		* 最直接的证据是代码里一句注释（client 的「登录新账号」处理里）：
		*   「期间保持轮询更密一点，万一捕获是异步落地的也能及时刷出来」
		* —— 作者本来就指望轮询兜住这件事，但轮询只读 `/status`，那个兜底**从未生效**。
		*
		* 同源的第二个缺口：探活会更新记录（补上账号名、限制状态、失败标记），
		* 而**账号名是捕获之后由校验拿到的**（见 index.ts 里那段回写），
		* 所以"列表里只有一串 `acc_xxxxxxxx`"这件事也要等下一次刷新才消失。
		*
		* 所以修法是：把轮询的兜底做成真的 —— 按下面的节拍重读 `/accounts`，
		* 并用 `accountsSignature()` 判断内容是否真的变了（没变就不重建 DOM，
		* 免得每几秒把用户正在点的按钮换掉）。
		*/
		/** 登录流程进行中（窗口开着 / 刚操作过）的重读间隔：够快，用户看不到"没更新"。 */
		const ACCOUNTS_SYNC_ACTIVE_MS = 3e3;
		/** 空闲时的重读间隔：只为让探活补上的账号名 / 限制状态 / 失败标记自己出现，不必太快。 */
		const ACCOUNTS_SYNC_IDLE_MS = 3e4;
		/**
		* 现在该不该重读账号库。
		*
		* @param now 当前时间戳
		* @param lastSyncedAt 上次重读的时刻（从未读过传 0）
		* @param active 登录流程是否进行中（窗口开着，或在操作后的加速窗口内）
		*/
		function shouldSyncAccounts(now, lastSyncedAt, active) {
			const gap = active ? ACCOUNTS_SYNC_ACTIVE_MS : ACCOUNTS_SYNC_IDLE_MS;
			return now - lastSyncedAt >= gap;
		}
		/**
		* 账号库响应的内容签名 —— 变了才重建列表。
		*
		* 只取**界面真正渲染的东西**（账号数组 + 分组定义 + 分组分区 + 当前账号 id），不取 `footprint`：
		* 后者是给台账页用的文件统计，跟列表无关，把它算进来只会平白触发重建。
		*
		* ⚠️ `groups` / `sections` 必须是**顶层字段显式列进来**：整包 stringify 只覆盖这里写出的键，
		* 漏一个就会出现"新建了组、列表却不刷新"—— 与 0.1.63（读错字段名）和 0.1.67（数据压根不在
		* `/status` 里）是同一类坑：**界面渲染什么，签名就得覆盖什么。**
		*
		* 整包 `JSON.stringify` 而不是逐个字段挑：**按构造就是完整的** ——
		* 将来 `/accounts` 多返回一个会被渲染的字段，这里不用改也不会漏。
		* （代价：若哪天往 accounts 里塞了每调用一次都不同的值，会变成每轮都重建；
		*  真出现那种字段，应该在这里显式排除。）
		*/
		function accountsSignature(payload) {
			const data = payload ?? {};
			const accounts = Array.isArray(data.accounts) ? data.accounts : [];
			const groups = Array.isArray(data.groups) ? data.groups : [];
			const sections = Array.isArray(data.sections) ? data.sections : [];
			try {
				return JSON.stringify({
					activeId: data.activeId ?? null,
					accounts,
					groups,
					sections
				});
			} catch {
				return "";
			}
		}
		//#endregion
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
		function checkErrorKind(message) {
			return isAuthFailureMessage(message) ? "auth" : isAccessRestrictedMessage(message) ? "restricted" : "transport";
		}
		//#endregion
		//#region src/client/index.ts
		/**
		* dsh-deepseek-web-login — client 设置页（slots: settings.section）。
		*
		* 与 host 通过同源 fetch 通信：/deepseek-web-login/api/*
		* 渲染契约（沿用生态实测结论）：槽位 register 必须带 name 字段，
		* 渲染函数返回 React 元素（createElement），React #130 的坑即来自返回非元素。
		*/
		const inject = ["slots"];
		const API = "/deepseek-web-login/api";
		async function api(path, init) {
			return await (await fetch(API + path, {
				headers: { "content-type": "application/json" },
				...init
			})).json();
		}
		/**
		* 样式表 —— 全部走宿主的主题令牌（`--dsw-alias-*`）。
		*
		* 历史坑（2026-09-12 用户实测）：以前用的是 `var(--theme-text, #ddd)` 这套**并不存在**的变量名，
		* 于是每个颜色都落到兜底值上；兜底又全是深色 → 浅色主题下整个面板仍是黑底，
		* 灰色文字贴在深底上几乎读不出来。
		*
		* 现在的做法：
		*  1. 颜色优先取宿主令牌（`--dsw-alias-label-primary` / `bg-layer-*` / `border-l*` / `state-*` …），
		*     这些令牌由 DSH 按当前主题（浅 / 深 / 皮肤）重定义，插件无需自己判断主题；
		*  2. 令牌缺失时（老宿主 / 令牌改名）退回 `--fb-*`，而 `--fb-*` 由 `prefers-color-scheme` 切换，
		*     保证「浅色主题不会出现黑界面」这条底线永远成立；
		*  3. 正文改用系统无衬线字体（原来是等宽字体铺满全屏，观感像终端日志），等宽只留给命令与代码。
		*/
		const styles = `
.dsw-page{
/* 兜底色：令牌缺失时才用到，随系统主题切换 */
--fb-fg:#1f2329;--fb-fg2:#545b66;--fb-fg3:#8b93a3;
--fb-bg1:#f6f7f9;--fb-bg2:#ffffff;--fb-bd:#e8eaee;--fb-bd2:#d7dae0;
--fb-hover:#0000000f;--fb-code:#f3f4f6;
/* 语义层 */
--fg:var(--dsw-alias-label-primary,var(--fb-fg));
--fg2:var(--dsw-alias-label-secondary,var(--fb-fg2));
--fg3:var(--dsw-alias-label-tertiary,var(--fb-fg3));
--bg1:var(--dsw-alias-bg-layer-1,var(--fb-bg1));
--bg2:var(--dsw-alias-bg-layer-2,var(--fb-bg2));
/* bg3：最亮的一档，玻璃面的基色（宿主缺 layer-3 时退回 layer-2）。 */
--bg3:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2,var(--fb-bg2)));
--bd:var(--dsw-alias-border-l1,var(--fb-bd));
--bd2:var(--dsw-alias-border-l2,var(--fb-bd2));
--hover:var(--dsw-alias-interactive-bg-hover,var(--fb-hover));
--code-bg:var(--dsw-alias-markdown-code-block,var(--fb-code));
--accent:var(--dsw-alias-brand-primary,#3b6ef0);
--on-accent:var(--dsw-alias-label-primary-foreground,#ffffff);
--ok:var(--dsw-alias-state-success-primary,#1a9f5a);
--warn:var(--dsw-alias-state-warn-label,#9a6a00);
--err:var(--dsw-alias-state-error-primary,#d93025);
--mono:var(--dsw-alias-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);
/* ── 尺度层 ──────────────────────────────────────────────────────────
   改造前的问题：fontSize 有 5 档（11/12/12.5/13/14）、圆角 6 档（6/8/10/12/999）、
   间距散落 7 种值（2/4/6/8/9/10/12）。同一个界面里数字一多，眼睛就觉得"乱"却
   说不出哪乱 —— 所以先把尺度收敛，下面所有组件只能引用这里的变量。

   圆角档位对齐 Our Free Model（卡片 16 / 按钮 9 / 胶囊 999）：它的卡片比我们原来
   的 12px 更圆，按钮 9px 比 8px 略钝 —— 这套比例让"容器"和"控件"一眼分得开。 */
--r-lg:16px;   /* 卡片等容器 */
--r-md:9px;    /* 按钮 / 输入框 */
--r-sm:7px;    /* 小组件（备注输入、归组下拉） */
--r-pill:999px;/* 胶囊：标签、开关轨道、进度条 */
--sp-1:4px;--sp-2:8px;--sp-3:12px;--sp-4:16px;--sp-5:20px;
/* ── 动效曲线（借 Our Free Model 的两条）──────────────────────────────
   ease-instrument：快出慢停，用于悬停 / 聚焦 / 展开这类"响应操作"的过渡；
   ease-settle：末端轻微过冲，用于"落定"的反馈（开关、选中态切换）。
   两条曲线比默认 ease 更有"机械感"，且不改变任何布局 —— 纯观感。 */
--ease-instrument:cubic-bezier(.16,1,.3,1);
--ease-settle:cubic-bezier(.34,1.4,.4,1);
/* 卡片顶部光条的长度衰减：从左端实色渐隐到 78% 处，不铺满整宽 ——
   铺满会读成"边框的一部分"，渐隐才读成"这层被光打到了"。 */
--chan-sheen:linear-gradient(90deg,var(--accent),transparent 78%);

/* 状态底色：从语义色现算，不再写死 rgba。
   写死的 rgba 只对其中一档主题成立 —— 按浅色底调出来的那组绿/橙/红贴到深色底上会发脏。 */
--ok-weak:color-mix(in srgb,var(--ok) 15%,transparent);
--warn-weak:color-mix(in srgb,var(--warn) 16%,transparent);
--err-weak:color-mix(in srgb,var(--err) 14%,transparent);
--accent-weak:color-mix(in srgb,var(--accent) 12%,transparent);
--accent-hover:color-mix(in srgb,var(--accent) 88%,var(--fg));
/* ── 玻璃面（借 Our Free Model 的材质语言）──────────────────────────
   glass：卡片 / 按钮 / 账号行的底 —— 叠一层最亮档再调透明度，让它在任何
     主题下都比纯色底"有厚度"；78% 是实测下来既能透出背景层次、又不至于
     让下面的分隔线透上来干扰读字的比例。
   sheen：内高光 + 极浅外投影。内高光模拟"上边缘受光"，是这套材质的关键
     —— 没有它，玻璃面和纯色块看不出区别。 */
--glass:color-mix(in srgb,var(--bg3) 78%,transparent);
--sheen:inset 0 1px 0 rgb(255 255 255 / 5%),0 1px 2px rgb(0 0 0 / 5%);

font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;
font-size:13px;line-height:1.6;color:var(--fg);max-width:760px;padding:2px 0 12px;
-webkit-font-smoothing:antialiased;
}
@media (prefers-color-scheme:dark){
.dsw-page{--fb-fg:#ededed;--fb-fg2:#b6bcc6;--fb-fg3:#858c99;
--fb-bg1:#212121;--fb-bg2:#2a2a2a;--fb-bd:#333333;--fb-bd2:#3d3d3d;
--fb-hover:#ffffff14;--fb-code:#1c1c1c}
}
/* 页面标题：整页唯一的 display 级文字。字重 600 + 轻微负字距 ——
   原来是 14px/500，跟 13px 的正文只差 1px，整页因此没有"起点"。 */
.dsw-title{margin:0 0 4px;font-size:15px;font-weight:600;line-height:1.4;letter-spacing:-.01em;color:var(--fg)}
.dsw-sub{margin:0 0 var(--sp-5);font-size:12px;line-height:1.65;color:var(--fg2);max-width:64ch}
/* provider 名带连字符，万一折行会断成 deepseek- / web（看着像故障）—— 整词不拆 */
.dsw-nobreak{white-space:nowrap}
/* 分组不再用"七个一模一样的描边盒子"。
   盒子本身不表达任何层级，连堆七张就是 AI 默认长相 —— 按 redesign 技能的判据，
   card 只在 elevation 真的表达层级时才用（我们这里没有那种层级）。
   数据密集面板的正解是「分区标题 + 负空间」：标题吃字重，分组吃间距，
   行与行之间的细线交给 .dsw-kv 自己承担。这样页面上唯一有实底的块
   就只剩账号行和反馈条，它们的重要度反而被衬出来了。 */
.dsw-card{background:transparent;border:0;border-radius:0;padding:0;margin:0 0 var(--sp-5)}
/* 分区标题：字重整 600。 */
.dsw-cardhead{display:flex;align-items:center;gap:var(--sp-2);margin:0 0 var(--sp-2);
  font-size:13px;font-weight:600;letter-spacing:-.005em;color:var(--fg)}
.dsw-card > .name{margin:0 0 var(--sp-2);font-size:13px;font-weight:600;color:var(--fg)}
.dsw-row{display:flex;gap:var(--sp-2);align-items:center;flex-wrap:wrap}
.dsw-badge{font-size:11px;font-weight:500;line-height:1.7;padding:1px 9px;border-radius:999px;
  white-space:nowrap;font-variant-numeric:tabular-nums}
.dsw-badge.on{color:var(--ok);background:rgba(26,159,90,.15);background:var(--ok-weak)}
.dsw-badge.off{color:var(--warn);background:rgba(200,140,20,.16);background:var(--warn-weak)}
.dsw-badge.err{color:var(--err);background:rgba(217,48,37,.15);background:var(--err-weak)}
/* 中性信息标志（邮箱 / 手机号）：不属于状态，别用红黄绿去干扰状态色 */
.dsw-badge.kind{color:var(--fg);background:var(--code-bg);opacity:.85}
/* 按钮：借 Our Free Model 的 .ofm_btn —— 玻璃底 + 内高光 + 悬停上浮 1px。
   为什么不用原来的"实心主色 + hover 调 opacity"：
     · 实心主色是「主按钮」的语义，不该是按钮的默认长相（一屏七八个实心蓝块会
       抢走本该给"当前账号 / 告警"的注意力）；
     · hover 调 opacity 会把文字一起变淡，看着像被禁用（这条保留原判断）。
   现在默认是玻璃描边按钮，主按钮走 .primary 显式要。 */
.dsw-btn{font:inherit;font-size:12px;font-weight:580;line-height:1.5;padding:6px 14px;
border-radius:var(--r-md);border:1px solid var(--bd2);background:var(--glass);color:var(--fg);
box-shadow:var(--sheen);cursor:pointer;
transition:transform .18s var(--ease-instrument),border-color .2s var(--ease-instrument),
  background .2s var(--ease-instrument),box-shadow .22s var(--ease-instrument)}
.dsw-btn:hover:not(:disabled){border-color:color-mix(in srgb,var(--accent) 62%,var(--bd2));
background:color-mix(in srgb,var(--accent) 8%,var(--glass));transform:translateY(-1px);
box-shadow:var(--sheen),0 3px 8px rgb(0 0 0 / 9%)}
/* 按下回落到原位并轻微缩小 —— 比"只位移"更像真的按到了 */
.dsw-btn:active:not(:disabled){transform:translateY(0) scale(.985);
transition-duration:.08s}
.dsw-btn:disabled{opacity:.45;cursor:not-allowed}
.dsw-btn:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
/* 主按钮：唯一铺满主色的那个。内高光让平涂的主色看起来是"有厚度"的 */
.dsw-btn.primary{background:var(--accent);border-color:transparent;color:var(--on-accent);
box-shadow:inset 0 1px 0 rgb(255 255 255 / 22%),0 1px 2px rgb(0 0 0 / 8%)}
.dsw-btn.primary:hover:not(:disabled){background:var(--accent-hover);border-color:transparent}
/* ghost：仍是无底透明，但保留描边色差（比 primary 弱、比纯文字强） */
.dsw-btn.ghost{background:transparent;border-color:var(--bd2);color:var(--fg);box-shadow:none}
.dsw-btn.ghost:hover:not(:disabled){background:var(--hover);border-color:var(--bd)}
.dsw-btn.danger{background:transparent;border-color:var(--bd2);color:var(--err)}
.dsw-btn.danger:hover:not(:disabled){background:var(--err-weak);border-color:var(--err)}
.dsw-btn.armed{background:var(--err);border-color:var(--err);color:var(--on-accent)}
.dsw-btn.armed:hover:not(:disabled){background:color-mix(in srgb,var(--err) 88%,var(--fg))}
.dsw-input,.dsw-area{width:100%;box-sizing:border-box;font:inherit;font-size:12.5px;
background:var(--bg1);color:var(--fg);border:1px solid var(--bd2);border-radius:var(--r-md);padding:7px 10px;
outline:none;transition:border-color .15s ease,box-shadow .15s ease}
.dsw-input:focus,.dsw-area:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-weak)}
.dsw-area{min-height:68px;resize:vertical;font-family:var(--mono);font-size:12px;line-height:1.5}
/* 键值表：标签提一档到次级色 —— 原来用三级色，深色主题下几乎读不出来。
   行距 5→6px；分隔线只做分组暗示，不做表格线。 */
.dsw-kv{display:grid;grid-template-columns:auto 1fr;gap:0 var(--sp-3);margin:0;align-items:baseline}
.dsw-kv > *{padding:6px 0;border-top:1px solid var(--bd);min-width:0}
.dsw-kv > :nth-child(1),.dsw-kv > :nth-child(2){border-top:none;padding-top:2px}
.dsw-kv .k{color:var(--fg2);font-size:12px;white-space:nowrap}
.dsw-kv > *:not(.k){color:var(--fg);word-break:break-word}
.dsw-msg{margin-top:var(--sp-3);padding:10px 12px;border-radius:var(--r-md);background:var(--bg2);
border:1px solid var(--bd);border-left:3px solid var(--fg3);white-space:pre-wrap;max-height:240px;
overflow:auto;font-size:12px;line-height:1.6;color:var(--fg)}
.dsw-msg.err{border-left-color:var(--err);color:color-mix(in srgb,var(--err) 78%,var(--fg))}
.dsw-msg.ok{border-left-color:var(--ok)}
.dsw-msg.warn{border-left-color:var(--warn);color:color-mix(in srgb,var(--warn) 80%,var(--fg))}
/* 行内结果条：由**某一行上的按钮**触发的操作（切换 / 重登），结果必须留在那一行。
   为什么（2026-09-30 用户反馈「点切换没反应，报错在下面显示，一点也不明显」）：
   反馈原先只写卡片底部那条消息，用户点完按钮视线还在原处 —— 列表一长，等于没反馈。 */
.dsw-rowmsg{margin-top:6px;padding:6px 10px;border-radius:var(--r-sm);background:var(--bg2);
border-left:3px solid var(--fg3);color:var(--fg2);font-size:12px;line-height:1.55;
white-space:pre-wrap;word-break:break-word}
.dsw-rowmsg:empty{display:none}
.dsw-rowmsg.err{border-left-color:var(--err);color:color-mix(in srgb,var(--err) 78%,var(--fg))}
.dsw-rowmsg.ok{border-left-color:var(--ok)}
.dsw-rowmsg.warn{border-left-color:var(--warn);color:color-mix(in srgb,var(--warn) 80%,var(--fg))}
.dsw-models{list-style:none;margin:0;padding:0}
.dsw-models li{padding:10px 0;border-top:1px solid var(--bd)}
.dsw-models li:first-child{border-top:none;padding-top:2px}
.dsw-models .name{font-size:13px;font-weight:500;color:var(--fg)}
.dsw-models .id{color:var(--fg3);font-size:12px;margin-top:2px;word-break:break-word}
/* 说明文字：限宽 64ch —— 满宽的一行小字读起来很累，且会拖长整张卡。 */
.dsw-hint{color:var(--fg3);font-size:12px;line-height:1.7;margin:var(--sp-3) 0 0;max-width:64ch}
.dsw-field{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:var(--sp-2) var(--sp-4);
  align-items:center;padding:var(--sp-3) 0;border-top:1px solid var(--bd)}
.dsw-field:first-child{border-top:0;padding-top:2px}
.dsw-field-main{min-width:0}
.dsw-field-title{font-size:13px;font-weight:500;line-height:1.5;color:var(--fg)}
.dsw-field-desc{font-size:11.5px;line-height:1.6;color:var(--fg3);margin-top:2px}
.dsw-field-ctrl{display:flex;align-items:center;gap:var(--sp-2);justify-self:end}
/* 控件需要占满整行时（滑块 + 数值）用这个变体：文字在上、控件在下。 */
.dsw-field.wide{grid-template-columns:minmax(0,1fr)}
.dsw-field.wide .dsw-field-ctrl{justify-self:stretch;margin-top:var(--sp-1)}
/* 卡片盒：**只有设置型内容**用它。数据型分组继续走"分区标题 + 负空间"
   （另见 dsw-card 的说明：盒子本身不表达层级，连堆七张就是 AI 默认长相）。

   材质借 Our Free Model 的 .ofm_chan：
     · 玻璃底（--glass）+ 内高光（--sheen）—— 比纯 bg2 平涂"有厚度"；
     · 顶部 2px 渐变光条（--chan-sheen）—— 左端实色渐隐，读成"被光打到"；
     · 悬停上浮 3px + 投影加深 + 描边染主色 —— 让"这是一块可交互的容器"成立。
   光条用 ::before 绝对定位，所以必须 overflow:hidden 才不会被圆角切出直角。 */
.dsw-card.boxed{position:relative;overflow:hidden;
  background:var(--glass);border:1px solid var(--bd2);border-radius:var(--r-lg);
  box-shadow:var(--sheen);
  padding:var(--sp-3) var(--sp-4) var(--sp-4);margin:0 0 var(--sp-4);
  transition:transform .22s var(--ease-instrument),box-shadow .24s var(--ease-instrument),
    border-color .2s var(--ease-instrument)}
.dsw-card.boxed::before{content:"";position:absolute;left:0;right:0;top:0;height:2px;
  background:var(--chan-sheen);opacity:.95;pointer-events:none}
.dsw-card.boxed:hover{transform:translateY(-3px);
  border-color:color-mix(in srgb,var(--accent) 55%,transparent);
  box-shadow:var(--sheen),0 18px 40px rgb(0 0 0 / 15%)}
.dsw-card.boxed > .dsw-cardhead{margin:var(--sp-2) 0 0;padding-bottom:var(--sp-1)}
/* 卡片头的副说明：与 dsw-field-desc 同色同级，让"组说明"和"项说明"读起来是一套。 */
.dsw-carddesc{font-size:11.5px;line-height:1.6;color:var(--fg3);margin:2px 0 0;max-width:64ch}
.dsw-gate-row{display:flex;align-items:center;gap:10px;margin:var(--sp-3) 0;flex-wrap:wrap}
.dsw-gate-label{color:var(--fg2);font-size:12px;min-width:52px;flex:0 0 auto}
.dsw-gate-value{font-size:12px;color:var(--fg);min-width:56px;text-align:right;font-variant-numeric:tabular-nums}
/* 「上下限」成对的一行：两个滑块并排，右边一个合成值（如「6~10 个」）。
   —— 比"每个边界各占一行"省一半高度，而且两个边界的相对位置一眼能比出来。 */
.dsw-range-pair{flex:1 1 240px;display:flex;gap:var(--sp-2);align-items:center;min-width:190px}
.dsw-gate-pair-value{font-size:12px;color:var(--fg);min-width:78px;text-align:right;font-variant-numeric:tabular-nums}
.dsw-switch{display:inline-flex;align-items:center;gap:9px;font-size:13px;color:var(--fg);cursor:pointer;user-select:none}
.dsw-switch input{position:absolute;opacity:0;width:0;height:0}
.dsw-switch-track{width:34px;height:20px;border-radius:999px;background:var(--bd2);position:relative;transition:background-color .18s ease;flex:0 0 auto}
.dsw-switch-track::after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.28);transition:transform .18s ease}
/* 打开态用主色 —— 改造前是 --err（红）。开关的"开"表达的是**状态**不是危险，
   整排红色开关看着像报错。危险色留给真正会造成破坏的动作（armed 按钮）。 */
.dsw-switch input:checked + .dsw-switch-track{background:var(--accent)}
.dsw-switch input:checked + .dsw-switch-track::after{transform:translateX(14px)}
.dsw-switch input:focus-visible + .dsw-switch-track{outline:2px solid var(--accent);outline-offset:2px}
.dsw-range{-webkit-appearance:none;appearance:none;flex:1 1 160px;height:4px;border-radius:999px;background:var(--bd2);outline:none;cursor:pointer}
.dsw-range:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
.dsw-range::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:14px;height:14px;border-radius:50%;background:var(--accent);cursor:pointer;border:none;box-shadow:0 1px 3px rgba(0,0,0,.25)}
.dsw-preset{padding:4px 10px;font-size:12px}
.dsw-preset.active{background:var(--accent);border-color:transparent;color:var(--on-accent)}
.dsw-preset.active:hover{background:var(--accent-hover)}
.dsw-gate-msg{color:var(--fg3);font-size:12px;min-height:1.6em;margin:var(--sp-3) 0 0}
.dsw-code{display:block;margin:var(--sp-2) 0;padding:8px 10px;background:var(--code-bg);border:1px solid var(--bd);
border-radius:var(--r-sm);font-family:var(--mono);font-size:12px;line-height:1.5;color:var(--fg);
overflow-x:auto;white-space:pre}
.dsw-msg::-webkit-scrollbar,.dsw-code::-webkit-scrollbar,.dsw-area::-webkit-scrollbar{width:8px;height:8px}
.dsw-msg::-webkit-scrollbar-thumb,.dsw-code::-webkit-scrollbar-thumb,.dsw-area::-webkit-scrollbar-thumb{
background:var(--bd2);border-radius:4px}
/* ── 标签页：把原来一页到底的 7 张卡拆成 4 页 ────────────────────────
   标签栏做成带边框的圆角容器。未选中态改用**颜色**表达（原来是 opacity .7 —— 
   透明度既压暗了文字又让 hover 没有明确的落点），当前页用下划线。 */
.dsw-tabs{display:inline-flex;flex-wrap:wrap;max-width:100%;box-sizing:border-box;gap:2px;border:1px solid var(--bd);border-radius:var(--r-md);
padding:0 var(--sp-2);margin:var(--sp-1) 0 var(--sp-4);background:var(--bg1)}
.dsw-tab{appearance:none;background:transparent;border:none;border-bottom:2px solid transparent;
flex:0 0 auto;white-space:nowrap;padding:8px 14px;font:inherit;font-size:13px;color:var(--fg2);cursor:pointer;
transition:color .15s ease,border-color .15s ease}
.dsw-tab:hover{color:var(--fg)}
.dsw-tab.active{color:var(--fg);font-weight:500;border-bottom-color:var(--fg)}
.dsw-tab:focus-visible{outline:2px solid var(--accent);outline-offset:-3px;border-radius:4px}
.dsw-pane[hidden]{display:none}
/* 二级（子页面）标签：**分段胶囊**。
   刻意和一级标签长得不一样（一级是"下划线 + 大字号"），这样一眼能看出自己在第几层；
   否则两层长得一样、用户会以为回到了同一层。 */
.dsw-subtabs{display:inline-flex;gap:2px;padding:3px;margin:0 0 var(--sp-4);border-radius:999px;
  background:var(--bg1);border:1px solid var(--bd)}
.dsw-subtab{appearance:none;border:0;background:transparent;font:inherit;font-size:12px;
  font-weight:500;color:var(--fg2);padding:4px 14px;border-radius:999px;cursor:pointer;
  transition:color .15s ease,background-color .15s ease}
.dsw-subtab:hover{color:var(--fg)}
.dsw-subtab:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
/* 选中态：底色用 bg2 铺在 bg1 上，深色主题里这两档只差一点点，
   所以必须再加一圈描边（bd2 比 bd 明显）才立得住 —— 实测深色下不加就跟没选中一样。 */
.dsw-subtab.active{background:var(--bg2);color:var(--fg);font-weight:600;
  box-shadow:inset 0 0 0 1px var(--bd2)}
/* 调用台账 */
.dsw-spark{display:block;width:100%;height:40px;margin:var(--sp-2) 0 2px}
.dsw-spark rect{fill:var(--bd2)}
.dsw-spark rect.on{fill:var(--accent)}
.dsw-spark rect.bad{fill:var(--err)}
/* ── Token 统计页 ────────────────────────────────────────────────────
   图全是手写 SVG：插件不引第三方图表库（多一个依赖就多一份与宿主版本的耦合）。
   高度写 auto 而不是固定值 —— viewBox 自带比例，固定高度会把图拉变形或留白。 */
.dsw-stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:var(--sp-3);
padding:var(--sp-3) 0;border-top:1px solid var(--bd);border-bottom:1px solid var(--bd)}
.dsw-stat{min-width:0}
.dsw-stat .k{font-size:12px;color:var(--fg3);margin:0 0 2px}
.dsw-stat .v{font-size:20px;font-weight:600;line-height:1.25;letter-spacing:-.01em;
color:var(--fg);font-variant-numeric:tabular-nums}
.dsw-stat .n{font-size:11px;color:var(--fg3);margin-top:2px;line-height:1.45}
@media (max-width:560px){.dsw-stats{grid-template-columns:repeat(2,minmax(0,1fr))}}
.dsw-trend{display:block;width:100%;height:auto;margin:var(--sp-3) 0 0;overflow:visible}
.dsw-trend .grid{stroke:var(--bd);stroke-width:.5}
.dsw-trend .axis{fill:var(--fg3);font-size:10px}
.dsw-trend .bar-in{fill:var(--accent)}
.dsw-trend .bar-out{fill:color-mix(in srgb,var(--accent) 45%,transparent)}
.dsw-trend .line{fill:none;stroke:var(--fg2);stroke-width:1.2;stroke-dasharray:3 2}
.dsw-legend{display:flex;gap:var(--sp-3);flex-wrap:wrap;font-size:11px;color:var(--fg2);
margin:var(--sp-2) 0 0}
.dsw-legend i{display:inline-block;width:8px;height:8px;border-radius:2px;margin-right:4px;
vertical-align:-1px}
/* 分布排行：一行 = 名称 + 数值 + 占比 + 横条。条宽按**最大值**归一（不是按总量），
   否则只有第一名看得见，其余全是一根短刺。 */
.dsw-ranks{display:flex;flex-direction:column;gap:var(--sp-3);margin-top:var(--sp-3)}
.dsw-rank{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:2px var(--sp-3);
align-items:baseline}
.dsw-rank .rk-name{font-size:12px;color:var(--fg);overflow:hidden;text-overflow:ellipsis;
white-space:nowrap}
.dsw-rank .rk-val{font-size:12px;color:var(--fg2);font-variant-numeric:tabular-nums;
white-space:nowrap}
.dsw-rank .rk-track{grid-column:1/-1;height:6px;border-radius:999px;background:var(--bd);
overflow:hidden}
.dsw-rank .rk-fill{height:100%;border-radius:999px;background:var(--accent)}
.dsw-path{font-family:var(--mono);font-size:11px;color:var(--fg2);word-break:break-all}
/* 账号库 */
.dsw-accounts{list-style:none;margin:var(--sp-2) 0 0;padding:0;display:flex;flex-direction:column;gap:var(--sp-2)}
/* 账号行是可交互的整块 —— 必须给 hover 反馈。改造前它完全静态，鼠标扫过去没有任何回应。
   当前账号再叠一层主色淡底，跟"只是鼠标划过"区分开。 */
/* 账号行：从"bg2 卡片里的凹陷块"改成"页面上的凸起块"。
   卡片没了之后 bg1 跟页面同色看不见，必须换成 bg2 —— 顺带让账号库成为
   页面上唯一有实底的一组，重要度自然凸显。 */
.dsw-account{display:flex;align-items:center;gap:10px;flex-wrap:wrap;
border:1px solid var(--bd2);
border-radius:var(--r-lg);padding:11px 13px;background:var(--glass);box-shadow:var(--sheen);
transition:transform .2s var(--ease-instrument),border-color .2s var(--ease-instrument),
  background .2s var(--ease-instrument),box-shadow .22s var(--ease-instrument)}
/* 悬停上浮 —— 与卡片同一套语言（账号行也是"可交互的整块"）。 */
.dsw-account:hover{transform:translateY(-2px);background:var(--glass);
  border-color:color-mix(in srgb,var(--accent) 40%,var(--bd2));
  box-shadow:var(--sheen),0 8px 22px rgb(0 0 0 / 10%)}
/* 当前账号：琥珀/主色描边 + 淡底。底用 color-mix 叠在 glass 上而不是透明 ——
   叠 glass 才能保证"当前"这一档在深浅两套主题下都比普通行亮一档。 */
.dsw-account.active{border-color:var(--accent);
  background:color-mix(in srgb,var(--accent) 10%,var(--glass))}
.dsw-account.active:hover{background:color-mix(in srgb,var(--accent) 15%,var(--glass))}
.dsw-account-main{flex:1 1 200px;min-width:0}
.dsw-account-title{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:13px;font-weight:500}
.dsw-account-meta{font-size:11px;color:var(--fg3);margin-top:3px;word-break:break-all;font-variant-numeric:tabular-nums}
.dsw-account-fix{display:flex;gap:var(--sp-2);align-items:center;flex-wrap:wrap;margin-top:6px}
.dsw-account-actions{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.dsw-labelinput{font:inherit;font-size:12px;padding:3px 7px;border-radius:var(--r-sm);border:1px solid var(--bd2);
background:var(--bg2);color:var(--fg);width:150px;margin-top:4px}
.dsw-labelinput:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.dsw-limit{color:var(--warn)}
/* 分组：组标题行 + 组内缩进 + 归组下拉 */
.dsw-grouphead{display:flex;align-items:center;gap:var(--sp-2);margin:var(--sp-3) 0 0;font-size:12px}
.dsw-grouphead .gname{font-weight:600}
.dsw-grouphead .gcount{color:var(--fg3);font-size:11px;font-variant-numeric:tabular-nums}
.dsw-grouphead .gtoggle{cursor:pointer;user-select:none;color:var(--fg2);width:12px;display:inline-block;text-align:center}
.dsw-grouphead .gtoggle:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:2px}
.dsw-grouphead .gspacer{flex:1 1 auto}
.dsw-grouphead .dsw-btn{font-size:11px;padding:1px 7px}
.dsw-account.grouped{margin-left:14px}
.dsw-groupsel{font:inherit;font-size:11px;padding:2px 4px;border-radius:var(--r-sm);border:1px solid var(--bd2);
background:var(--bg2);color:var(--fg);max-width:110px}
.dsw-groupsel:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
/* 操作反馈：不归属任何一页，常驻在标签栏之上 */
.dsw-alert{margin:0 0 var(--sp-3);padding:9px 12px;border-radius:var(--r-md);border:1px solid var(--bd);
background:var(--bg2);white-space:pre-wrap;font-size:12px}
/* 整行染成纯错误色在深色底上会刺眼且发暗；混一点正文色压回来，色条仍然说明性质。 */
.dsw-alert.ok{border-left:3px solid var(--ok);color:color-mix(in srgb,var(--ok) 72%,var(--fg))}
.dsw-alert.err{border-left:3px solid var(--err);color:color-mix(in srgb,var(--err) 78%,var(--fg))}
/* 状态优先：先说明能否使用、下一步，再展开凭证细节。复用现有语义色。 */
.dsw-page{min-width:0;container-type:inline-size}
.dsw-status-summary{margin:var(--sp-3) 0;padding:var(--sp-3);border:1px solid var(--bd2);
  border-left:3px solid var(--accent);border-radius:var(--r-md);background:var(--bg2);color:var(--fg)}
.dsw-status-summary.warn{border-left-color:var(--warn)}
.dsw-status-summary.err{border-left-color:var(--err)}
.dsw-status-summary p{margin:4px 0 0;color:var(--fg2)}
.dsw-status-details{margin-top:var(--sp-3)}
.dsw-status-details > summary{cursor:pointer;color:var(--fg2);padding:6px 0}
.dsw-status-details > summary:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.dsw-login-actions .dsw-btn{min-height:36px}
.dsw-login-actions .dsw-btn,.dsw-alert{overflow-wrap:anywhere;max-width:100%}
.dsw-login-label{display:block;width:100%;color:var(--fg2);font-size:12px}
.dsw-login-label .dsw-input{display:block;margin-top:4px}
.dsw-cardhead .name{margin-right:8px}
@container (max-width:520px){
  .dsw-tab{padding:9px 10px}
  .dsw-field{grid-template-columns:minmax(0,1fr)}
  .dsw-field-ctrl{justify-self:stretch;flex-wrap:wrap}
  .dsw-kv{grid-template-columns:minmax(0,1fr)}
  .dsw-kv .k{border-top:1px solid var(--bd);padding-bottom:0;white-space:normal}
  .dsw-kv > :not(.k){border-top:0;padding-top:0}
  .dsw-account-actions{width:100%}
  .dsw-badge{white-space:normal}
}
/* 用户开了"减少动态效果"就别再让元素滑来滑去。 */
@media (prefers-reduced-motion:reduce){
.dsw-page *{transition-duration:.01ms !important}
}
`;
		/** 短时间：今天只显示时分，其它显示月/日 时:分。 */
		function shortTime(input) {
			if (input === void 0 || input === null || input === "") return "";
			const date = new Date(input);
			if (Number.isNaN(date.getTime())) return "";
			const now = /* @__PURE__ */ new Date();
			const sameDay = date.toDateString() === now.toDateString();
			const hhmm = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
			return sameDay ? hhmm : `${date.getMonth() + 1}/${date.getDate()} ${hhmm}`;
		}
		/** 相对时间：刚刚 / N 分钟前 / N 小时前 / N 天前。 */
		function relTime(input) {
			if (!input) return "";
			const at = new Date(input).getTime();
			if (!Number.isFinite(at)) return "";
			const diff = Date.now() - at;
			if (diff < 6e4) return "刚刚";
			if (diff < 36e5) return `${Math.floor(diff / 6e4)} 分钟前`;
			if (diff < 864e5) return `${Math.floor(diff / 36e5)} 小时前`;
			return `${Math.floor(diff / 864e5)} 天前`;
		}
		/** 倒计时：还剩 2 小时 13 分 / 已解除。 */
		function countdown(untilMs) {
			if (!untilMs || !Number.isFinite(untilMs)) return "";
			const left = untilMs - Date.now();
			if (left <= 0) return "已解除";
			const totalMinutes = Math.ceil(left / 6e4);
			const hours = Math.floor(totalMinutes / 60);
			const minutes = totalMinutes % 60;
			if (hours > 0) return `剩余 ${hours} 小时 ${minutes} 分`;
			return `剩余 ${minutes} 分`;
		}
		function el(tag, cls, text) {
			const node = document.createElement(tag);
			if (cls) node.className = cls;
			if (text !== void 0) node.textContent = text;
			return node;
		}
		let panelStylesInjected = false;
		/**
		* 注入面板样式表（幂等）。
		*
		* 🔴 不能只在设置页的 effect 里注入：面板宿主可能在**用户从没打开过设置页**的情况下先挂载，
		* 那时页面就没样式（按钮是裸的、字号是默认的）。
		*/
		function ensurePanelStyles() {
			if (panelStylesInjected || typeof document === "undefined") return;
			if (document.getElementById("dsh-deepseek-web-login-styles")) {
				panelStylesInjected = true;
				return;
			}
			const style = document.createElement("style");
			style.id = "dsh-deepseek-web-login-styles";
			style.textContent = styles;
			document.head.appendChild(style);
			panelStylesInjected = true;
		}
		/** 面板本体：命令式 DOM（生态既有插件同款做法），挂在 React 容器里。 */
		function Panel() {
			const hostRef = (0, react.useRef)(null);
			(0, react.useEffect)(() => {
				const root = hostRef.current;
				if (!root) return;
				let disposed = false;
				let timer;
				ensurePanelStyles();
				const page = el("div", "dsw-page");
				const title = el("h3", "dsw-title", "DeepSeek 网页登录（免费模型）");
				const sub = el("p", "dsw-sub");
				sub.append("用 chat.deepseek.com 的登录态驱动 DSH，不需要 API Key（provider：");
				sub.append(el("span", "dsw-nobreak", "deepseek-web"));
				sub.append("）");
				page.append(title, sub);
				const message = el("div", "dsw-alert");
				message.setAttribute("role", "status");
				message.setAttribute("aria-live", "polite");
				message.setAttribute("aria-atomic", "true");
				message.style.display = "none";
				page.append(message);
				const showMessage = (text, kind = "") => {
					message.textContent = text;
					message.className = `dsw-alert${kind ? ` ${kind}` : ""}`;
					message.style.display = "block";
				};
				const TAB_KEYS = [
					"account",
					"model",
					"token",
					"gate",
					"transport",
					"context",
					"about"
				];
				const TAB_LABELS = {
					account: "账号",
					model: "模型",
					token: "Token 统计",
					gate: "防风控",
					transport: "传输层",
					context: "上下文",
					about: "关于"
				};
				const accountPane = el("div", "dsw-pane");
				const modelPane = el("div", "dsw-pane");
				const tokenPane = el("div", "dsw-pane");
				const gatePane = el("div", "dsw-pane");
				const transportPane = el("div", "dsw-pane");
				const contextPane = el("div", "dsw-pane");
				const aboutPane = el("div", "dsw-pane");
				const panes = {
					account: accountPane,
					model: modelPane,
					token: tokenPane,
					gate: gatePane,
					transport: transportPane,
					context: contextPane,
					about: aboutPane
				};
				const tabButtons = {};
				/**
				* 首次切到某页时才拉的数据。**不做成"启动时全拉"**：Token 统计要扫最多 90 天的
				* jsonl，而多数人根本不打开这一页 —— 不为没看的页付代价。
				*/
				const paneFirstShow = {};
				const selectTab = (key, focus = false) => {
					for (const each of TAB_KEYS) {
						const on = each === key;
						panes[each].hidden = !on;
						tabButtons[each].classList.toggle("active", on);
						tabButtons[each].setAttribute("aria-selected", String(on));
						tabButtons[each].tabIndex = on ? 0 : -1;
						if (on) paneFirstShow[each]?.();
					}
					if (focus) tabButtons[key].focus();
				};
				/**
				* 一级页签栏 + 把 7 个 pane 挂到页面上。
				*
				* 🔴 这段是通用骨架，与任何单个页都无关 —— 2026-11-03 删"内置浏览器"时它紧跟在
				* `browserPane` 块后面，被整段划进删除范围，结果**设置页只剩标题**（7 个 pane 全没挂载）。
				* 恢复时保留 `selectTab('account')`：不调用它，7 个 pane 都没有 `hidden` 属性 ⇒ 全部同时显示；
				* 而且 `paneFirstShow.token`（Token 统计）也只有经它才会触发。
				*/
				const panelId = `dsw-${Math.random().toString(36).slice(2)}`;
				const tabKey = (event, keys, key, select) => {
					const index = keys.indexOf(key);
					const next = event.key === "Home" ? 0 : event.key === "End" ? keys.length - 1 : event.key === "ArrowRight" ? (index + 1) % keys.length : event.key === "ArrowLeft" ? (index + keys.length - 1) % keys.length : -1;
					if (next < 0) return;
					event.preventDefault();
					select(keys[next], true);
				};
				const tabBar = el("div", "dsw-tabs");
				tabBar.setAttribute("role", "tablist");
				tabBar.setAttribute("aria-label", "DeepSeek 设置分类");
				for (const key of TAB_KEYS) {
					const btn = el("button", "dsw-tab", TAB_LABELS[key]);
					btn.type = "button";
					btn.setAttribute("role", "tab");
					btn.id = `${panelId}-tab-${key}`;
					panes[key].id = `${panelId}-pane-${key}`;
					btn.setAttribute("aria-controls", panes[key].id);
					panes[key].setAttribute("aria-labelledby", btn.id);
					panes[key].tabIndex = 0;
					btn.addEventListener("keydown", (event) => tabKey(event, TAB_KEYS, key, selectTab));
					btn.addEventListener("click", () => selectTab(key));
					tabButtons[key] = btn;
					tabBar.append(btn);
					panes[key].setAttribute("role", "tabpanel");
				}
				page.append(tabBar, ...TAB_KEYS.map((key) => panes[key]));
				selectTab("account");
				const ACCT_KEYS = ["status", "library"];
				const ACCT_LABELS = {
					status: "登录状态",
					library: "账号库"
				};
				const acctStatusPane = el("div", "dsw-pane");
				const acctLibraryPane = el("div", "dsw-pane");
				const acctPanes = {
					status: acctStatusPane,
					library: acctLibraryPane
				};
				const acctButtons = {};
				const selectAcctTab = (key, focus = false) => {
					for (const each of ACCT_KEYS) {
						const on = each === key;
						acctPanes[each].hidden = !on;
						acctButtons[each].classList.toggle("active", on);
						acctButtons[each].setAttribute("aria-selected", String(on));
						acctButtons[each].tabIndex = on ? 0 : -1;
					}
					if (focus) acctButtons[key].focus();
				};
				const acctTabBar = el("div", "dsw-subtabs");
				acctTabBar.setAttribute("role", "tablist");
				acctTabBar.setAttribute("aria-label", "账号设置");
				for (const key of ACCT_KEYS) {
					const btn = el("button", "dsw-subtab", ACCT_LABELS[key]);
					btn.type = "button";
					btn.setAttribute("role", "tab");
					btn.id = `${panelId}-account-tab-${key}`;
					acctPanes[key].id = `${panelId}-account-pane-${key}`;
					btn.setAttribute("aria-controls", acctPanes[key].id);
					acctPanes[key].setAttribute("aria-labelledby", btn.id);
					acctPanes[key].tabIndex = 0;
					btn.addEventListener("keydown", (event) => tabKey(event, ACCT_KEYS, key, selectAcctTab));
					btn.addEventListener("click", () => selectAcctTab(key));
					acctButtons[key] = btn;
					acctTabBar.append(btn);
					acctPanes[key].setAttribute("role", "tabpanel");
				}
				accountPane.append(acctTabBar, acctStatusPane, acctLibraryPane);
				selectAcctTab("status");
				const loginCard = el("div", "dsw-card boxed");
				const loginHead = el("div", "dsw-cardhead");
				const loginTitle = el("div");
				loginTitle.append(el("span", "name", "登录状态"));
				const badge = el("span", "dsw-badge off", "⚪ 未登录");
				loginTitle.append(badge);
				loginHead.append(loginTitle);
				loginCard.append(loginHead);
				loginCard.append(el("p", "dsw-carddesc", "先查看连接状态，再按提示处理；访问受限不等于凭证失效。"));
				const statusSummary = el("div", "dsw-status-summary");
				const statusHeading = el("strong", void 0, "正在读取状态…");
				const statusNext = el("p", void 0, "不会自动发起登录。");
				statusSummary.append(statusHeading, statusNext);
				loginCard.append(statusSummary);
				const statusDetails = el("details", "dsw-status-details");
				statusDetails.append(el("summary", void 0, "查看校验记录与凭证摘要"));
				const statusKv = el("div", "dsw-kv");
				statusDetails.append(statusKv);
				let activeLimitUntilMs = null;
				const limitRow = el("p", "dsw-hint dsw-limit");
				limitRow.style.display = "none";
				limitRow.style.marginTop = "8px";
				loginCard.append(limitRow);
				const paintLimit = () => {
					if (!activeLimitUntilMs) {
						limitRow.style.display = "none";
						return;
					}
					const text = countdown(activeLimitUntilMs);
					limitRow.style.display = "";
					limitRow.textContent = text === "已解除" ? `预计限制时间已到（${shortTime(activeLimitUntilMs)}），不代表服务已恢复；请点「刷新状态」复查。` : `⚠️ 账号级限制：${text}（${shortTime(activeLimitUntilMs)} 解除，期间生成会被拒）`;
				};
				const accountCard = el("div", "dsw-card boxed");
				accountCard.append(el("div", "dsw-cardhead", "当前账号"));
				accountCard.append(el("p", "dsw-carddesc", "这个账号的登录态，以及退出入口。"));
				const accountLine = el("div", "dsw-kv");
				accountCard.append(accountLine);
				const accountActions = el("div", "dsw-row");
				accountActions.style.marginTop = "8px";
				const logoutBtn = el("button", "dsw-btn danger", "退出当前账号");
				const switchBtn = el("button", "dsw-btn ghost", "退出并登录其它账号");
				accountActions.append(logoutBtn, switchBtn);
				accountCard.append(accountActions);
				const accountHint = el("p", "dsw-hint", "⚠️ 「退出」= 把该账号从账号库移除，不是\"只登出\"：本地凭证与浏览器登录态会一起清掉。想留住它就先「导出备份」；只是想换个号用，去「账号库 → 登录新账号」。");
				accountCard.append(accountHint);
				const loginActions = el("div", "dsw-row dsw-login-actions");
				loginActions.style.marginTop = "10px";
				const browserBtn = el("button", "dsw-btn", "浏览器窗口登录");
				const externalBtn = el("button", "dsw-btn ghost", "用我的默认浏览器登录");
				const recoverBtn = el("button", "dsw-btn ghost", "从已登录窗口恢复");
				const refreshBtn = el("button", "dsw-btn", "刷新状态");
				loginActions.append(refreshBtn, browserBtn);
				loginCard.append(loginActions, statusDetails);
				const loginOptions = el("details", "dsw-status-details");
				loginOptions.append(el("summary", void 0, "其他登录与恢复方式"));
				const otherLoginActions = el("div", "dsw-row dsw-login-actions");
				otherLoginActions.append(recoverBtn, externalBtn);
				loginOptions.append(otherLoginActions);
				loginCard.append(loginOptions);
				loginOptions.append(el("p", "dsw-hint", "「用我的默认浏览器登录」会在系统浏览器打开 chat.deepseek.com。请遵守服务端提示和限制。外部浏览器的登录态插件抓不到，所以要用 F12 控制台取 token 粘到下面那张卡（命令已备好）。"));
				loginOptions.append(el("p", "dsw-hint", "「从已登录窗口恢复」= 复用上次登录过的窗口分区直接取凭证（免重新登录），凭证丢失时用它救急。"));
				/**
				* 一键重登（2026-11-04 用户要求："重登还得重敲账号密码，太麻烦"）。
				*
				* 走的是 `browserLogin({credentials})` —— 密码在**页面上下文**里填，不在 Node 侧发
				* （直连登录接口会被判 RISK_DEVICE_DETECTED）。勾了"记住密码"才在本机明文存一份
				* （`~/.dsh/web-login/credentials.json`，0600），不写进账号记录、不参与导出。
				*/
				const credMsg = el("p", "dsw-hint", "");
				const credBox = el("div", "dsw-row");
				credBox.style.marginTop = "10px";
				const emailInput = el("input", "dsw-input");
				emailInput.type = "text";
				emailInput.placeholder = "邮箱 / 手机号";
				emailInput.autocomplete = "username";
				const passInput = el("input", "dsw-input");
				passInput.type = "password";
				passInput.placeholder = "密码";
				passInput.autocomplete = "current-password";
				const rememberWrap = el("label", "dsw-hint");
				const rememberInput = el("input");
				rememberInput.type = "checkbox";
				rememberWrap.append(rememberInput, el("span", void 0, " 记住密码（本机明文）"));
				const autoLoginBtn = el("button", "dsw-btn ghost", "用密码自动登录");
				const useSavedBtn = el("button", "dsw-btn ghost", "用已保存密码重登");
				const emailLabel = el("label", "dsw-login-label", "邮箱 / 手机号");
				emailLabel.append(emailInput);
				const passwordLabel = el("label", "dsw-login-label", "密码");
				passwordLabel.append(passInput);
				credBox.append(emailLabel, passwordLabel, rememberWrap, autoLoginBtn, useSavedBtn);
				credMsg.setAttribute("role", "status");
				credMsg.setAttribute("aria-live", "polite");
				loginOptions.append(credBox, credMsg);
				loginOptions.append(el("p", "dsw-hint", "「用密码自动登录」会在登录窗口内填表提交；需要验证时请按站点要求完成。「用已保存密码重登」= 掉号后一键恢复；密码是本机明文存的，只在勾选后写入，可随时清除。"));
				let latestLoginStatus;
				const syncLoginAvailability = () => {
					const status = latestLoginStatus;
					const blocked = hasKnownRestriction({
						lastCheckError: status?.auth?.lastCheckError ?? void 0,
						lastVerifiedAt: status?.auth?.lastVerifiedAt ?? void 0,
						limit: status?.auth?.limitUntilMs ? { untilMs: status.auth.limitUntilMs } : void 0
					}) || !!status?.loginGuard?.cooling;
					const capability = status?.loginCapability;
					const canOpen = capability ? capability.canOpenWindow || !!capability.browser : !!status?.electron;
					for (const btn of [
						browserBtn,
						externalBtn,
						recoverBtn,
						autoLoginBtn,
						useSavedBtn
					]) btn.disabled = blocked || !!btn.dataset.busy;
					browserBtn.disabled ||= !canOpen;
					useSavedBtn.disabled ||= !status?.hasSavedCredential;
					useSavedBtn.title = status?.hasSavedCredential ? "用本机已保存的密码登录；访问受限期间不可用" : "本机还没保存密码：先填一次并勾选「记住密码」";
				};
				const runAutoLogin = async (payload, btn) => {
					btn.dataset.busy = "1";
					btn.disabled = true;
					const original = btn.textContent;
					btn.textContent = "登录中…";
					try {
						const result = await api("/login/browser", {
							method: "POST",
							body: JSON.stringify(payload)
						});
						if (result?.started === false) {
							credMsg.textContent = `登录窗口打不开：${result?.reason ?? "未知原因"}`;
							return;
						}
						credMsg.textContent = result?.autoLoginError ? `自动登录没成功（${result.autoLoginError}），请在弹出的窗口里手动登录` : "登录成功，凭证已捕获";
						await refresh(false).catch(() => void 0);
						await syncSavedState();
					} catch (error) {
						credMsg.textContent = `登录失败：${error?.message ?? error}`;
					} finally {
						delete btn.dataset.busy;
						btn.textContent = original;
						syncLoginAvailability();
					}
				};
				autoLoginBtn.addEventListener("click", () => {
					const email = emailInput.value.trim();
					const password = passInput.value;
					if (!email || !password) {
						credMsg.textContent = "先填邮箱和密码（或用「用已保存密码重登」）";
						return;
					}
					runAutoLogin({
						credentials: {
							email,
							password
						},
						remember: rememberInput.checked
					}, autoLoginBtn);
				});
				useSavedBtn.addEventListener("click", () => {
					runAutoLogin({ useSaved: true }, useSavedBtn);
				});
				const syncSavedState = async () => {
					try {
						const light = await api("/status?light=1");
						latestLoginStatus = light;
						syncLoginAvailability();
						if (Boolean(light?.loginGuard?.cooling)) {
							const until = Number(light?.loginGuard?.blockedUntil ?? 0);
							const minutes = until > Date.now() ? Math.max(1, Math.ceil((until - Date.now()) / 6e4)) : 0;
							credMsg.textContent = `登录冷却中（${minutes} 分钟）—— 站点可能已限制这台机器/这个网络（常见提示："由于违规次数过多，你的账户已被临时停用"）。请停止登录尝试，等待服务限制与冷却结束后再复查。`;
							return;
						}
					} catch {
						useSavedBtn.disabled = true;
					}
				};
				syncSavedState();
				/**
				* 一句话反馈节点：给它的 `textContent` 赋值时**自动选样式** ——
				* 命中「失败/错误/无法」→ 红框红字（醒目），以「已…」开头 → 绿框，其余 → 灰色小字。
				*
				* 为什么自动判定、而不是让每个调用点传 kind（2026-09-15 用户反馈）：
				* 「账号切换失败」原来和旁边的说明文字长得一模一样（都是灰色小字），根本注意不到。
				* 这三个节点加起来 40 多个赋值点，靠人手传 kind 迟早会漏 —— 而漏掉的那个往往正是报错。
				*/
				const createMsgNode = () => {
					const node = el("p", "dsw-hint dsw-gate-msg", "");
					let text = "";
					return {
						node,
						get textContent() {
							return text;
						},
						set textContent(value) {
							text = value ?? "";
							node.textContent = text;
							node.className = /失败|错误|无法|不对|⚠️/.test(text) ? "dsw-msg err" : /^(✅|已切换|已移除|已捕获|已保存|已原地)/.test(text) ? "dsw-msg ok" : "dsw-hint dsw-gate-msg";
						}
					};
				};
				const accountsCard = el("div", "dsw-card boxed");
				const accountsHead = el("div", "dsw-cardhead");
				accountsHead.append(el("span", "name", "账号库"));
				const accountsBadge = el("span", "dsw-badge off", "—");
				accountsHead.append(accountsBadge);
				accountsCard.append(accountsHead);
				accountsCard.append(el("p", "dsw-carddesc", "已保存的账号；切换、归组、按备注管理都在这儿。"));
				accountsCard.append(el("p", "dsw-hint", "💡 保存过的账号都在本机，点「切换」即时生效、不用重新登录 —— 切换后从下一次请求开始生效。"));
				const accountsList = el("ul", "dsw-accounts");
				accountsCard.append(accountsList);
				const accountsEmpty = el("p", "dsw-hint", "账号库是空的 —— 用上面的「登录」或「手动粘贴 Token」添加一个。");
				accountsCard.append(accountsEmpty);
				const accountsIOPanel = el("div", "dsw-row");
				accountsIOPanel.style.marginTop = "10px";
				const addAccountBtn = el("button", "dsw-btn", "登录新账号（添加）");
				const exportBtn = el("button", "dsw-btn ghost", "导出备份…");
				const importBtn = el("button", "dsw-btn ghost", "导入备份…");
				const refreshAccountsBtn = el("button", "dsw-btn ghost", "校验全部");
				refreshAccountsBtn.title = "对每个账号做一次只读校验（零额度）：刷新登录态、补上账号名、清掉已恢复的失败标记";
				const reloginAllBtn = el("button", "dsw-btn", "一键重登");
				reloginAllBtn.title = "用本机保存的邮箱密码，把所有匹配得到的账号依次自动重登。每个号会起一次无头浏览器（无窗口、跑完即杀），所以是串行的、需要等一会儿。";
				const newGroupBtn = el("button", "dsw-btn ghost", "新建分组");
				newGroupBtn.title = "给账号分类，只影响列表的显示方式 —— 不参与切号、也不影响会话复用与清理";
				accountsIOPanel.append(addAccountBtn, reloginAllBtn, exportBtn, importBtn, refreshAccountsBtn, newGroupBtn);
				accountsCard.append(accountsIOPanel);
				reloginAllBtn.addEventListener("click", () => {
					reloginAllBtn.disabled = true;
					showMessage("正在自动重登（每个号起一次无头浏览器，请稍候）…");
					api("/login/relogin-all", {
						method: "POST",
						body: "{}"
					}).then((result) => {
						const rows = Array.isArray(result?.results) ? result.results : [];
						if (rows.length === 0) {
							showMessage(result?.error ?? "没有可重登的账号", "err");
							return;
						}
						const failed = rows.filter((r) => !r.ok);
						showMessage(`重登完成 ${result?.okCount ?? 0}/${rows.length}` + (failed.length ? `；失败：${failed.map((r) => `${r.display}（${String(r.message ?? "").slice(0, 40)}）`).join("　")}` : `：${rows.map((r) => r.display).join("　")}`), failed.length ? "" : "ok");
					}).catch((error) => showMessage(`重登失败：${error?.message ?? error}`, "err")).finally(() => {
						reloginAllBtn.disabled = false;
					});
				});
				accountsCard.append(el("p", "dsw-hint", "💡 「登录新账号」会先清掉上次的浏览器登录态（库里已有的账号不受影响），登录后新账号只入库、不切换当前账号 ——加完在列表里点「切换」即可使用。访问受限或状态未确认时，先用该行「复查」；明确凭证失效时才用「重登」（会先校验，必要时清理登录态）。导出/导入会弹系统对话框，自己选位置和文件。"));
				const accountsMsg = createMsgNode();
				accountsCard.append(accountsMsg.node);
				accountsCard.append(el("p", "dsw-hint", "⚠️ 导出的备份文件就是可完整登录的凭证（等同于账号本身）—— 别分享、别提交到仓库。"));
				/**
				* 🔴 登录状态子页的内容。
				*
				* 2026-11-03 事故：删「内置浏览器」的提示卡时，把紧跟其后的
				* `acctStatusPane.append(loginCard, accountCard)` **一起删掉了** ⇒ 登录状态页整页空白
				* （卡片建好了但没挂到任何 pane 上）。这类"建了不挂"只能靠结构用例拦：
				* `tests/check-panel-structure.mjs` 已加断言。
				*/
				acctStatusPane.append(loginCard, accountCard);
				acctLibraryPane.append(accountsCard);
				/**
				* 一个组的标题行：折叠箭头 + 组名 + 数量 + （真实组才有）改名 / 删除。
				*
				* 「未分组」是**伪组**（`groupId === null`），不给改名/删除入口 —— 它不是一个实体，
				* 只是"没归组的账号"的落脚处。
				*/
				const sectionRow = (section, groups) => {
					const key = String(section?.key ?? "");
					const collapsed = collapsedGroups.has(key);
					const head = el("div", "dsw-grouphead");
					const toggle = el("span", "gtoggle", collapsed ? "▸" : "▾");
					toggle.title = collapsed ? "展开" : "折叠";
					toggle.addEventListener("click", () => {
						if (collapsedGroups.has(key)) collapsedGroups.delete(key);
						else collapsedGroups.add(key);
						persistCollapsedGroups();
						redrawAccounts();
					});
					head.append(toggle, el("span", "gname", String(section?.name ?? "")));
					head.append(el("span", "gcount", `${Array.isArray(section?.accounts) ? section.accounts.length : 0} 个`));
					head.append(el("span", "gspacer"));
					if (section?.groupId) {
						const renameGroupBtn = el("button", "dsw-btn ghost", "改名");
						renameGroupBtn.addEventListener("click", () => {
							const input = el("input", "dsw-labelinput");
							input.value = String(section.name ?? "");
							input.placeholder = "分组名";
							head.append(input);
							input.focus();
							let settled = false;
							const commit = () => {
								if (settled) return;
								settled = true;
								renameAccountGroup(String(section.groupId), input.value);
							};
							input.addEventListener("keydown", (event) => {
								if (event.key === "Enter") commit();
								if (event.key === "Escape") {
									settled = true;
									redrawAccounts();
								}
							});
							input.addEventListener("blur", commit);
						});
						const deleteGroupBtn = el("button", "dsw-btn danger", "删除");
						deleteGroupBtn.title = "只删分组本身；组里的账号会回到「未分组」，账号与凭证都不动";
						let armed = false;
						deleteGroupBtn.addEventListener("click", () => {
							if (!armed) {
								armed = true;
								deleteGroupBtn.textContent = "确认删除？";
								window.setTimeout(() => {
									armed = false;
									deleteGroupBtn.textContent = "删除";
								}, 4e3);
								return;
							}
							deleteAccountGroup(String(section.groupId));
						});
						head.append(renameGroupBtn, deleteGroupBtn);
					}
					return head;
				};
				const renderAccounts = (data) => {
					const items = Array.isArray(data?.accounts) ? data.accounts : [];
					const groups = Array.isArray(data?.groups) ? data.groups : [];
					const sections = Array.isArray(data?.sections) ? data.sections : [];
					accountsBadge.textContent = `${items.length} 个`;
					accountsBadge.className = `dsw-badge ${items.length ? "on" : "off"}`;
					accountsEmpty.hidden = items.length > 0;
					accountsList.textContent = "";
					if (!sections.length) {
						for (const item of items) accountsList.append(accountRow(item, groups, false));
						return;
					}
					for (const section of sections) {
						accountsList.append(sectionRow(section, groups));
						if (collapsedGroups.has(String(section?.key ?? ""))) continue;
						for (const item of Array.isArray(section?.accounts) ? section.accounts : []) accountsList.append(accountRow(item, groups, true));
					}
				};
				/**
				* 「重新登录这个账号」：给凭证失效（探活失败）的账号用。
				*
				* 与「登录新账号」的唯一区别是**不清浏览器登录态**：后者要先清干净才能加到别的号，
				* 而修同一个号正相反 —— 留着才可能一打开就复用上。落库仍走添加模式（只入库、不切换），
				* 所以修好它也不会顶掉你正在用的账号；若它本来就是当前账号，那正是你要的效果。
				*/
				const reloginAccount = (id, title) => {
					(async () => {
						accountsMsg.textContent = `正在校验「${title}」并准备登录窗口……`;
						paintRowMsg(id, "正在校验登录态并准备登录窗口……", "info");
						try {
							const prep = await api("/login/relogin", {
								method: "POST",
								body: JSON.stringify({ id })
							});
							if (prep?.alreadyValid) {
								const text = String(prep.hint ?? "这条账号校验通过，不需要重新登录");
								accountsMsg.textContent = text;
								paintRowMsg(id, `✅ ${text}`, "ok");
								await loadAccounts();
								return;
							}
							if (prep?.ok === false) {
								const text = String(prep?.error ?? "未知原因");
								accountsMsg.textContent = text;
								paintRowMsg(id, `⚠️ ${text}`, "warn");
								return;
							}
							boostUntil = Date.now() + 3e5;
							const opened = String(prep?.hint ?? "登录窗口已打开：如果浏览器里还留着这个账号的登录态会立刻复用，否则在里面重新登录一次……");
							accountsMsg.textContent = opened;
							paintRowMsg(id, opened, "info");
							const result = await api("/login/browser", {
								method: "POST",
								body: "{}"
							});
							if (result?.started === false) {
								const text = `打开登录窗口失败：${result?.reason ?? "未知原因"}（可改用「手动粘贴 Token」）`;
								accountsMsg.textContent = text;
								paintRowMsg(id, `❌ ${text}`, "err");
								return;
							}
							const done = result?.relogin ? `「${title}」的凭证已原地更新（同一条记录、当前账号未变），旧的失败标记也清掉了。` : result?.added ? `「${title}」已加入账号库 —— 当前使用的账号没有改变。` : "已捕获并保存凭证。";
							accountsMsg.textContent = done;
							await loadAccounts();
							paintRowMsg(id, `✅ ${done}`, "ok");
						} catch (error) {
							const message = `重新登录失败：${error?.message ?? error}`;
							accountsMsg.textContent = message;
							paintRowMsg(id, `❌ ${message}`, "err");
						} finally {
							await refresh(false).catch(() => void 0);
						}
					})();
				};
				const accountRow = (item, groups = [], indent = false) => {
					const row = el("li", `dsw-account${item.isActive ? " active" : ""}${indent ? " grouped" : ""}`);
					const main = el("div", "dsw-account-main");
					const title = el("div", "dsw-account-title");
					title.append(el("span", void 0, item.title || item.id));
					if (item.identifierKind === "email") title.append(el("span", "dsw-badge kind", "邮箱"));
					else if (item.identifierKind === "mobile") title.append(el("span", "dsw-badge kind", "手机号"));
					if (item.isActive) title.append(el("span", "dsw-badge on", "✅ 当前"));
					if (item.unverified) title.append(el("span", "dsw-badge off", "❔ 未校验"));
					if (item.limit && Number.isFinite(item.limit.untilMs) && item.limit.untilMs > Date.now()) title.append(el("span", "dsw-badge off", `⏳ 受限至 ${shortTime(item.limit.untilMs)}`));
					const restricted = hasKnownRestriction(item);
					if (restricted) title.append(el("span", "dsw-badge off", "⚠️ 访问被拒"));
					else if (item.lastVerifyError) title.append(el("span", "dsw-badge err", "❌ 需要重新登录"));
					else if (item.lastCheckError) title.append(el("span", "dsw-badge off", "⚠️ 状态未确认"));
					main.append(title);
					const meta = [];
					if (item.capturedAt) meta.push(`${shortTime(item.capturedAt)} 捕获`);
					meta.push(item.lastVerifiedAt ? `最近校验 ${relTime(item.lastVerifiedAt)}` : "尚未校验");
					main.append(el("div", "dsw-account-meta", meta.join(" · ")));
					if (restricted) main.append(el("div", "dsw-account-fix", "服务拒绝访问，凭证已保留。请停止请求、等待限制解除后复查，不要反复重登。"));
					else if (item.lastVerifyError) main.append(el("div", "dsw-account-fix", `⚠️ ${relTime(item.lastVerifyError.at)}校验失败（登录态已失效）：${item.lastVerifyError.message}`));
					else if (item.lastCheckError) main.append(el("div", "dsw-account-fix", `⚠️ ${relTime(item.lastCheckError.at)}未能确认状态（未判定凭证失效）：${item.lastCheckError.message}`));
					const rowMsg = el("div", "dsw-rowmsg");
					rowMsg.dataset.rowMsg = String(item.id);
					rowMsg.setAttribute("role", "status");
					rowMsg.setAttribute("aria-live", "polite");
					rowMsg.setAttribute("aria-atomic", "true");
					rowMsg.tabIndex = -1;
					main.append(rowMsg);
					row.append(main);
					const actions = el("div", "dsw-account-actions");
					if (restricted || item.lastCheckError && !item.lastVerifyError) {
						const checkBtn = el("button", "dsw-btn ghost dsw-preset", "复查");
						checkBtn.title = "仅做一次只读校验；不会清理凭证或打开登录窗口";
						checkBtn.addEventListener("click", () => void (async () => {
							const hadFocus = document.activeElement === checkBtn;
							checkBtn.disabled = true;
							checkBtn.textContent = "复查中…";
							try {
								const result = await api("/accounts/refresh", {
									method: "POST",
									body: JSON.stringify({ id: item.id })
								});
								await loadAccounts();
								await refresh(true);
								paintRowMsg(item.id, result?.ok === false ? result.error : "复查完成；请查看更新后的账号状态。", result?.ok === false ? "warn" : "info");
							} catch (error) {
								paintRowMsg(item.id, `复查未完成：${error?.message ?? error}`, "warn");
							} finally {
								checkBtn.disabled = false;
								checkBtn.textContent = "复查";
								if (hadFocus && (document.activeElement === document.body || document.activeElement === checkBtn)) (checkBtn.isConnected ? checkBtn : accountsList.querySelector(`.dsw-rowmsg[data-row-msg="${item.id}"]`))?.focus({ preventScroll: true });
							}
						})());
						actions.append(checkBtn);
					} else if (item.lastVerifyError) {
						const reloginBtn = el("button", "dsw-btn dsw-preset", "重登");
						reloginBtn.title = "点一下会先做一次只读校验：凭证还能用就立刻恢复（不打开浏览器、不用敲密码）；只有确认授权失效（401/过期）时才会清掉登录态、让你重新登录一次。捕获后原地更新这条记录，不新增、也不切换当前账号";
						reloginBtn.addEventListener("click", () => reloginAccount(item.id, item.title || item.id));
						actions.append(reloginBtn);
					}
					if (item.isActive) actions.append(el("span", "dsw-hint", "使用中"));
					else {
						const useBtn = el("button", "dsw-btn ghost dsw-preset", "切换");
						useBtn.addEventListener("click", () => void switchToAccount(item.id, useBtn));
						actions.append(useBtn);
					}
					if (item.isActive) {
						/**
						* 「网页版」：用这个账号的登录态打开 chat.deepseek.com，直接看网页端聊天记录。
						* 只给**当前账号**显示 —— 窗口用的是登录时那个 profile 分区，别的号切不过去（会撒谎）。
						*/
						const webBtn = el("button", "dsw-btn ghost dsw-preset", "网页版");
						webBtn.title = "打开传输层那个浏览器分区（真正发请求的那个）：能看网页端聊天记录，也能在里面过人机验证/重新登录";
						webBtn.addEventListener("click", () => {
							(async () => {
								webBtn.disabled = true;
								try {
									const result = await api("/open-web", {
										method: "POST",
										body: "{}"
									});
									if (result?.ok) paintRowMsg(item.id, result?.alreadyOpen ? "✅ 窗口已开着（同一个分区），直接在里面操作即可" : "✅ 已打开传输层窗口：在里面登录 / 过人机验证，完了回 DSH 重试", "ok");
									else paintRowMsg(item.id, `❌ 打不开：${result?.error ?? "未知原因"}`, "err");
								} catch (error) {
									paintRowMsg(item.id, `❌ 打不开：${error?.message ?? error}`, "err");
								} finally {
									webBtn.disabled = false;
								}
							})();
						});
						actions.append(webBtn);
					}
					const renameBtn = el("button", "dsw-btn ghost dsw-preset", "备注");
					let editing = false;
					renameBtn.addEventListener("click", () => {
						if (editing) return;
						editing = true;
						const input = el("input", "dsw-labelinput");
						input.value = item.label || "";
						input.placeholder = "备注名，如「工作号」";
						main.append(input);
						input.focus();
						let settled = false;
						const commit = () => {
							if (settled) return;
							settled = true;
							saveAccountLabel(item.id, input.value);
						};
						input.addEventListener("keydown", (event) => {
							if (event.key === "Enter") commit();
							if (event.key === "Escape") {
								settled = true;
								loadAccounts();
							}
						});
						input.addEventListener("blur", commit);
					});
					actions.append(renameBtn);
					const groupSel = el("select", "dsw-groupsel");
					groupSel.title = "放进某个分组（只影响显示方式，不影响切号与会话复用）";
					groupSel.append(new Option("未分组", ""));
					for (const group of groups) groupSel.append(new Option(String(group?.name ?? ""), String(group?.id ?? "")));
					groupSel.value = String(item.groupId ?? "");
					groupSel.addEventListener("change", () => void assignAccountGroup(item.id, groupSel.value));
					actions.append(groupSel);
					const removeBtn = el("button", "dsw-btn danger dsw-preset", "移除");
					let armed = false;
					removeBtn.addEventListener("click", () => {
						if (!armed) {
							armed = true;
							removeBtn.textContent = "确认移除？";
							removeBtn.classList.add("armed");
							window.setTimeout(() => {
								armed = false;
								removeBtn.textContent = "移除";
								removeBtn.classList.remove("armed");
							}, 4e3);
							return;
						}
						removeAccountById(item.id);
					});
					actions.append(removeBtn);
					row.append(actions);
					return row;
				};
				/**
				* 渲染账号库，但**内容没变就不重建 DOM**。
				*
				* 为什么要有这道守卫：轮询会按秒级节拍重读 `/accounts`（见下面的 syncAccounts），
				* 无脑重建会把用户正在悬停/正要点的按钮换掉（重命名输入框更糟 —— 直接失焦）。
				* 签名取的是界面真正渲染的东西，见 account-sync.ts。
				*/
				const applyAccounts = (data) => {
					lastAccountsPayload = data;
					const signature = accountsSignature(data);
					if (signature && signature === accountsSignatureCache) return;
					accountsSignatureCache = signature;
					renderAccounts(data);
				};
				/** 用最近一次载荷重画（折叠这类纯前端状态用它，不走重建签名、也不打 HTTP）。 */
				const redrawAccounts = () => {
					if (lastAccountsPayload) renderAccounts(lastAccountsPayload);
				};
				/** 显式读取（失败要说给用户听）：初始化 / 切号 / 移除 / 添加 / 重新登录 / 导入之后用。 */
				const loadAccounts = async () => {
					try {
						applyAccounts(await api("/accounts"));
					} catch (error) {
						accountsMsg.textContent = `账号库读取失败：${error?.message ?? error}`;
					} finally {
						accountsSyncedAt = Date.now();
					}
				};
				/**
				* 后台同步账号库（静默；只在内容变了时重建列表）。
				*
				* 为什么必须有它：账号库列表**不在 `/status` 里**，登录捕获又是异步落地的
				* （CDP 那条路要等用户在浏览器里登录完；能开 Electron 窗口那条路更是"开窗即返回"）
				* ⇒ 只靠上面几个显式调用，捕获晚一步就永远不显示，得关掉设置页再打开。
				*
				* 后台同步失败**不写进 accountsMsg** —— 那是给用户操作反馈用的，
				* 被一个后台轮询的偶发失败覆盖掉会更让人困惑（下一次成功就自然好了）。
				*/
				const syncAccounts = async () => {
					accountsSyncedAt = Date.now();
					try {
						applyAccounts(await api("/accounts"));
					} catch {}
				};
				/**
				* 分组动作：**只有显示方式会变，账号与凭证一律不动。**
				*
				* 每次操作后都 `loadAccounts()` 重读，而不是就地改 DOM：
				* 宿主的 `/accounts` 是唯一事实来源；重读既能拿到组的新状态，也会顺带走一遍内容签名 ——
				* 签名没变就不重建，正在输入的框不会被打断。
				*/
				const groupApi = async (path, body, okText) => {
					try {
						const result = await api(path, {
							method: "POST",
							body: JSON.stringify(body)
						});
						if (result?.ok === false) {
							accountsMsg.textContent = `分组操作失败：${result?.error ?? "未知原因"}`;
							return;
						}
						accountsMsg.textContent = okText;
					} catch (error) {
						accountsMsg.textContent = `分组操作失败：${error?.message ?? error}`;
					} finally {
						await loadAccounts();
					}
				};
				const assignAccountGroup = (id, groupId) => groupApi("/accounts/group/assign", {
					id,
					groupId
				}, groupId ? "已归组。" : "已移出分组（回到「未分组」）。");
				const renameAccountGroup = (id, name) => groupApi("/accounts/group/rename", {
					id,
					name
				}, `分组已改名为「${name.trim()}」。`);
				const deleteAccountGroup = (id) => groupApi("/accounts/group/delete", { id }, "分组已删除；组里的账号回到「未分组」（账号本身没动）。");
				/** 「新建分组」的内联输入框（与「备注」同款交互：Enter 提交、Esc 取消、失焦也提交）。 */
				let newGroupInput = null;
				const promptNewGroup = () => {
					if (newGroupInput && newGroupInput.isConnected) {
						newGroupInput.focus();
						return;
					}
					const input = el("input", "dsw-labelinput");
					input.placeholder = "分组名，如「工作号」";
					accountsIOPanel.append(input);
					input.focus();
					newGroupInput = input;
					let settled = false;
					const dismiss = () => {
						settled = true;
						newGroupInput = null;
						input.remove();
					};
					const commit = () => {
						if (settled) return;
						const name = input.value;
						dismiss();
						if (!name.trim()) return;
						groupApi("/accounts/group/create", { name }, `已创建分组「${name.trim()}」。`);
					};
					input.addEventListener("keydown", (event) => {
						if (event.key === "Enter") commit();
						if (event.key === "Escape") dismiss();
					});
					input.addEventListener("blur", commit);
				};
				/**
				* 手动刷新账号状态：只读探活，零额度。
				*
				* 按钮会**禁用并改文案** —— 库里账号是串行校验的，7 个要十几秒；不置灰的话
				* 用户会以为没反应而反复点（宿主侧也有互斥，但界面先挡住更好）。
				*/
				const refreshAccountStates = async () => {
					refreshAccountsBtn.disabled = true;
					const original = refreshAccountsBtn.textContent;
					refreshAccountsBtn.textContent = "校验中…";
					accountsMsg.textContent = "正在逐个校验账号（只读、零额度，串行进行，请稍候）……";
					try {
						const result = await api("/accounts/refresh", {
							method: "POST",
							body: "{}"
						});
						if (result?.ok === false) {
							accountsMsg.textContent = `刷新失败：${result?.error ?? "未知原因"}`;
							return;
						}
						const authFailed = Number(result?.authFailed ?? 0);
						const transportFailed = Number(result?.transportFailed ?? 0);
						const restricted = Number(result?.restricted ?? 0);
						const summary = [`${Number(result?.passed ?? 0)} 个身份校验通过`];
						if (authFailed > 0) summary.push(`${authFailed} 个登录态已失效（需要重登）`);
						if (transportFailed > 0) summary.push(`${transportFailed} 个网络没通、未能校验（账号未必失效）`);
						if (restricted > 0) summary.push(`⚠️ ${restricted} 个访问受限（请等待解除后复查，不要反复重登）`);
						accountsMsg.textContent = `已校验 ${result?.checked ?? 0} 个账号：${summary.join("、")}。`;
					} catch (error) {
						accountsMsg.textContent = `刷新失败：${error?.message ?? error}`;
					} finally {
						refreshAccountsBtn.disabled = false;
						refreshAccountsBtn.textContent = original;
						await refresh(false).catch(() => void 0);
					}
				};
				refreshAccountsBtn.addEventListener("click", () => void refreshAccountStates());
				newGroupBtn.addEventListener("click", () => promptNewGroup());
				/**
				* 把结果写进**某一行的行内提示条**（按账号 id 找回节点 —— 列表重建过也能写回新的那条）。
				*
				* 为什么要有它（2026-09-30 用户反馈「点切换没反应，报错在下面显示，一点也不明显」）：
				* 切换的反馈原先只写卡片底部那一条，而用户的视线还停在他点的那颗按钮上 ——
				* 列表一长，那条消息在屏幕外，体感就是"点了没反应"。所以结果必须在**那一行**里出现。
				*/
				const paintRowMsg = (id, text, kind) => {
					const node = accountsList.querySelector(`.dsw-rowmsg[data-row-msg="${id}"]`);
					if (!node) return;
					node.className = kind === "info" ? "dsw-rowmsg" : `dsw-rowmsg ${kind}`;
					node.textContent = text;
				};
				const switchToAccount = async (id, btn) => {
					const originalLabel = btn?.textContent ?? "";
					if (btn) {
						btn.disabled = true;
						btn.textContent = "切换中…";
					}
					paintRowMsg(id, "正在校验登录态并切换……", "info");
					accountsMsg.textContent = "切换中……";
					try {
						const result = await api("/accounts/switch", {
							method: "POST",
							body: JSON.stringify({ id })
						});
						if (!result?.ok) {
							const message = `切换失败：${result?.error ?? "未知原因"}`;
							paintRowMsg(id, `❌ ${message}`, "err");
							accountsMsg.textContent = message;
							return;
						}
						await loadAccounts();
						await refresh(false);
						if (result?.warning) {
							const text = `⚠️ ${String(result.warning)}`;
							paintRowMsg(id, text, "warn");
							accountsMsg.textContent = text;
						} else {
							paintRowMsg(id, "✅ 已切换（下一次请求生效）", "ok");
							accountsMsg.textContent = "已切换（下一次请求生效）";
						}
					} catch (error) {
						const message = `切换失败：${error?.message ?? error}`;
						paintRowMsg(id, `❌ ${message}`, "err");
						accountsMsg.textContent = message;
					} finally {
						if (btn) {
							btn.disabled = false;
							btn.textContent = originalLabel;
						}
					}
				};
				const removeAccountById = async (id) => {
					try {
						const result = await api("/accounts/remove", {
							method: "POST",
							body: JSON.stringify({ id })
						});
						if (!result?.ok) {
							accountsMsg.textContent = `移除失败：${result?.error ?? "未知原因"}`;
							return;
						}
						accountsMsg.textContent = "已移除该账号（凭证已删除）";
						await loadAccounts();
						await refresh(true);
					} catch (error) {
						accountsMsg.textContent = `移除失败：${error?.message ?? error}`;
					}
				};
				const saveAccountLabel = async (id, label) => {
					try {
						await api("/accounts/rename", {
							method: "POST",
							body: JSON.stringify({
								id,
								label
							})
						});
					} catch {}
					await loadAccounts();
				};
				addAccountBtn.addEventListener("click", () => {
					(async () => {
						addAccountBtn.disabled = true;
						accountsMsg.textContent = "正在准备登录窗口（会清掉上次的浏览器登录态，不影响账号库里的账号）……";
						try {
							const prep = await api("/login/add", {
								method: "POST",
								body: "{}"
							});
							if (prep?.ok === false) {
								accountsMsg.textContent = `准备失败：${prep?.error ?? "未知原因"}`;
								return;
							}
							boostUntil = Date.now() + 3e5;
							accountsMsg.textContent = "登录窗口已打开：请在窗口里登录另一个账号（不要登当前这个，否则只是刷新凭证）……";
							const result = await api("/login/browser", {
								method: "POST",
								body: "{}"
							});
							if (result?.started === false) {
								accountsMsg.textContent = `打开登录窗口失败：${result?.reason ?? "未知原因"}（可改用「手动粘贴 Token」）`;
								return;
							}
							if (result?.added) accountsMsg.textContent = result.created ? "已把新账号加入账号库 —— 当前账号没有改动，点列表里的「切换」才会用它。" : "这个账号本来就在库里（凭证已更新）—— 当前账号未改动。";
							else accountsMsg.textContent = "已捕获并保存凭证。";
							await loadAccounts();
						} catch (error) {
							accountsMsg.textContent = `添加账号失败：${error?.message ?? error}`;
						} finally {
							addAccountBtn.disabled = false;
							await refresh(false).catch(() => void 0);
						}
					})();
				});
				exportBtn.addEventListener("click", () => {
					(async () => {
						exportBtn.disabled = true;
						accountsMsg.textContent = "导出中……";
						try {
							const outcome = await saveWithPicker(suggestedExportName(), async () => {
								const data = await api("/accounts/export-json", {
									method: "POST",
									body: "{}"
								});
								if (!data?.ok) throw new Error(data?.error ?? "读取备份内容失败");
								const { ok: _ok, ...backup } = data;
								return JSON.stringify(backup, null, 2);
							});
							if (outcome.kind === "saved") accountsMsg.textContent = `已保存：${outcome.name}（含明文凭证，请妥善保管）`;
							else if (outcome.kind === "cancelled") accountsMsg.textContent = "已取消导出。";
							else {
								const result = await api("/accounts/export", {
									method: "POST",
									body: "{}"
								});
								const why = outcome.kind === "unsupported" ? "当前环境不支持系统另存为" : `系统另存为失败（${outcome.reason}）`;
								accountsMsg.textContent = result?.ok ? `${why}，已改为保存到插件目录：${result.path}` : `导出失败：${result?.error ?? "未知原因"}`;
							}
						} catch (error) {
							accountsMsg.textContent = `导出失败：${error?.message ?? error}`;
						} finally {
							exportBtn.disabled = false;
						}
					})();
				});
				importBtn.addEventListener("click", () => {
					(async () => {
						importBtn.disabled = true;
						accountsMsg.textContent = "请选择备份文件……";
						try {
							const file = await pickJsonFile();
							if (!file) {
								accountsMsg.textContent = "已取消导入。";
								return;
							}
							accountsMsg.textContent = `正在读取 ${file.name}……`;
							const source = await readImportSource(file);
							if (source.kind === "unreadable") {
								accountsMsg.textContent = `读取失败：${source.name} 不是有效的 JSON 备份（${source.reason}）`;
								return;
							}
							const body = source.kind === "path" ? { path: source.path } : { payload: source.payload };
							const result = await api("/accounts/import", {
								method: "POST",
								body: JSON.stringify(body)
							});
							accountsMsg.textContent = result?.ok ? `导入完成（${source.name}）：新增 ${result.imported} / 更新 ${result.updated} / 跳过 ${result.skipped}` : `导入失败：${result?.error ?? "未知原因"}`;
							if (result?.ok) await loadAccounts();
						} catch (error) {
							accountsMsg.textContent = `导入失败：${error?.message ?? error}`;
						} finally {
							importBtn.disabled = false;
						}
					})();
				});
				const tokenCard = el("div", "dsw-card boxed");
				tokenCard.append(el("div", "dsw-cardhead", "手动粘贴 Token（可选路径）"));
				tokenCard.append(el("p", "dsw-carddesc", "外部浏览器的登录态抓不到时，用这条手动补。"));
				tokenCard.append(el("p", "dsw-hint", "在浏览器打开 chat.deepseek.com 并登录 → F12 控制台执行下面一行 → 把结果粘贴到输入框："));
				const snippet = el("code", "dsw-code", "JSON.parse(localStorage.getItem('userToken')).value");
				tokenCard.append(snippet);
				tokenCard.append(el("p", "dsw-hint", "（新版网页端 token 存在 {\"value\": …} 包装里；若上面那行报错，改成 localStorage.getItem('userToken') 直接复制整串，插件会自动解包）"));
				const tokenInput = el("textarea", "dsw-area");
				tokenInput.placeholder = "粘贴 token（包装 JSON 或裸 token 都行；可选：下一行粘贴 Cookie，格式 name=value; name2=value2）";
				tokenCard.append(tokenInput);
				const tokenActions = el("div", "dsw-row");
				tokenActions.style.marginTop = "8px";
				const tokenBtn = el("button", "dsw-btn", "保存并验证");
				tokenActions.append(tokenBtn);
				tokenCard.append(tokenActions);
				acctLibraryPane.append(tokenCard);
				const testCard = el("div", "dsw-card boxed");
				testCard.append(el("div", "dsw-cardhead", "连通性测试"));
				testCard.append(el("p", "dsw-carddesc", "验证整条链路能不能通，不消耗额度。"));
				testCard.append(el("p", "dsw-hint", "直接经适配器发一次最小请求（会消耗一点网页端额度）："));
				const testActions = el("div", "dsw-row");
				testActions.style.marginTop = "6px";
				const modelSelect = el("select", "dsw-input");
				modelSelect.style.maxWidth = "220px";
				const testBtn = el("button", "dsw-btn", "发送测试");
				testActions.append(modelSelect, testBtn);
				testCard.append(testActions);
				const testOut = el("div", "dsw-msg");
				testOut.style.display = "none";
				testCard.append(testOut);
				const modelsCard = el("div", "dsw-card boxed");
				modelsCard.append(el("div", "dsw-cardhead", "可用模型（网页免费）"));
				modelsCard.append(el("p", "dsw-carddesc", "网页端当前可用的模型；模型选择器里也能切。"));
				const modelsList = el("ul", "dsw-models");
				modelsCard.append(modelsList);
				const modelsHint = el("p", "dsw-hint", "");
				modelsCard.append(modelsHint);
				modelPane.append(modelsCard, testCard);
				let loggedIn = false;
				let electron = false;
				let windowOpen = false;
				/** 上次同步账号库的时刻（0 = 还没读过；初始化那次 refresh 之前会先读一次）。 */
				let accountsSyncedAt = 0;
				/** 上次渲染用的内容签名（见 account-sync.ts）。 */
				let accountsSignatureCache = "";
				/**
				* 最近一次 `/accounts` 载荷。
				*
				* 折叠是**纯前端状态**（不进账号库、也不该进重建签名），但切换折叠要重画列表 ——
				* 所以留一份载荷，让"折叠"能直接触发一次局部重绘，而不必多打一次 HTTP。
				*/
				let lastAccountsPayload = null;
				const COLLAPSE_KEY = "dsw-accounts-collapsed-groups";
				/** 折叠的组 key。读一次就常驻，避免每行都去碰 localStorage。 */
				const collapsedGroups = new Set((() => {
					try {
						const raw = window.localStorage.getItem(COLLAPSE_KEY);
						const parsed = raw ? JSON.parse(raw) : [];
						return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
					} catch {
						return [];
					}
				})());
				const persistCollapsedGroups = () => {
					try {
						window.localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...collapsedGroups]));
					} catch {}
				};
				let probeIntervalMs = 0;
				const renderKv = (rows) => {
					statusKv.textContent = "";
					for (const [key, value] of rows) statusKv.append(el("div", "k", key), el("div", void 0, value));
				};
				/**
				* 上下文页的状态渲染。卡片在下面才建，这里用"先声明后赋值"的方式接上 ——
				* 直接引用下面的 const 会在时序上踩 TDZ（applyStatus 早于卡片构造）。
				*/
				let renderContextStatus;
				const applyStatus = (status) => {
					loggedIn = !!status.auth?.loggedIn;
					electron = !!status.electron;
					windowOpen = !!status.loginWindowOpen;
					const cfg = status.config;
					if (cfg?.contextMode) renderContextStatus?.(String(cfg.contextMode), cfg.contextChain);
					latestLoginStatus = status;
					const verified = status.auth?.lastVerifiedAt ?? "";
					const check = status.auth?.lastCheckError;
					const verify = status.auth?.lastVerifyError;
					const failureKind = hasKnownRestriction({
						lastCheckError: check ?? void 0,
						lastVerifiedAt: verified,
						limit: status.auth?.limitUntilMs ? { untilMs: status.auth.limitUntilMs } : void 0
					}) ? "restricted" : verify && verify.at >= verified && checkErrorKind(verify.message) === "auth" ? "auth" : status.validation && !status.validation.ok ? status.validation.errorKind ?? checkErrorKind(status.validation.error) : check && check.at >= verified ? checkErrorKind(check.message) : void 0;
					const cooling = !!status.loginGuard?.cooling;
					const label = !loggedIn ? "⚪ 未登录" : failureKind === "restricted" ? "⚠️ 访问被拒" : failureKind === "auth" ? "❌ 需要重新登录" : failureKind ? "⚠️ 状态未确认" : status.auth.unverified ? "❔ 已捕获（未校验）" : "✅ 已登录";
					badge.textContent = label;
					badge.className = `dsw-badge ${failureKind === "auth" ? "err" : loggedIn && !failureKind && !status.auth.unverified ? "on" : "off"}`;
					statusHeading.textContent = cooling ? "登录冷却中" : label;
					statusSummary.className = `dsw-status-summary${failureKind === "auth" ? " err" : failureKind || cooling ? " warn" : ""}`;
					statusNext.textContent = cooling ? "请停止登录尝试，等待服务限制与冷却结束后复查。" : !loggedIn ? "尚未保存登录凭证。选择浏览器窗口登录，或展开其他登录与恢复方式。" : failureKind === "restricted" ? "服务拒绝访问，凭证已保留。已停用本页登录操作；请停止请求、等待限制解除后刷新状态，不要反复重登。" : failureKind === "auth" ? "已确认凭证失效。请到账号库点「重登」；不要把访问受限当作凭证过期。" : failureKind ? "暂时无法确认连接，未判定凭证失效。请检查网络后刷新状态，无需反复登录。" : status.auth.unverified ? "凭证已捕获，但尚未通过校验。点「刷新状态」只读检查。" : "已保存登录凭证。需要时点「刷新状态」只读复查；不会自动打开登录窗口。";
					browserBtn.classList.toggle("ghost", loggedIn);
					refreshBtn.classList.toggle("ghost", !loggedIn);
					const rows = [];
					activeLimitUntilMs = Number.isFinite(status.auth?.limitUntilMs) ? Number(status.auth?.limitUntilMs) : null;
					paintLimit();
					probeIntervalMs = Number(status.config?.probeIntervalMs ?? 0);
					renderVersion({
						current: status.config?.version,
						probeIntervalMs
					});
					renderPaths(status.paths);
					rows.push(["适配器注册", (status.registeredProviders ?? []).includes(status.provider) ? `✅ ${status.provider} 已注册到 llm` : `⚠️ 未在 llm 中找到 ${status.provider}`]);
					if (loggedIn) {
						rows.push(["账号", status.auth.display || "（未获取到账号信息）"]);
						rows.push(["捕获时间", status.auth.capturedAt ? new Date(status.auth.capturedAt).toLocaleString() : "未知"]);
						if (!status.auth.hasCookie && !status.auth.hasFingerprint) rows.push(["凭证来源", "手动粘贴 token"]);
						else rows.push(["凭证来源", "浏览器登录捕获"]);
						rows.push(["Cookie", status.auth.hasCookie ? `✅ 已捕获${status.auth.cookieLife ? ` · ${describeCookieLife(status.auth.cookieLife)}` : ""}` : "未捕获（手动 token 模式本就没有；不影响请求）"]);
						rows.push(["指纹头", status.auth.hasFingerprint ? "✅ 已捕获" : "未捕获（不影响请求）"]);
						rows.push(["token 长度", `${status.auth.tokenLength ?? 0} 字符`]);
						if (status.validation) {
							const validationLabel = status.validation.errorKind === "auth" ? "❌ 凭证失效" : status.validation.errorKind === "restricted" ? "⚠️ 服务拒绝访问（不判凭证失效）" : "⚠️ 暂未确认（不判凭证失效）";
							rows.push(["服务端校验", status.validation.ok ? "通过" : `${validationLabel}：${status.validation.error ?? "未知原因"}。${status.validation.errorKind === "auth" ? "请到账号库重新登录。" : "稍后点「刷新状态」复查，不要反复重登。"}`]);
						}
						const verifiedAt = status.auth?.lastVerifiedAt;
						const verifyError = status.auth?.lastVerifyError;
						if (check && check.at >= (verifiedAt ?? "")) rows.push(["最近校验问题", `${relTime(check.at)}：${check.message}（未判定凭证失效）`]);
						else if (verifyError) rows.push(["登录态探活", `❌ ${relTime(verifyError.at)}失败：${verifyError.message}（可能已过期，建议重新登录）`]);
						else if (verifiedAt) rows.push(["登录态探活", `✅ ${relTime(verifiedAt)}通过（后台定时校验，零额度）`]);
						const interval = status.config?.minRequestIntervalMs;
						if (interval !== void 0) rows.push(["请求节流", status.config?.allowConcurrent ? `⚠️ 允许并发 · 间隔 ${interval}ms（并发生成有账号级限制风险，不建议）` : `串行（一次只发一条）· 间隔 ${interval}ms`]);
					} else {
						const available = status.loginCapability;
						rows.push(["登录方式", available ? available.canOpenWindow ? "插件自开窗口（Electron 主进程，带指纹伪装）" : available.browser ? `用真实浏览器登录（${available.browser} + 调试协议，自动读取凭证）` : "未找到 Edge/Chrome：请用「用我的默认浏览器登录」+ 手动粘贴 token" : electron ? "可开浏览器窗口" : "请用「用我的默认浏览器登录」+ 手动粘贴 token"]);
					}
					if (status.lastLoginResult) rows.push(["最近结果", `${status.lastLoginResult.message} · ${new Date(status.lastLoginResult.at).toLocaleTimeString()}`]);
					if (status.loginWindowOpen && status.loginProgress?.captured) {
						const captured = status.loginProgress.captured;
						rows.push(["捕获进度", `token ${captured.token ? "✓" : "…"} / cookie ${captured.cookie ? "✓" : "…"} / 指纹 ${captured.fingerprint ? "✓" : "…"}`]);
					}
					if (status.loginProgress?.lastError && status.loginWindowOpen) rows.push(["窗口提示", status.loginProgress.lastError]);
					if (status.fingerprint && status.fingerprint.stripped.length > 0) rows.push(["指纹清理", `已剔除 ${status.fingerprint.stripped.length} 个 Electron 头：${status.fingerprint.stripped.join(", ")}`]);
					else if (status.loginWindowOpen) rows.push(["指纹清理", "窗口已打开（尚未命中需要清理的头）"]);
					if (status.fingerprint?.pageUa) {
						const bad = /electron/i.test(status.fingerprint.pageUa);
						rows.push(["页面看到 UA", `${bad ? "⚠️ 仍含 Electron：" : "✅ "}${status.fingerprint.pageUa}`]);
					}
					if (status.fingerprint?.pageBrands?.length) {
						const dirty = status.fingerprint.pageBrands.filter((b) => /electron|dsh/i.test(b));
						rows.push(["页面品牌", `${dirty.length ? `⚠️ ${dirty.join(", ")}` : "✅ "}${status.fingerprint.pageBrands.join(", ")}`]);
					}
					if (status.fingerprint?.pageWebdriver !== void 0) rows.push(["webdriver", status.fingerprint.pageWebdriver ? "⚠️ true（自动化痕迹）" : "✅ false"]);
					const capability = status.loginCapability;
					if (capability) {
						const mode = capability.canOpenWindow ? "可开 Electron 窗口" : capability.browser ? `无窗口 API（${capability.processType} 进程）→ 用真实浏览器` : `无窗口 API（${capability.processType} 进程）且未找到 Edge/Chrome`;
						rows.push(["宿主进程", `${capability.processType} · ${mode}`]);
					}
					renderKv(rows);
					if (capability) {
						browserBtn.textContent = capability.canOpenWindow ? "浏览器窗口登录" : capability.browser ? `用 ${capability.browser} 登录` : "浏览器窗口登录";
						browserBtn.disabled = !capability.canOpenWindow && !capability.browser;
						browserBtn.title = capability.canOpenWindow ? "插件自己开窗口（带指纹伪装）" : capability.browser ? `拉起真实的 ${capability.browser}（独立 profile）完成登录，插件通过调试协议读取登录态` : "既不能开窗口也没找到 Edge/Chrome：请用「用我的默认浏览器登录」+ 手动粘贴 Token";
					} else {
						browserBtn.disabled = !electron;
						browserBtn.textContent = windowOpen ? "登录窗口已打开" : "浏览器窗口登录";
						browserBtn.title = electron ? "" : "当前宿主无法开窗：请用「用我的默认浏览器登录」+ 手动粘贴 Token";
					}
					syncLoginAvailability();
					accountLine.textContent = "";
					if (loggedIn) {
						accountLine.append(el("div", "k", "账号"), el("div", void 0, status.auth.display || "（未获取到账号信息）"));
						accountLine.append(el("div", "k", "登录时间"), el("div", void 0, status.auth.capturedAt ? new Date(status.auth.capturedAt).toLocaleString() : "未知"));
					} else accountLine.append(el("div", "k", "状态"), el("div", void 0, "未登录（没有可退出的账号）"));
					logoutBtn.disabled = !loggedIn;
					switchBtn.disabled = !loggedIn || !electron;
					switchBtn.title = electron ? "" : "当前不是 Electron 桌面端：请先「退出当前账号」，再手动粘贴另一个账号的 token";
					if (modelSelect.options.length !== status.models.length) {
						modelSelect.textContent = "";
						for (const model of status.models) {
							const option = document.createElement("option");
							option.value = model.id;
							option.textContent = model.name;
							modelSelect.append(option);
						}
					}
					modelsList.textContent = "";
					for (const model of status.models) {
						const item = el("li");
						item.append(el("div", "name", model.name));
						const ctxLabel = model.contextWindow >= 1048576 ? `${(model.contextWindow / 1048576).toFixed(0)}M` : `${Math.round(model.contextWindow / 1024)}K`;
						item.append(el("div", "id", `${model.id} · thinking ${model.thinking ? "开" : "关"} · 上下文 ${ctxLabel} token（标称）`));
						item.append(el("div", "id", model.description));
						modelsList.append(item);
					}
					modelsHint.textContent = `两条是同一个「快速模式」的思考开关两档预设（也可在模型选择器的推理强度里切换）。图片输入直接可用（走网页端文件上传通道）。每次调用会新建并删除临时会话；prompt 字符上限 ${status.config?.maxPromptChars ?? 0}（服务端硬上限 2621440 字符，另附件 token 预算 890880 —— 后者常被误读成「上下文窗口」）。`;
				};
				const refresh = async (light = true) => {
					try {
						const status = await api(`/status${light ? "?light=1" : ""}`);
						if (disposed) return;
						applyStatus(status);
					} catch (error) {
						showMessage(`状态读取失败：${error?.message ?? error}`, "err");
					}
				};
				const gateCard = el("div", "dsw-card boxed");
				gateCard.append(el("div", "dsw-cardhead", "请求节流（防风控）"));
				gateCard.append(el("p", "dsw-carddesc", "决定会不会被账号级限流。改完即时生效并落盘，不用重启。"));
				const rangeInput = () => {
					const input = el("input", "dsw-range");
					input.type = "range";
					input.min = "0";
					input.max = "30000";
					input.step = "500";
					return input;
				};
				const concRow = el("div", "dsw-field");
				const concMain = el("div", "dsw-field-main");
				concMain.append(el("div", "dsw-field-title", "允许并发"), el("div", "dsw-field-desc", "同一账号同时发两条请求。实测双窗口并发 6 分钟内被限流 1 天，不建议开。"));
				const concLabel = el("label", "dsw-switch");
				const concInput = el("input");
				concInput.type = "checkbox";
				concInput.setAttribute("aria-label", "允许并发");
				const concTrack = el("span", "dsw-switch-track");
				concLabel.append(concInput, concTrack);
				const concCtrl = el("div", "dsw-field-ctrl");
				concCtrl.append(concLabel);
				concRow.append(concMain, concCtrl);
				gateCard.append(concRow);
				const minRow = el("div", "dsw-field wide");
				const minMain = el("div", "dsw-field-main");
				minMain.append(el("div", "dsw-field-title", "间隔下限"), el("div", "dsw-field-desc", "两次请求之间的最短等待。"));
				const minRange = rangeInput();
				minRange.setAttribute("aria-label", "间隔下限");
				const minValue = el("span", "dsw-gate-value", "—");
				const minCtrl = el("div", "dsw-field-ctrl");
				minCtrl.append(minRange, minValue);
				minRow.append(minMain, minCtrl);
				gateCard.append(minRow);
				const maxRow = el("div", "dsw-field wide");
				const maxMain = el("div", "dsw-field-main");
				maxMain.append(el("div", "dsw-field-title", "间隔上限"), el("div", "dsw-field-desc", "两次请求之间的最长等待（随机取值）"));
				const maxRange = rangeInput();
				maxRange.setAttribute("aria-label", "间隔上限");
				const maxValue = el("span", "dsw-gate-value", "—");
				const maxCtrl = el("div", "dsw-field-ctrl");
				maxCtrl.append(maxRange, maxValue);
				maxRow.append(maxMain, maxCtrl);
				gateCard.append(maxRow);
				const intervalHint = el("p", "dsw-hint", "");
				gateCard.append(intervalHint);
				const presetRow = el("div", "dsw-field wide");
				const presetMain = el("div", "dsw-field-main");
				presetMain.append(el("div", "dsw-field-title", "快捷预设"));
				const presetCtrl = el("div", "dsw-field-ctrl");
				presetRow.append(presetMain, presetCtrl);
				gateCard.append(presetRow);
				const promptRow = el("div", "dsw-field wide");
				const promptMain = el("div", "dsw-field-main");
				promptMain.append(el("div", "dsw-field-title", "prompt 上限"));
				const promptHint = el("div", "dsw-field-desc", "");
				promptMain.append(promptHint);
				const promptRange = el("input", "dsw-range");
				promptRange.type = "range";
				promptRange.setAttribute("aria-label", "prompt 字符上限");
				promptRange.title = "每次请求最多发送多少字符（含工具目录与全部历史）";
				const promptValue = el("span", "dsw-gate-value", "—");
				const promptCtrl = el("div", "dsw-field-ctrl");
				promptCtrl.append(promptRange, promptValue);
				promptRow.append(promptMain, promptCtrl);
				gateCard.append(promptRow);
				/** 字符数 → 「万字符」。界面上出现一长串 0 没人看得出差别。 */
				const fmtChars = (n) => `${Number.isFinite(n) ? (n / 1e4).toFixed(n % 1e4 === 0 ? 0 : 1) : "—"} 万字符`;
				const paintPromptCap = () => {
					const chars = Number(promptRange.value);
					promptValue.textContent = fmtChars(chars);
					const level = chars >= 12e5 ? "偏高" : chars >= 6e5 ? "中等" : "保守";
					promptHint.textContent = `每次请求最多发送 ${fmtChars(chars)}（${level}）。网页端是无状态的，每一轮都会把整段对话历史重新发一遍：上限越大，模型越不容易「忘事」，但单次消耗的 token 也越多。长任务建议调小，或拆成多个会话（新会话从零开始，单次最省）。`;
				};
				const tokenNote = el("p", "dsw-hint", "");
				tokenNote.textContent = "💡 说明：DSH 底部的 token 数目前是按字符估算的（网页端只回一个「本消息累计 token」，我们还没接进来）；「缓存命中 0%」是因为网页端不提供缓存信息、我们也就没有上报 —— 不代表真的没命中。";
				gateCard.append(tokenNote);
				promptRange.addEventListener("input", paintPromptCap);
				promptRange.addEventListener("change", () => {
					paintPromptCap();
					saveGate({ maxPromptChars: Number(promptRange.value) });
				});
				const imgRow = el("div", "dsw-field wide");
				const imgMain = el("div", "dsw-field-main");
				imgMain.append(el("div", "dsw-field-title", "图片上限"));
				const imgHint = el("div", "dsw-field-desc", "");
				imgMain.append(imgHint);
				const imgRange = el("input", "dsw-range");
				imgRange.type = "range";
				imgRange.setAttribute("aria-label", "单次请求的图片数量上限");
				imgRange.title = "一次请求最多带多少张历史图片（0 = 不限制）";
				const imgValue = el("span", "dsw-gate-value", "—");
				const imgCtrl = el("div", "dsw-field-ctrl");
				imgCtrl.append(imgRange, imgValue);
				imgRow.append(imgMain, imgCtrl);
				gateCard.append(imgRow);
				const paintImageCap = () => {
					const count = Number(imgRange.value);
					imgValue.textContent = count === 0 ? "不限制" : `${count} 张`;
					imgHint.textContent = count === 0 ? "不限制（不推荐）：历史里不同图片数超过 40 张左右后，网页端会以 code 10 拒绝整轮，且该会话此后每轮都失败。" : `一次请求最多带最近的 ${count} 张图片，更早的在本次请求里略过 —— 这是正常的长度控制，不是错误。网页端能引用的图片数上限实测在 40~52 之间，默认值留了足够余量。`;
				};
				imgRange.addEventListener("input", paintImageCap);
				imgRange.addEventListener("change", () => {
					paintImageCap();
					saveGate({ maxRefImages: Number(imgRange.value) });
				});
				const ctxRow = el("div", "dsw-field wide");
				const ctxMain = el("div", "dsw-field-main");
				ctxMain.append(el("div", "dsw-field-title", "上下文窗口"));
				const ctxHint = el("div", "dsw-field-desc", "");
				ctxMain.append(ctxHint);
				const ctxRange = el("input", "dsw-range");
				ctxRange.type = "range";
				ctxRange.min = "0";
				ctxRange.step = "1";
				ctxRange.setAttribute("aria-label", "对外声明的上下文窗口大小");
				ctxRange.title = "告诉 DSH 这个模型能装多少上下文；调小会让它更早压缩历史";
				const ctxValue = el("span", "dsw-gate-value", "—");
				const ctxCtrl = el("div", "dsw-field-ctrl");
				ctxCtrl.append(ctxRange, ctxValue);
				ctxRow.append(ctxMain, ctxCtrl);
				gateCard.append(ctxRow);
				let ctxOptions = [
					32768,
					65536,
					131072,
					262144,
					524288,
					1048576
				];
				/** token 数转人话：1M / 512K / 128K …… 与「模型」页的写法保持一致。 */
				const formatCtxWindow = (tokens) => tokens >= 1048576 ? `${(tokens / 1048576).toFixed(0)}M` : `${Math.round(tokens / 1024)}K`;
				/** 把任意值吸附到最近的档位（配置里可能是旧值或手改过的值）。 */
				const nearestCtxIndex = (value) => {
					let best = 0;
					let bestDiff = Number.POSITIVE_INFINITY;
					ctxOptions.forEach((option, index) => {
						const diff = Math.abs(option - value);
						if (diff < bestDiff) {
							bestDiff = diff;
							best = index;
						}
					});
					return best;
				};
				const currentCtxTokens = () => ctxOptions[Number(ctxRange.value)] ?? ctxOptions[ctxOptions.length - 1];
				const paintContextWindow = () => {
					const tokens = currentCtxTokens();
					ctxValue.textContent = formatCtxWindow(tokens);
					ctxHint.textContent = tokens >= 1048576 ? "当前按 DeepSeek 标称的 1M 声明 —— DSH 会认为「还装得下」，尽量不压缩历史。如果你的任务都很短，可以调小以省下每轮重发的体量。" : `声明 ${formatCtxWindow(tokens)}：DSH 会更早压缩/截断历史，每轮重发的转写因此更短。这只是「声明值」，不改模型真实能力；调小只是让 DSH 早点动手。想彻底压住单次体量，上面的「prompt 上限」也要一起调。`;
				};
				ctxRange.addEventListener("input", paintContextWindow);
				ctxRange.addEventListener("change", () => {
					paintContextWindow();
					saveGate({ contextWindow: currentCtxTokens() });
				});
				const swRow = el("div", "dsw-field wide");
				const swMain = el("div", "dsw-field-main");
				swMain.append(el("div", "dsw-field-title", "自动换号"));
				const swHint = el("div", "dsw-field-desc", "");
				swMain.append(swHint);
				const swRange = el("input", "dsw-range");
				swRange.type = "range";
				swRange.min = "0";
				swRange.max = "120";
				swRange.step = "1";
				swRange.setAttribute("aria-label", "自动切换账号的间隔（分钟），0 表示关闭");
				swRange.title = "每隔这么久换到账号库里的下一个可用账号；0 = 关闭";
				const swValue = el("span", "dsw-gate-pair-value", "—");
				const swCtrl = el("div", "dsw-field-ctrl");
				swCtrl.append(swRange, swValue);
				swRow.append(swMain, swCtrl);
				gateCard.append(swRow);
				const currentSwitchMinutes = () => Math.max(0, Math.round(Number(swRange.value) || 0));
				/** 最近一次自动换号（后端只在**自动**切号时写；手动切不记）。null = 还没有过。 */
				let lastAutoSwitchInfo = null;
				const paintAutoSwitch = () => {
					const minutes = currentSwitchMinutes();
					swValue.textContent = minutes === 0 ? "关闭" : `${minutes} 分钟`;
					const base = minutes === 0 ? "关闭时不会自动换号 —— 当前账号一直用到你手动切换为止。" : `每 ${minutes} 分钟换到账号库里的下一个可用账号（失效或正在受限的会跳过；可用的不足两个就不换）。换号会让投喂链断掉：下一轮要全量重发，历史图也要重新上传 —— 间隔越短，这个代价出现得越频繁。另外要注意：每换一次号，网页端就会多出一个新会话（旧会话是在旧账号名下的，新账号看不到它），当前窗口也会从头开始 —— 在意网页端会话数量的，把它设成「关闭」。`;
					const last = lastAutoSwitchInfo;
					const why = last?.reason === "recently-throttled" ? "，原账号刚被限流" : last?.reason === "current-unusable" ? "，原账号不可用" : "";
					swHint.textContent = last ? `${base}上次自动换号：${shortTime(last.at)}（${last.from} → ${last.to}${why}）。` : base;
				};
				swRange.addEventListener("input", paintAutoSwitch);
				swRange.addEventListener("change", () => {
					paintAutoSwitch();
					saveGate({ autoSwitchMinutes: currentSwitchMinutes() });
				});
				const serialRow = el("div", "dsw-field");
				const serialMain = el("div", "dsw-field-main");
				serialMain.append(el("div", "dsw-field-title", "允许并行调用工具"));
				const serialHint = el("div", "dsw-field-desc", "");
				serialMain.append(serialHint);
				const serialLabel = el("label", "dsw-switch");
				const serialInput = el("input");
				serialInput.type = "checkbox";
				serialInput.setAttribute("aria-label", "允许并行调用工具");
				const serialTrack = el("span", "dsw-switch-track");
				serialLabel.append(serialInput, serialTrack);
				const serialCtrl = el("div", "dsw-field-ctrl");
				serialCtrl.append(serialLabel);
				serialRow.append(serialMain, serialCtrl);
				gateCard.append(serialRow);
				const paintSerialTools = () => {
					const batched = serialInput.checked;
					serialHint.textContent = batched ? "允许并行：模型可以一次发多个工具调用（同一批最多 3 个），DSH 会并行跑它们 —— 一轮请求推进多步，任务更快。工具在 DSH 侧执行、不发 DeepSeek 请求，所以对网页端不可见。切换后的第一轮会全量重发一次。" : "默认：一次只发一个工具调用，等结果回来再决定下一步 —— 后一步能用上前一步的真实结果，逐步反应更稳。代价是每个工具各占一轮请求，任务总耗时明显变长。切换后的第一轮会全量重发一次。";
				};
				serialInput.checked = false;
				paintSerialTools();
				serialInput.addEventListener("change", () => {
					paintSerialTools();
					saveGate({ serialToolCalls: !serialInput.checked });
				});
				const cleanupRow = el("div", "dsw-field wide");
				const cleanupMain = el("div", "dsw-field-main");
				cleanupMain.append(el("div", "dsw-field-title", "会话清理"), el("div", "dsw-field-desc", "用完的网页端会话什么时候删。「立即」删得干净但链会断（下轮全量重发）；「延迟」攒够一批再删，最稳。"));
				const cleanupBtns = {};
				const cleanupCtrl = el("div", "dsw-field-ctrl");
				for (const pair of [
					["immediate", "立即"],
					["deferred", "延迟（推荐）"],
					["keep", "不删"]
				]) {
					const key = pair[0];
					const btn = el("button", "dsw-btn ghost dsw-preset", pair[1]);
					btn.addEventListener("click", () => void saveGate({ sessionCleanup: key }));
					cleanupBtns[key] = btn;
					cleanupCtrl.append(btn);
				}
				cleanupRow.append(cleanupMain, cleanupCtrl);
				gateCard.append(cleanupRow);
				const cleanupNowRow = el("div", "dsw-field wide");
				const cleanupNowMain = el("div", "dsw-field-main");
				cleanupNowMain.append(el("div", "dsw-field-title", "现在清理"));
				const cleanupNowBtn = el("button", "dsw-btn ghost", "清掉当前网页端会话");
				const cleanupNowHint = el("span", "dsw-hint", "");
				cleanupNowBtn.addEventListener("click", () => {
					cleanupNowBtn.disabled = true;
					cleanupNowHint.textContent = "清理中…";
					api("/cleanup", {
						method: "POST",
						body: "{}"
					}).then((result) => {
						const n = Number(result?.cleared ?? 0);
						cleanupNowHint.textContent = n ? `已退出 ${n} 个网页端会话，队列剩 ${result?.pending ?? 0} 个；下一轮会重新当链首（全量发一次）` : `没有在用会话；队列剩 ${result?.pending ?? 0} 个`;
					}).catch((error) => {
						cleanupNowHint.textContent = `清理失败：${error?.message ?? error}`;
					}).finally(() => {
						cleanupNowBtn.disabled = false;
					});
				});
				const cleanupNowCtrl = el("div", "dsw-field-ctrl");
				cleanupNowCtrl.append(cleanupNowBtn, cleanupNowHint);
				cleanupNowRow.append(cleanupNowMain, cleanupNowCtrl);
				gateCard.append(cleanupNowRow);
				const autoReloginRow = el("div", "dsw-field");
				const autoReloginMain = el("div", "dsw-field-main");
				autoReloginMain.append(el("div", "dsw-field-title", "到期前自动重登"), el("div", "dsw-field-desc", "后台每约 2 小时静默跑一次无头浏览器换新凭证；关掉就用上面的「一键重登」手动刷。"));
				const autoReloginLabel = el("label", "dsw-switch");
				const autoReloginInput = el("input");
				autoReloginInput.type = "checkbox";
				autoReloginInput.setAttribute("aria-label", "到期前自动重登");
				const autoReloginTrack = el("span", "dsw-switch-track");
				autoReloginLabel.append(autoReloginInput, autoReloginTrack);
				autoReloginInput.addEventListener("change", () => void saveGate({ autoRelogin: autoReloginInput.checked }));
				const autoReloginCtrl = el("div", "dsw-field-ctrl");
				autoReloginCtrl.append(autoReloginLabel);
				autoReloginRow.append(autoReloginMain, autoReloginCtrl);
				gateCard.append(autoReloginRow);
				const cleanupHint = el("p", "dsw-hint", "");
				gateCard.append(cleanupHint);
				const cleanupRanges = el("div");
				cleanupRanges.style.display = "none";
				gateCard.append(cleanupRanges);
				/** 一对「上下限」滑块：一行两个 range + 右侧合成值。拖动中只更新数字，松手才提交。 */
				const rangePair = (label, bounds, step, format, commit) => {
					const row = el("div", "dsw-field wide");
					const main = el("div", "dsw-field-main");
					main.append(el("div", "dsw-field-title", label));
					const lo = el("input", "dsw-range");
					const hi = el("input", "dsw-range");
					for (const [input, which] of [[lo, "下限"], [hi, "上限"]]) {
						input.type = "range";
						input.min = String(bounds.min);
						input.max = String(bounds.max);
						input.step = step;
						input.setAttribute("aria-label", `${label}${which}`);
						input.title = `${label}${which}`;
					}
					const value = el("span", "dsw-gate-pair-value", "—");
					const paint = () => {
						value.textContent = format(Number(lo.value), Number(hi.value));
					};
					const onInput = () => {
						if (Number(lo.value) > Number(hi.value)) {
							const swap = lo.value;
							lo.value = hi.value;
							hi.value = swap;
						}
						paint();
					};
					const onCommit = () => commit(Number(lo.value), Number(hi.value));
					lo.addEventListener("input", onInput);
					hi.addEventListener("input", onInput);
					lo.addEventListener("change", onCommit);
					hi.addEventListener("change", onCommit);
					const pair = el("div", "dsw-range-pair");
					pair.append(lo, hi);
					const ctrl = el("div", "dsw-field-ctrl");
					ctrl.append(pair, value);
					row.append(main, ctrl);
					return {
						row,
						set: (lo2, hi2) => {
							lo.value = String(lo2);
							hi.value = String(hi2);
							paint();
						}
					};
				};
				const batchPair = rangePair("攒够数量", {
					min: 1,
					max: 50
				}, "1", (lo, hi) => `${lo}~${hi} 个`, (lo, hi) => void saveGate({ cleanupBatch: {
					min: lo,
					max: hi
				} }));
				const delayPair = rangePair("最长等待", {
					min: 5,
					max: 600
				}, "5", (lo, hi) => `${lo}~${hi} 秒`, (lo, hi) => void saveGate({ cleanupDelayMs: {
					min: Math.round(lo * 1e3),
					max: Math.round(hi * 1e3)
				} }));
				const gapPair = rangePair("删除间隔", {
					min: 0,
					max: 60
				}, "0.1", (lo, hi) => hi <= 0 ? "不等待" : `${lo.toFixed(1)}~${hi.toFixed(1)} 秒`, (lo, hi) => void saveGate({ cleanupGapMs: {
					min: Math.round(lo * 1e3),
					max: Math.round(hi * 1e3)
				} }));
				cleanupRanges.append(batchPair.row, delayPair.row, gapPair.row);
				cleanupRanges.append(el("p", "dsw-hint", "上面三个都是「下限 ~ 上限」：实际取值每次在区间内随机抽 —— 攒批阈值与最长等待每轮清理重抽、删除间隔每删一个重抽。这样\"什么时候动手删\"就没有固定规律了。"));
				cleanupRanges.append(el("p", "dsw-hint", "「删除间隔」只在逐个删除时起作用：优先走一个请求批量删；若服务端不接受批量删（会自动退化为逐个删），相邻两个删除请求之间就按这个间隔停一下 —— 避免\"一下子连发几十个删除请求\"。"));
				gateCard.append(el("p", "dsw-hint", "并发默认关闭：DSH 的会话标题生成会与主回答同时发往同一账号，网页端同一账号同时只能生成一条，实测双窗口并发不到 6 分钟即触发账号级限制（1 天）。"));
				const gateMsg = el("p", "dsw-hint dsw-gate-msg", "");
				gateCard.append(gateMsg);
				gatePane.append(gateCard);
				const ledgerCard = el("div", "dsw-card boxed");
				const ledgerHead = el("div", "dsw-cardhead");
				ledgerHead.append(el("span", "name", "调用台账"));
				const ledgerBadge = el("span", "dsw-badge off", "近 24 小时");
				ledgerHead.append(ledgerBadge);
				ledgerCard.append(ledgerHead);
				ledgerCard.append(el("p", "dsw-hint", "本地记录每次调用的结果（不含任何对话内容与凭证）。用来判断节流是否真的在起作用。"));
				const ledgerKv = el("div", "dsw-kv");
				ledgerCard.append(ledgerKv);
				const ledgerSparkBox = el("div");
				ledgerCard.append(ledgerSparkBox);
				const ledgerRow = el("div", "dsw-row");
				const ledgerRefreshBtn = el("button", "dsw-btn ghost", "刷新台账");
				ledgerRow.append(ledgerRefreshBtn);
				ledgerCard.append(ledgerRow);
				const ledgerMsg = el("p", "dsw-hint dsw-gate-msg", "");
				ledgerCard.append(ledgerMsg);
				gatePane.append(ledgerCard);
				/** 24 根小柱：每小时调用量。高度按最大值归一，失败多的时段用红色。 */
				const sparkSvg = (hourly, failedHours) => {
					const values = hourly.length ? hourly : [0];
					const max = Math.max(1, ...values);
					const barW = 100 / values.length;
					let out = "<svg class=\"dsw-spark\" viewBox=\"0 0 100 100\" preserveAspectRatio=\"none\">";
					values.forEach((value, index) => {
						const height = value / max * 100;
						const cls = failedHours.has(index) ? " class=\"bad\"" : "";
						out += `<rect${cls} x="${(index * barW).toFixed(2)}" y="${(100 - height).toFixed(2)}" width="${(barW * .7).toFixed(2)}" height="${Math.max(height, value > 0 ? 3 : .6).toFixed(2)}" rx="1"></rect>`;
					});
					out += "</svg>";
					return out;
				};
				const fmtMs = (ms) => ms >= 6e4 ? `${(ms / 6e4).toFixed(1)} 分` : `${(ms / 1e3).toFixed(1)} 秒`;
				const renderLedger = (data) => {
					const calls = Number(data?.calls ?? 0);
					ledgerBadge.textContent = `近 ${data?.hours ?? 24} 小时`;
					ledgerBadge.className = `dsw-badge ${calls > 0 ? "on" : "off"}`;
					ledgerKv.textContent = "";
					ledgerSparkBox.textContent = "";
					if (calls === 0) {
						ledgerMsg.textContent = "还没有记录 —— 跑一次对话后回来看。";
						return;
					}
					const push = (key, value) => {
						ledgerKv.append(el("div", "k", key), el("div", void 0, value));
					};
					push("调用次数", `${calls}（成功 ${data.succeeded ?? 0} / 失败 ${data.failed ?? 0}）`);
					const gaps = data.gaps;
					push("相邻对话间隔", gaps ? `中位 ${fmtMs(gaps.p50)} · p90 ${fmtMs(gaps.p90)} · 最短 ${fmtMs(gaps.min)}（样本 ${gaps.samples}）` : "样本不足");
					if (gaps && gaps.min < 1500) ledgerMsg.textContent = `⚠️ 出现过 ${fmtMs(gaps.min)} 的极短间隔 —— 检查一下节流是否被关掉了。`;
					const failures = data.failures ?? {};
					push("失败分类", Object.keys(failures).length ? Object.entries(failures).map(([key, count]) => `${key} ${count}`).join(" · ") : "无");
					push("台账占用", `${data.footprint?.files ?? 0} 个文件 · ${Math.round((data.footprint?.bytes ?? 0) / 1024)} KB`);
					const byAccount = Array.isArray(data.byAccount) ? data.byAccount : [];
					if (byAccount.length > 0) {
						const nameOf = (id) => {
							const hit = (Array.isArray(lastAccountsPayload?.accounts) ? lastAccountsPayload.accounts : []).find((item) => item.id === id);
							return hit ? String(hit.label || hit.display || hit.id) : id;
						};
						push("按账号", byAccount.sort((a, b) => (Number(b?.calls) || 0) - (Number(a?.calls) || 0)).map((row) => `${nameOf(row.accountId)} ${row.calls} 次（失败 ${row.failed}）`).join(" · "));
					}
					const hourly = Array.isArray(data.hourly) ? data.hourly : [];
					const failedHours = /* @__PURE__ */ new Set();
					(Array.isArray(data.hourlyFailed) ? data.hourlyFailed : []).forEach((count, index) => {
						if (count > 0) failedHours.add(index);
					});
					ledgerSparkBox.innerHTML = sparkSvg(hourly, failedHours);
					ledgerSparkBox.append(el("p", "dsw-hint", `每小时调用量（最近 1 小时在最右，峰值 ${Math.max(0, ...hourly)} 次）`));
				};
				const loadLedger = async () => {
					try {
						renderLedger(await api("/ledger?hours=24"));
					} catch (error) {
						ledgerMsg.textContent = `台账读取失败：${error?.message ?? error}`;
					}
				};
				ledgerRefreshBtn.addEventListener("click", () => void loadLedger());
				const fmtTokens = (n) => {
					if (!Number.isFinite(n) || n <= 0) return "0";
					if (n >= 1e8) return `${(n / 1e8).toFixed(2)} 亿`;
					if (n >= 1e4) return `${(n / 1e4).toFixed(n >= 1e6 ? 0 : 1)} 万`;
					return String(Math.round(n));
				};
				const fullNum = (n) => Number.isFinite(n) ? Math.round(n).toLocaleString("zh-CN") : "0";
				const TOKEN_RANGES = [
					[1, "今天"],
					[7, "近 7 天"],
					[30, "近 30 天"],
					[0, "总计"]
				];
				let tokenDays = 30;
				const tokenRangeBar = el("div", "dsw-subtabs");
				tokenRangeBar.setAttribute("role", "tablist");
				const tokenRangeBtns = [];
				const paintTokenRange = () => {
					TOKEN_RANGES.forEach(([days], index) => {
						const on = days === tokenDays;
						tokenRangeBtns[index].classList.toggle("active", on);
						tokenRangeBtns[index].setAttribute("aria-selected", String(on));
					});
				};
				for (const [days, label] of TOKEN_RANGES) {
					const btn = el("button", "dsw-subtab", label);
					btn.type = "button";
					btn.setAttribute("role", "tab");
					btn.addEventListener("click", () => {
						if (tokenDays === days) return;
						tokenDays = days;
						paintTokenRange();
						loadUsage();
					});
					tokenRangeBtns.push(btn);
					tokenRangeBar.append(btn);
				}
				paintTokenRange();
				tokenPane.append(tokenRangeBar);
				/** 一格总览。`set` 一次给值和注释，避免三处各写一遍 textContent。 */
				const statCell = (label) => {
					const node = el("div", "dsw-stat");
					const value = el("div", "v", "—");
					const note = el("div", "n", "");
					node.append(el("div", "k", label), value, note);
					return {
						node,
						set: (next, hint) => {
							value.textContent = next;
							note.textContent = hint ?? "";
						}
					};
				};
				const sTotal = statCell("总 Token");
				const sIn = statCell("输入 Token");
				const sOut = statCell("输出 Token");
				const sCalls = statCell("调用次数");
				const tokenStats = el("div", "dsw-stats");
				tokenStats.append(sTotal.node, sIn.node, sOut.node, sCalls.node);
				tokenPane.append(tokenStats);
				const trendCard = el("div", "dsw-card boxed");
				const tokenHead = el("div", "dsw-cardhead");
				tokenHead.append(el("span", "name", "按天用量"));
				const tokenBadge = el("span", "dsw-badge off", "—");
				tokenHead.append(tokenBadge);
				trendCard.append(tokenHead);
				trendCard.append(el("p", "dsw-hint", "柱高＝当天的输入 + 输出；虚线＝当天调用次数。鼠标停在柱上可看具体数字。"));
				const legend = el("div", "dsw-legend");
				legend.innerHTML = "<span><i style=\"background:var(--accent)\"></i>输入</span><span><i style=\"background:color-mix(in srgb,var(--accent) 45%,transparent)\"></i>输出</span><span><i style=\"background:var(--fg2)\"></i>调用次数</span>";
				const trendBox = el("div");
				trendCard.append(legend, trendBox);
				tokenPane.append(trendCard);
				const rankCard = el("div", "dsw-card boxed");
				const rankHead = el("div", "dsw-cardhead");
				rankHead.append(el("span", "name", "用量分布"));
				const rankTabs = el("div", "dsw-subtabs");
				let rankKey = "account";
				const RANK_KEYS = [["account", "按账号"], ["model", "按模型"]];
				const rankBtns = [];
				const paintRankTabs = () => {
					RANK_KEYS.forEach(([key], index) => {
						const on = key === rankKey;
						rankBtns[index].classList.toggle("active", on);
						rankBtns[index].setAttribute("aria-selected", String(on));
					});
				};
				for (const [key, label] of RANK_KEYS) {
					const btn = el("button", "dsw-subtab", label);
					btn.type = "button";
					btn.setAttribute("role", "tab");
					btn.addEventListener("click", () => {
						if (rankKey === key) return;
						rankKey = key;
						paintRankTabs();
						renderRanks(rankKey === "account" ? lastUsage?.byAccount : lastUsage?.byModel, rankKey);
					});
					rankBtns.push(btn);
					rankTabs.append(btn);
				}
				paintRankTabs();
				rankHead.append(rankTabs);
				const ranks = el("div", "dsw-ranks");
				rankCard.append(rankHead, ranks);
				rankCard.append(el("p", "dsw-carddesc", "按账号或按模型看谁在消耗配额。"));
				tokenPane.append(rankCard);
				const tokenRow = el("div", "dsw-row");
				const tokenRefreshBtn = el("button", "dsw-btn ghost", "刷新");
				tokenRefreshBtn.type = "button";
				tokenRefreshBtn.addEventListener("click", () => void loadUsage());
				tokenRow.append(tokenRefreshBtn);
				tokenPane.append(tokenRow);
				const tokenMsg = el("p", "dsw-hint dsw-gate-msg", "");
				tokenPane.append(tokenMsg);
				/** 账号 id → 给人看的名字（与调用台账同一套映射，拿不到就退回 id）。 */
				const accountLabel = (id) => {
					const hit = (Array.isArray(lastAccountsPayload?.accounts) ? lastAccountsPayload.accounts : []).find((item) => item.id === id);
					return hit ? String(hit.label || hit.display || hit.id) : id;
				};
				/**
				* 按天趋势图。手写 SVG（不引图表库）。
				* 左轴是 token、右轴是调用次数 —— 两把尺子只共用画布，不共用刻度（把它们画在同一
				* 坐标系里是最常见的图表错误：量级差几百倍时折线会贴死在底部）。
				*/
				const trendSvg = (series) => {
					const W = 640;
					const H = 170;
					const padL = 46;
					const plotW = 564;
					const plotH = 142;
					const n = Math.max(1, series.length);
					const tokenOf = (d) => (Number(d?.in) || 0) + (Number(d?.out) || 0);
					const maxTok = Math.max(1, ...series.map(tokenOf));
					const maxCalls = Math.max(1, ...series.map((d) => Number(d?.calls) || 0));
					const niceMax = (value) => {
						const base = Math.pow(10, Math.floor(Math.log10(value)));
						const norm = value / base;
						return (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * base;
					};
					const top = niceMax(maxTok);
					const slot = plotW / n;
					const barW = Math.max(1.5, slot * .62);
					let out = `<svg class="dsw-trend" viewBox="0 0 ${W} ${H}" role="img" aria-label="按天用量趋势">`;
					for (const ratio of [
						0,
						.5,
						1
					]) {
						const y = 152 - plotH * ratio;
						out += `<line class="grid" x1="${padL}" y1="${y.toFixed(1)}" x2="610" y2="${y.toFixed(1)}"></line>`;
						out += `<text class="axis" x="41" y="${(y + 3).toFixed(1)}" text-anchor="end">${fmtTokens(top * ratio)}</text>`;
					}
					series.forEach((d, i) => {
						const x = padL + slot * i + (slot - barW) / 2;
						const hIn = (Number(d?.in) || 0) / top * plotH;
						const hOut = (Number(d?.out) || 0) / top * plotH;
						const yIn = 152 - hIn;
						out += `<g><title>${d?.date}：总 ${fullNum(tokenOf(d))} · 输入 ${fullNum(Number(d?.in) || 0)} / 输出 ${fullNum(Number(d?.out) || 0)} · 调用 ${Number(d?.calls) || 0} 次</title>`;
						if (hIn > 0) out += `<rect class="bar-in" x="${x.toFixed(1)}" y="${yIn.toFixed(1)}" width="${barW.toFixed(1)}" height="${hIn.toFixed(1)}" rx="1"></rect>`;
						if (hOut > 0) out += `<rect class="bar-out" x="${x.toFixed(1)}" y="${(yIn - hOut).toFixed(1)}" width="${barW.toFixed(1)}" height="${hOut.toFixed(1)}" rx="1"></rect>`;
						if (hIn + hOut <= 0 && (Number(d?.calls) || 0) > 0) out += `<rect class="bar-out" x="${x.toFixed(1)}" y="${150 .toFixed(1)}" width="${barW.toFixed(1)}" height="2" rx="0.5"></rect>`;
						out += "</g>";
					});
					const points = series.map((d, i) => {
						const x = padL + slot * i + slot / 2;
						const y = 152 - (Number(d?.calls) || 0) / maxCalls * plotH;
						return `${x.toFixed(1)},${y.toFixed(1)}`;
					}).join(" ");
					out += `<polyline class="line" points="${points}"></polyline>`;
					out += `<text class="axis" x="614" y="${13 .toFixed(1)}" text-anchor="start">${Math.round(maxCalls)}</text>`;
					out += `<text class="axis" x="614" y="${155 .toFixed(1)}" text-anchor="start">0</text>`;
					const labelStep = Math.max(1, Math.ceil(n / 6));
					series.forEach((d, i) => {
						if (i % labelStep !== 0 && i !== n - 1) return;
						const x = padL + slot * i + slot / 2;
						const parts = String(d?.date ?? "").split("-");
						out += `<text class="axis" x="${x.toFixed(1)}" y="165" text-anchor="middle">${Number(parts[1])}/${Number(parts[2])}</text>`;
					});
					out += "</svg>";
					return out;
				};
				/** 分布排行。条宽按**最大值**归一 —— 按总量归一的话只有第一名看得见，其余全是一根短刺。 */
				const renderRanks = (rows, key) => {
					ranks.textContent = "";
					const items = Array.isArray(rows) ? rows.slice(0, 8) : [];
					if (items.length === 0) {
						ranks.append(el("div", "dsw-rank empty", "这段时间还没有用量记录。"));
						return;
					}
					const total = Number(lastUsage?.totals?.total) || 0;
					const max = Math.max(1, ...items.map((row) => (Number(row?.in) || 0) + (Number(row?.out) || 0)));
					for (const row of items) {
						const value = (Number(row?.in) || 0) + (Number(row?.out) || 0);
						const name = key === "account" ? accountLabel(String(row?.key ?? "")) : String(row?.key ?? "—");
						const line = el("div", "dsw-rank");
						line.append(el("div", "rk-name", name));
						line.append(el("div", "rk-val", `${fmtTokens(value)}${total > 0 ? ` · ${(value / total * 100).toFixed(1)}%` : ""} · ${Number(row?.calls) || 0} 次`));
						const track = el("div", "rk-track");
						const fill = el("div", "rk-fill");
						fill.style.width = `${Math.max(2, value / max * 100).toFixed(1)}%`;
						track.append(fill);
						line.append(track);
						ranks.append(line);
					}
				};
				/** 最近一次 /usage 的响应（切换"按账号/按模型"时不必重新拉）。 */
				let lastUsage = null;
				const renderUsage = (data) => {
					lastUsage = data;
					const totals = data?.totals ?? {};
					const total = Number(totals.total) || 0;
					const calls = Number(totals.calls) || 0;
					const serverCalls = Number(totals.serverCalls) || 0;
					const share = (part) => total > 0 ? `占总量 ${(part / total * 100).toFixed(1)}%` : "";
					sTotal.set(fmtTokens(total), calls > 0 ? `服务端口径 ${serverCalls}/${calls} 次` : "");
					sIn.set(fmtTokens(Number(totals.in) || 0), share(Number(totals.in) || 0));
					sOut.set(fmtTokens(Number(totals.out) || 0), share(Number(totals.out) || 0));
					sCalls.set(String(calls), calls > 0 ? `成功 ${Number(totals.ok) || 0} · 失败 ${Number(totals.failed) || 0}` : "");
					tokenBadge.textContent = tokenDays === 0 ? "全部" : `近 ${tokenDays} 天`;
					tokenBadge.className = `dsw-badge ${total > 0 ? "on" : "off"}`;
					const series = Array.isArray(data?.series) ? data.series : [];
					trendBox.innerHTML = total > 0 ? trendSvg(series) : "";
					if (total <= 0) tokenMsg.textContent = calls > 0 ? `有 ${calls} 次调用，但没有可用的 token 数（失败调用或不带用量的响应不算）。` : "这段时间还没有用量记录 —— 跑一次对话后点「刷新」。";
					else tokenMsg.textContent = `数据覆盖 ${data?.coverage?.from ?? "—"} ~ ${data?.coverage?.to ?? "—"}（保留 ${data?.keepDays ?? 90} 天）。网页端只在部分响应里给出总量，拿不到时按字符估算，所以这两个数是估算值。`;
					renderRanks(rankKey === "account" ? data?.byAccount : data?.byModel, rankKey);
				};
				const loadUsage = async () => {
					try {
						renderUsage(await api(`/usage?days=${tokenDays}`));
					} catch (error) {
						tokenMsg.textContent = `用量读取失败：${error?.message ?? error}`;
					}
				};
				paneFirstShow.token = () => void loadUsage();
				const transportCard = el("div", "dsw-card boxed");
				transportCard.append(el("div", "dsw-cardhead", "传输层（指纹）"));
				transportCard.append(el("p", "dsw-carddesc", "请求从哪出去。改完下一轮生效。"));
				const transportRow = el("div", "dsw-field wide");
				const transportMain = el("div", "dsw-field-main");
				transportMain.append(el("div", "dsw-field-title", "请求从哪出去"), el("div", "dsw-field-desc", "浏览器网络栈发的请求指纹与网页端一致（推荐）；Node 直连更快但指纹对不上。"));
				const transportBtns = {};
				const transportCtrl = el("div", "dsw-field-ctrl");
				for (const pair of [["chromium", "Chrome 网络栈（推荐）"], ["node", "Node"]]) {
					const key = pair[0];
					const btn = el("button", "dsw-btn ghost dsw-preset", pair[1]);
					btn.addEventListener("click", () => void saveTransport(key));
					transportBtns[key] = btn;
					transportCtrl.append(btn);
				}
				transportRow.append(transportMain, transportCtrl);
				transportCard.append(transportRow);
				const transportHint = el("p", "dsw-hint", "");
				transportCard.append(transportHint);
				const transportProxyHint = el("p", "dsw-hint", "");
				transportCard.append(transportProxyHint);
				const testRow = el("div", "dsw-field wide");
				const testMain = el("div", "dsw-field-main");
				testMain.append(el("div", "dsw-field-title", "连通性测试"), el("div", "dsw-field-desc", "发一个最小的真实请求验证整条链路，不消耗额度。"));
				const transportTestBtn = el("button", "dsw-btn ghost", "测试传输层（零额度）");
				const testCtrl = el("div", "dsw-field-ctrl");
				testCtrl.append(transportTestBtn);
				testRow.append(testMain, testCtrl);
				transportCard.append(testRow);
				const transportTestOut = el("div", "dsw-msg", "");
				transportTestOut.style.display = "none";
				transportCard.append(transportTestOut);
				const transportMsg = createMsgNode();
				transportCard.append(transportMsg.node);
				transportPane.append(transportCard);
				const contextCard = el("div", "dsw-card boxed");
				contextCard.append(el("div", "dsw-cardhead", "上下文投喂方式"));
				contextCard.append(el("p", "dsw-carddesc", "每轮把多少历史发给服务端 —— 省 token 与稳定性的取舍。"));
				const contextRow = el("div", "dsw-field wide");
				const contextMain = el("div", "dsw-field-main");
				contextMain.append(el("div", "dsw-field-title", "每轮发什么"), el("div", "dsw-field-desc", "全量每轮重发整段历史（稳但贵）；链式只发增量（省，但服务端丢上下文时模型可能不按格式调工具）。"));
				const contextBtns = {};
				const contextCtrl = el("div", "dsw-field-ctrl");
				for (const pair of [["full", "每轮全量（默认）"], ["chained", "链式投喂（只发增量）"]]) {
					const key = pair[0];
					const btn = el("button", "dsw-btn ghost dsw-preset", pair[1]);
					btn.addEventListener("click", () => void saveContextMode(key));
					contextBtns[key] = btn;
					contextCtrl.append(btn);
				}
				contextRow.append(contextMain, contextCtrl);
				contextCard.append(contextRow);
				const contextStatus = el("p", "dsw-hint", "");
				contextCard.append(contextStatus);
				const contextHintText = el("p", "dsw-hint", "");
				contextCard.append(contextHintText);
				const freshRow = el("div", "dsw-field");
				const freshMain = el("div", "dsw-field-main");
				freshMain.append(el("div", "dsw-field-title", "重开链时换新会话"), el("div", "dsw-field-desc", "关：一个窗口始终只用一个网页端会话；开：每回合重开链都换，网页端会多出一堆（0.6.10 的老行为）。"));
				const freshLabel = el("label", "dsw-switch");
				const freshInput = el("input", "dsw-switch-input");
				freshInput.type = "checkbox";
				freshInput.setAttribute("aria-label", "重开链时换新会话");
				freshLabel.append(freshInput, el("span", "dsw-switch-track"));
				const freshCtrl = el("div", "dsw-field-ctrl");
				freshCtrl.append(freshLabel);
				freshRow.append(freshMain, freshCtrl);
				contextCard.append(freshRow);
				const freshHint = el("p", "dsw-hint", "");
				contextCard.append(freshHint);
				const paintFreshSession = () => {
					freshHint.textContent = freshInput.checked ? "开：每次重开链都新建一个网页端会话、旧的弃用 —— 上下文最干净，代价是网页端会多出会话。" : "默认关：一个窗口始终只用一个网页端会话。DSH 每轮都会刷新运行时注入，投喂链几乎每个回合都会重开 ——关掉才能保证\"聊十句也只有一个会话\"。";
				};
				freshInput.checked = false;
				paintFreshSession();
				freshInput.addEventListener("change", () => {
					paintFreshSession();
					saveGate({ freshSessionOnRestart: freshInput.checked });
				});
				const contextMsg = createMsgNode();
				contextCard.append(contextMsg.node);
				contextPane.append(contextCard);
				renderContextStatus = (rawMode, chain) => {
					const mode = rawMode === "chained" ? "chained" : "full";
					for (const key of Object.keys(contextBtns)) contextBtns[key].classList.toggle("active", key === mode);
					if (chain) contextStatus.textContent = `链式投喂正在跑：网页端会话 ${String(chain.sessionId ?? "").slice(0, 8)}，链上已发 ${chain.turns} 段，父消息 ${chain.parentId}`;
					else contextStatus.textContent = mode === "chained" ? "链式投喂：下一条消息会重新起链（当前没有可续的链，或还没开始用）" : "当前：每轮重发全量 prompt（和以前完全一致）";
				};
				const applyContextCard = (info) => {
					renderContextStatus?.(String(info?.mode ?? "full"), info?.chain);
					const hint = String(info?.hint ?? "");
					const path = String(info?.settingsPath ?? "");
					contextHintText.textContent = path ? `${hint}\n配置文件：${path}` : hint;
				};
				const saveContextMode = async (mode) => {
					contextMsg.textContent = "切换中……";
					try {
						const result = await api("/context-mode", {
							method: "POST",
							body: JSON.stringify({ mode })
						});
						if (result?.ok) {
							applyContextCard(result);
							contextMsg.textContent = `已切到${result.mode === "chained" ? "链式投喂" : "每轮全量"}，即时生效` + (result.persisted === false ? "（未能写入配置，重启后会回到上次保存的值）" : "（已写入配置，重启后仍生效）");
						} else contextMsg.textContent = `切换失败：${result?.error ?? "未知原因"}`;
					} catch (error) {
						contextMsg.textContent = `切换失败：${error?.message ?? error}`;
					}
				};
				const aboutCard = el("div", "dsw-card boxed");
				aboutCard.append(el("div", "dsw-cardhead", "版本与更新"));
				aboutCard.append(el("p", "dsw-carddesc", "当前版本、检查更新与更新日志。"));
				const versionKv = el("div", "dsw-kv");
				aboutCard.append(versionKv);
				const updateRow = el("div", "dsw-row");
				updateRow.style.marginTop = "8px";
				const updateBtn = el("button", "dsw-btn ghost", "检查更新");
				updateRow.append(updateBtn);
				aboutCard.append(updateRow);
				const updateMsg = el("p", "dsw-hint dsw-gate-msg", "");
				aboutCard.append(updateMsg);
				aboutCard.append(el("p", "dsw-hint", "插件装不了包，所以这里只做\"检查 + 给链接\"。GitHub 在国内可能连不上，检查失败是正常的。"));
				aboutPane.append(aboutCard);
				const renderVersion = (info) => {
					versionKv.textContent = "";
					versionKv.append(el("div", "k", "当前版本"), el("div", void 0, info?.current || "未知"));
					versionKv.append(el("div", "k", "登录态探活"), el("div", void 0, info?.probeIntervalMs > 0 ? `每 ${Math.round(info.probeIntervalMs / 6e4)} 分钟一次（只读、零额度）` : "已关闭"));
				};
				updateBtn.addEventListener("click", () => {
					(async () => {
						updateBtn.disabled = true;
						updateMsg.textContent = "正在检查……";
						try {
							const result = await api("/update-check", {
								method: "POST",
								body: "{}"
							});
							if (!result?.ok) {
								updateMsg.textContent = `检查失败：${result?.error ?? "未知原因"}`;
								return;
							}
							const current = result.current;
							renderVersion({
								current,
								probeIntervalMs
							});
							if (result.hasUpdate) updateMsg.textContent = `发现新版本 ${result.latest}（当前 ${current}）${result.publishedAt ? ` · ${shortTime(result.publishedAt)} 发布` : ""}${result.url ? ` · ${result.url}` : ""}`;
							else updateMsg.textContent = `已是最新版本（${current}）。`;
						} catch (error) {
							updateMsg.textContent = `检查失败：${error?.message ?? error}`;
						} finally {
							updateBtn.disabled = false;
						}
					})();
				});
				const pathsCard = el("div", "dsw-card boxed");
				pathsCard.append(el("div", "dsw-cardhead", "数据位置"));
				pathsCard.append(el("p", "dsw-carddesc", "这些文件都在本机；删掉等于清空全部状态。"));
				pathsCard.append(el("p", "dsw-hint", "插件的本地状态都在 DSH 主目录下，不进通用配置面（避免凭证混进 settings/credentials）。"));
				const pathsKv = el("div", "dsw-kv");
				pathsCard.append(pathsKv);
				pathsCard.append(el("p", "dsw-hint", "⚠️ 账号库里每个文件都是可完整登录的凭证；导出的备份同样是明文 —— 账号库卡片里的提示请当真。"));
				aboutPane.append(pathsCard);
				const renderPaths = (paths) => {
					pathsKv.textContent = "";
					const rows = [
						["账号库", paths?.accounts || "（未知）"],
						["账号索引", paths?.webLogin ? `${paths.webLogin}/accounts.json` : "（未知）"],
						["调用台账", paths?.ledger || "（未知）"],
						["导出备份", paths?.webLogin ? `${paths.webLogin}/exports/` : "（未知）"]
					];
					for (const [key, value] of rows) pathsKv.append(el("div", "k", key), el("div", "dsw-path", value));
				};
				const riskCard = el("div", "dsw-card boxed");
				riskCard.append(el("div", "dsw-cardhead", "关于「自动换号」（默认关闭）"));
				riskCard.append(el("p", "dsw-carddesc", "按时间轮换账号，把请求密度摊薄。"));
				riskCard.append(el("p", "dsw-hint", "💡 账号库支持一键手动切换；「防风控」页的「自动换号」滑块可以让它按时间轮换 —— 但默认是关闭的，因为下面这些理由仍然成立：开它是在拿「降低机器特征」换「摊薄单账号密度」。"));
				riskCard.append(el("p", "dsw-hint", "参考项目切的是「CLI 下次启动用哪个账号」——服务端看不到；而我们每次对话都实时发请求。真人不会在几分钟内换一个账号接着发消息，自动换号是极强的机器行为特征，与本插件在传输层指纹、随机间隔、会话清理上「降低机器可识别性」的努力直接冲突。⇒ 所以它默认关闭，而且判据只看时间、不看限流状态（\"一被限流就换\"更糟：同一出口 IP 上多号交替活跃，更像有组织的规避）。"));
				riskCard.append(el("p", "dsw-hint", "另外：同一服务商会把多账号关联起来（同设备 / 同 IP / 同指纹 / 相近的行为模式）。一旦被判定为同一人的多开小号，处置通常比单账号超频更重，而且可能波及全部关联账号。所以账号库的目标是「在自己的多个正常账号之间切换更省事」，不是「靠轮换把限流绕过去」。"));
				aboutPane.append(riskCard);
				const applyTransportCard = (info) => {
					if (!info) return;
					const requested = String(info.requested ?? info.effective ?? "chromium");
					const effective = String(info.effective ?? requested);
					for (const key of Object.keys(transportBtns)) transportBtns[key].classList.toggle("active", key === requested);
					const available = info.chromiumAvailable !== false || info.browserAvailable !== false;
					transportBtns.chromium.disabled = !available;
					transportBtns.chromium.title = available ? "" : "本环境找不到 Edge/Chrome，也没有 electron.net.fetch，不支持 Chrome 网络栈";
					const parts = [effective === "chromium" ? "实际生效：Chrome 网络栈" : "实际生效：Node fetch"];
					if (info.degraded) parts.push("配置要求 Chrome，但本环境找不到 Edge/Chrome 也没有 electron.net.fetch，已降级为 Node");
					if (effective === "chromium") {
						if (info.viaBrowserProxy) parts.push("通过系统 Edge/Chrome 进程代理");
						else parts.push("cipher 列表哈希与 Chrome 一致、ALPN 走 h2");
					}
					/**
					* 保活心跳：只说"那个页面还活着吗、还登着吗"。
					* 探测走本机 CDP 读页面本地值，**不发任何网络请求** —— 所以有它不等于有流量。
					*/
					const hb = info.heartbeat;
					if (hb && hb.state && hb.state !== "idle") {
						const label = hb.state === "alive" ? "保活中" : hb.state === "logged-out" ? "页面未登录（下次请求会重装）" : hb.state === "off-origin" ? "页面被导航走（已尝试带回）" : hb.state === "dead" ? "探测不到页面（下次请求会重建）" : hb.state;
						const ago = Number.isFinite(hb.at) && hb.at ? Math.max(0, Math.round((Date.now() - hb.at) / 1e3)) : null;
						parts.push(`保活心跳：${label}` + (ago === null ? "" : ` · ${ago}s 前`));
					}
					transportHint.textContent = parts.join(" · ");
					transportProxyHint.textContent = String(info.hint ?? "");
				};
				const saveTransport = async (kind) => {
					transportMsg.textContent = "切换中……";
					try {
						const result = await api("/transport", {
							method: "POST",
							body: JSON.stringify({ transport: kind })
						});
						if (result?.ok) {
							applyTransportCard(result);
							transportMsg.textContent = `已切换到 ${result.effective === "chromium" ? "Chrome 网络栈" : "Node fetch"}，即时生效` + (result.persisted === false ? "（未能写入配置，重启后会回到上次保存的值）" : "（已写入配置，重启后仍生效）");
						} else transportMsg.textContent = `切换失败：${result?.error ?? "未知原因"}`;
					} catch (error) {
						transportMsg.textContent = `切换失败：${error?.message ?? error}`;
					}
				};
				transportTestBtn.addEventListener("click", () => {
					(async () => {
						transportTestBtn.disabled = true;
						transportTestOut.style.display = "";
						transportTestOut.textContent = "正在探测（指纹 / 流式 / 鉴权）……";
						try {
							const result = await api("/diagnostics/net-fetch", {
								method: "POST",
								body: JSON.stringify({ mode: "probe" })
							});
							const lines = [];
							for (const step of result?.results ?? []) {
								const title = String(step.step ?? "");
								if (title.startsWith("①")) lines.push(`① 指纹  ja4=${step.ja4 ?? "-"}  HTTP=${step.http_version ?? "-"}`);
								else if (title.startsWith("②")) lines.push(`② 流式  ${step.ok ? "支持" : "不支持"}  分片=${step.chunks ?? 0}  abort=${step.abortedEarly ? "生效" : "未生效"}`);
								else if (title.startsWith("③")) lines.push(`③ 鉴权  HTTP ${step.status ?? "-"}  ${step.ok ? "通过" : step.error ?? "未通过"}`);
							}
							transportTestOut.textContent = lines.length ? lines.join("\n") : JSON.stringify(result);
						} catch (error) {
							transportTestOut.textContent = `探测失败：${error?.message ?? error}`;
						} finally {
							transportTestBtn.disabled = false;
						}
					})();
				});
				(async () => {
					try {
						applyTransportCard(await api("/transport"));
					} catch {
						transportMsg.textContent = "传输层设置读取失败（宿主未响应）";
					}
					try {
						applyContextCard(await api("/context-mode"));
					} catch {
						contextMsg.textContent = "上下文设置读取失败（宿主未响应）";
					}
				})();
				loadAccounts();
				loadLedger();
				refresh(true);
				/** 渲染宿主返回的节流设置（含可选档位与清理策略）。 */
				const applyGate = (g) => {
					if (!g) return;
					concInput.checked = !!g.allowConcurrent;
					const cap = String(g.maxIntervalMs ?? 3e4);
					minRange.max = cap;
					maxRange.max = cap;
					const lo = Number(g.minRequestIntervalMs ?? 2e3);
					const hi = Number(g.maxRequestIntervalMs ?? lo);
					minRange.value = String(lo);
					maxRange.value = String(hi);
					minValue.textContent = `${lo}ms`;
					maxValue.textContent = `${hi}ms`;
					intervalHint.textContent = lo === hi ? `固定间隔 ${lo}ms（上下限相等）。建议拉开成区间 —— 固定值方差≈0，是明显的「定时器特征」。` : `实际等待在 ${lo}~${hi}ms 之间随机取值（均值约 ${Math.round((lo + hi) / 2)}ms）。`;
					presetCtrl.textContent = "";
					const presets = g.presets ?? [
						{
							min: 1500,
							max: 2500
						},
						{
							min: 2e3,
							max: 4e3
						},
						{
							min: 5e3,
							max: 9e3
						}
					];
					for (const preset of presets) {
						const isDefault = preset.min === (g.defaultMinIntervalMs ?? 2e3) && preset.max === (g.defaultMaxIntervalMs ?? 4e3);
						const btn = el("button", "dsw-btn ghost dsw-preset", `${preset.min}~${preset.max}ms${isDefault ? "（推荐）" : ""}`);
						btn.addEventListener("click", () => void saveGate({
							minRequestIntervalMs: preset.min,
							maxRequestIntervalMs: preset.max
						}));
						if (isDefault && g.minRequestIntervalMs === preset.min && g.maxRequestIntervalMs === preset.max) btn.classList.add("active");
						presetCtrl.append(btn);
					}
					const capBounds = g.maxPromptCharsBounds ?? {
						min: 12e4,
						max: 15e5
					};
					promptRange.min = String(capBounds.min);
					promptRange.max = String(capBounds.max);
					promptRange.step = "20000";
					promptRange.value = String(g.maxPromptChars ?? g.maxPromptCharsDefault ?? capBounds.max);
					paintPromptCap();
					const imgBounds = g.maxRefImagesBounds ?? {
						min: 0,
						max: 100
					};
					imgRange.min = String(imgBounds.min);
					imgRange.max = String(imgBounds.max);
					imgRange.step = "1";
					imgRange.value = String(g.maxRefImages ?? g.maxRefImagesDefault ?? 24);
					paintImageCap();
					if (Array.isArray(g.contextWindowOptions) && g.contextWindowOptions.length > 0) {
						const parsedOptions = g.contextWindowOptions.map((value) => Number(value)).filter((value) => Number.isFinite(value) && value > 0);
						if (parsedOptions.length > 0) ctxOptions = parsedOptions;
					}
					ctxRange.min = "0";
					ctxRange.max = String(Math.max(0, ctxOptions.length - 1));
					ctxRange.value = String(nearestCtxIndex(Number(g.contextWindow ?? g.contextWindowDefault ?? ctxOptions[ctxOptions.length - 1])));
					paintContextWindow();
					const swBounds = g.autoSwitchBounds ?? {
						min: 0,
						max: 120
					};
					swRange.min = String(swBounds.min);
					swRange.max = String(swBounds.max);
					swRange.value = String(g.autoSwitchMinutes ?? g.autoSwitchDefault ?? 0);
					lastAutoSwitchInfo = g.lastAutoSwitch ?? null;
					paintAutoSwitch();
					serialInput.checked = g.serialToolCalls === false;
					paintSerialTools();
					autoReloginInput.checked = g.autoRelogin === true;
					freshInput.checked = g.freshSessionOnRestart === true;
					paintFreshSession();
					const mode = g.cleanup?.mode ?? "deferred";
					for (const key of Object.keys(cleanupBtns)) cleanupBtns[key].classList.toggle("active", key === mode);
					const showRanges = mode === "deferred";
					cleanupRanges.style.display = showRanges ? "" : "none";
					if (showRanges) {
						const batchRange = g.cleanup?.batchRange ?? g.cleanupDefaults?.batch;
						if (batchRange) batchPair.set(batchRange.min, batchRange.max);
						const delayRange = g.cleanup?.delayRange ?? g.cleanupDefaults?.delayMs;
						if (delayRange) delayPair.set(Math.round(delayRange.min / 1e3), Math.round(delayRange.max / 1e3));
						const gapRange = g.cleanup?.gapRange ?? g.cleanupDefaults?.gapMs;
						if (gapRange) gapPair.set(+(gapRange.min / 1e3).toFixed(1), +(gapRange.max / 1e3).toFixed(1));
					}
					cleanupHint.textContent = mode === "keep" ? "不删：请求最少，但网页端会留下临时会话记录。" : mode === "immediate" ? "立即：调用结束后 1.5 秒删掉（老行为，每轮多一个删除请求）。" : `延迟：这一轮攒够 ${g.cleanup?.batchSize ?? 8} 个、或最多等 ${Math.round((g.cleanup?.delayMs ?? 9e4) / 1e3)} 秒就集中清理，并优先用一个请求批量删 ——减少「每轮建一个立刻删一个」的机器特征。上面三个区间决定"这一轮具体攒几个 / 等多久"。`;
				};
				const saveGate = async (patch) => {
					gateMsg.textContent = "保存中……";
					try {
						const result = await api("/gate", {
							method: "POST",
							body: JSON.stringify(patch)
						});
						if (result?.ok) {
							applyGate(result);
							gateMsg.textContent = `已生效：${result.allowConcurrent ? "允许并发（不推荐）" : "串行"} · 间隔 ${result.minRequestIntervalMs}~${result.maxRequestIntervalMs}ms · 清理 ${result.sessionCleanup ?? result.cleanup?.mode ?? "-"}` + (result.cleanup?.batchRange ? `（阈值 ${result.cleanup.batchRange.min}~${result.cleanup.batchRange.max} 个 · 等待 ${Math.round((result.cleanup.delayRange?.min ?? 0) / 1e3)}~${Math.round((result.cleanup.delayRange?.max ?? 0) / 1e3)}s · ` + (result.cleanup.gapRange ? `删除间隔 ${(result.cleanup.gapRange.min / 1e3).toFixed(1)}~${(result.cleanup.gapRange.max / 1e3).toFixed(1)}s` : "删除间隔关") + "）" : "") + ` · prompt 上限 ${fmtChars(Number(result.maxPromptChars ?? 0))}` + (result.persisted === false ? ` ⚠️ ${result.warning ?? "未能写入配置"}` : "（已写入配置，重启后仍生效）");
						} else gateMsg.textContent = `保存失败：${result?.error ?? "未知原因"}`;
					} catch (error) {
						gateMsg.textContent = `保存失败：${error?.message ?? error}`;
					}
				};
				concInput.addEventListener("change", () => void saveGate({ allowConcurrent: concInput.checked }));
				minRange.addEventListener("input", () => {
					minValue.textContent = `${minRange.value}ms`;
				});
				maxRange.addEventListener("input", () => {
					maxValue.textContent = `${maxRange.value}ms`;
				});
				minRange.addEventListener("change", () => void saveGate({ minRequestIntervalMs: Number(minRange.value) }));
				maxRange.addEventListener("change", () => void saveGate({ maxRequestIntervalMs: Number(maxRange.value) }));
				(async () => {
					try {
						applyGate(await api("/gate"));
					} catch {
						gateMsg.textContent = "节流设置读取失败（宿主未响应）";
					}
				})();
				let boostUntil = 0;
				recoverBtn.addEventListener("click", () => {
					(async () => {
						recoverBtn.disabled = true;
						showMessage("正在从已登录窗口分区读取凭证……（复用上次登录态，不需要重新登录）");
						try {
							const result = await api("/login/recover", {
								method: "POST",
								body: "{}"
							});
							if (result?.ok) showMessage(`${result.verified ? "✅" : "⚠️"} ${result.message}`, result.verified ? "ok" : "");
							else showMessage(`❌ ${result?.message ?? "恢复失败"}`, "err");
						} catch (error) {
							showMessage(`恢复失败：${error?.message ?? error}`, "err");
						}
						recoverBtn.disabled = false;
						await refresh(false);
					})();
				});
				externalBtn.addEventListener("click", () => {
					(async () => {
						externalBtn.disabled = true;
						try {
							const result = await api("/login/external", {
								method: "POST",
								body: "{}"
							});
							if (result?.ok) showMessage(`已用系统默认浏览器打开 ${result.url}\n① 在浏览器里正常登录；②按 F12 → Console，粘贴下方「手动粘贴 Token」卡里的那行命令；③ 把打印出来的结果粘到那张卡的输入框 → 点「保存并验证」。`);
							else showMessage(`打开失败：${result?.message ?? "未知原因"}；请手动在浏览器访问 ${result?.url ?? "https://chat.deepseek.com"}`, "err");
						} catch (error) {
							showMessage(`打开失败：${error?.message ?? error}`, "err");
						}
						externalBtn.disabled = false;
					})();
				});
				browserBtn.addEventListener("click", () => {
					(async () => {
						browserBtn.disabled = true;
						browserBtn.dataset.busy = "1";
						showMessage("正在启动浏览器……会先清掉上次的登录状态，请在其中登录 DeepSeek（登录成功后会自动捕获，不用复制粘贴）。");
						try {
							const result = await api("/login/browser", {
								method: "POST",
								body: JSON.stringify({ fresh: true })
							});
							if (result?.mode === "browser") {
								if (result.ok) showMessage(`${result.verified ? "✅" : "⚠️"} ${result.message}${result.display ? `（${result.display}）` : ""}`, result.verified ? "ok" : "");
								else showMessage(`❌ ${result.message ?? `登录未完成（${result.reason ?? "未知"}）`}`, "err");
							} else if (!result?.started) showMessage(result?.reason === "not-electron" ? "当前宿主进程无法开 Electron 窗口，且没找到可用的 Edge/Chrome：请用「用我的默认浏览器登录」+ 手动粘贴 Token。" : `打开失败：${result?.reason ?? "未知原因"}`, "err");
							else showMessage("登录窗口已打开，正在旁路捕获登录凭证……");
						} catch (error) {
							showMessage(`打开登录窗口失败：${error?.message ?? error}`, "err");
						}
						delete browserBtn.dataset.busy;
						boostUntil = Date.now() + 3e5;
						await refresh(false);
					})();
				});
				tokenBtn.addEventListener("click", () => {
					(async () => {
						const raw = tokenInput.value.trim();
						if (!raw) {
							showMessage("请先粘贴 userToken", "err");
							return;
						}
						const [tokenLine, ...rest] = raw.split("\n");
						const token = tokenLine.trim();
						const cookie = rest.join(" ").trim();
						tokenBtn.disabled = true;
						showMessage("正在校验 token……");
						try {
							const result = await api("/login/token", {
								method: "POST",
								body: JSON.stringify({
									token,
									cookie
								})
							});
							if (result?.ok) {
								if (result.error) showMessage(`⚠️ ${result.error}`, "");
								else showMessage(`✅ ${result.display ? `账号 ${result.display} · ` : ""}token 校验通过，已保存`, "ok");
								tokenInput.value = "";
							} else showMessage(`❌ 校验失败：${result?.error ?? "未知原因"}`, "err");
						} catch (error) {
							showMessage(`保存失败：${error?.message ?? error}`, "err");
						}
						tokenBtn.disabled = false;
						await refresh(false);
					})();
				});
				/**
				* 二次确认：退出账号是不可逆操作（凭证 + 浏览器登录态都会被清），
				* 所以第一次点击只把按钮变成「确认退出？」，3 秒内再点一次才真的执行。
				* 不用 window.confirm（插件面板里被宿主拦截的风险，且样式不可控）。
				*/
				const armConfirm = (button, label, confirmLabel, run) => {
					let armed = false;
					let timer;
					const reset = () => {
						armed = false;
						if (timer !== void 0) window.clearTimeout(timer);
						button.textContent = label;
						button.classList.remove("armed");
					};
					button.textContent = label;
					button.addEventListener("click", () => {
						if (!armed) {
							armed = true;
							button.textContent = confirmLabel;
							button.classList.add("armed");
							timer = window.setTimeout(reset, 3e3);
							return;
						}
						reset();
						run();
					});
				};
				const doLogout = (thenLogin) => {
					(async () => {
						logoutBtn.disabled = true;
						switchBtn.disabled = true;
						try {
							await api("/logout", {
								method: "POST",
								body: "{}"
							});
							tokenInput.value = "";
							showMessage(thenLogin ? "已退出当前账号，正在打开登录窗口……" : "已退出当前账号：本地凭证与浏览器登录态都已清除。");
							await refresh(false);
							if (thenLogin) {
								const result = await api("/login/browser", {
									method: "POST",
									body: "{}"
								});
								if (result?.started === false) showMessage(`已退出账号；打开登录窗口失败：${result?.reason ?? "未知原因"}（可改用手动粘贴 token）`, "err");
								else {
									boostUntil = Date.now() + 18e4;
									showMessage("已退出账号，登录窗口已打开：请在窗口里登录其它账号，凭证会自动捕获。");
								}
							}
						} catch (error) {
							showMessage(`退出失败：${error?.message ?? error}`, "err");
						} finally {
							await refresh(false);
						}
					})();
				};
				armConfirm(logoutBtn, "退出当前账号", "确认退出？", () => doLogout(false));
				armConfirm(switchBtn, "退出并登录其它账号", "确认退出并换号？", () => doLogout(true));
				testBtn.addEventListener("click", () => {
					(async () => {
						testBtn.disabled = true;
						testOut.style.display = "block";
						testOut.className = "dsw-msg";
						testOut.textContent = "请求中……（首次调用要解 PoW，可能需要几秒）";
						try {
							const result = await api("/test", {
								method: "POST",
								body: JSON.stringify({ model: modelSelect.value })
							});
							if (result?.ok) {
								testOut.className = "dsw-msg ok";
								testOut.textContent = `✅ ${result.ms}ms · ${result.model}\n${result.text || "(空响应)"}${result.reasoning ? `\n\n[思考] ${result.reasoning}` : ""}`;
							} else {
								testOut.className = "dsw-msg err";
								testOut.textContent = `❌ ${result?.code ? `[${result.code}] ` : ""}${result?.error ?? "失败"}`;
							}
						} catch (error) {
							testOut.className = "dsw-msg err";
							testOut.textContent = `❌ ${error?.message ?? error}`;
						}
						testBtn.disabled = false;
					})();
				});
				refreshBtn.addEventListener("click", () => void (async () => {
					refreshBtn.disabled = true;
					refreshBtn.textContent = "校验中…";
					refreshBtn.setAttribute("aria-busy", "true");
					try {
						await refresh(false);
					} finally {
						refreshBtn.disabled = false;
						refreshBtn.textContent = "刷新状态";
						refreshBtn.removeAttribute("aria-busy");
					}
				})());
				root.append(page);
				refresh(false);
				const countdownTimer = window.setInterval(paintLimit, 3e4);
				timer = window.setInterval(() => {
					const active = windowOpen || Date.now() < boostUntil;
					if (shouldSyncAccounts(Date.now(), accountsSyncedAt, active)) syncAccounts();
					if (active) {
						refresh(true);
						return;
					}
					if (Math.random() < .15) refresh(false);
				}, 2e3);
				return () => {
					disposed = true;
					if (timer !== void 0) window.clearInterval(timer);
					window.clearInterval(countdownTimer);
				};
			}, []);
			return (0, react.createElement)("div", { ref: hostRef });
		}
		function apply(ctx) {
			ctx.effect(() => ctx.slots.inject("settings.section", () => ctx.slots.register({
				name: "settings.section",
				id: "deepseek-web-login",
				order: 46,
				label: () => "DeepSeek 网页登录"
			}, () => (0, react.createElement)(Panel))), "deepseek-web-login: settings page");
		}
		//#endregion
		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});

//# sourceMappingURL=client.js.map