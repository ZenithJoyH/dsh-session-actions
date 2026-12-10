// dsh-session-actions — browser half.
//
// Adds one row to an archived Session's "..." menu: "永久删除…". The row is
// invisible on live/normal Sessions, so the destructive action only appears
// after the user has already archived the Session.
//
// Confirmation is a real modal (not window.confirm): permanent deletion needs
// a deliberate second gesture, an explicit warning, and a visible error state
// when the Host refuses.
window.__ModuleLoader__.load({
	id: "dsh-session-actions",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const react = require("react");

		// Optional host primitive: the real menu row styling. A loader lane that
		// does not expose it still works through the plain-button fallback.
		let primitives = null;
		try {
			primitives = require("@deepseek-ai/dsh-client-ui-primitives");
		} catch (_error) {
			primitives = null;
		}

		const NS = "dshSessionActions";
		const ENDPOINT = "/plugin/session-actions/delete";

		const zh = {
			"menu.delete": "永久删除会话…",
			"menu.deleteHint": "永久删除这个会话",
			"menu.markUnread": "标为未读",
			"menu.markUnreadHint": "把这条会话标记为未读",
			"menu.markRead": "标为已读",
			"menu.markReadHint": "清除未读标记",
			"row.unread": "未读",
			"dialog.title": "永久删除会话",
			"dialog.body": "「{title}」的会话日志、消息与工具记录将被永久删除，无法恢复。",
			"dialog.bodyUntitled": "这个会话的会话日志、消息与工具记录将被永久删除，无法恢复。",
			"dialog.warning": "此操作不可撤销。请先停止运行中的会话。空闲会话若仍由本机持有，将先从侧栏移除，写锁释放后自动清理。",
			"dialog.queued": "已从侧栏移除，等待清理日志",
			"dialog.queueDetail": "DSH 仍持有这条空闲会话。写锁释放后会自动永久清理；重新打开 DSH 后也会继续，无需再次点删除。",
			"dialog.cancel": "取消",
			"dialog.confirm": "永久删除",
			"dialog.deleting": "正在删除…",
			"dialog.close": "关闭",
			"error.not-archived": "这个会话已不在归档列表中，请刷新后重试。",
			"error.active": "这个会话正在运行，停止后才能删除。",
			"error.locked": "DSH 仍持有这个会话。关闭持有它的实例，或重启 DSH 后从侧栏重试。",
			"error.busy": "删除已在进行中，请稍候。",
			"error.network": "无法连接 Host，请确认应用仍在运行后重试。",
			"error.internal": "删除失败，会话可能仍被保留。",
			"error.unavailable": "Host 的会话存储或工作区服务不可用。"
		};
		const en = {
			"menu.delete": "Delete session permanently…",
			"menu.deleteHint": "Permanently delete this session",
			"menu.markUnread": "Mark as unread",
			"menu.markUnreadHint": "Mark this session unread",
			"menu.markRead": "Mark as read",
			"menu.markReadHint": "Clear the unread mark",
			"row.unread": "Unread",
			"dialog.title": "Delete session permanently",
			"dialog.body": "The session log, messages, and tool records of “{title}” will be permanently deleted and cannot be recovered.",
			"dialog.bodyUntitled": "The session log, messages, and tool records of this session will be permanently deleted and cannot be recovered.",
			"dialog.warning": "This cannot be undone. Stop running sessions first. If this host still holds the idle session, it will be removed from the sidebar and cleaned up after release.",
			"dialog.queued": "Removed from the sidebar; log cleanup pending",
			"dialog.queueDetail": "DSH still holds this idle session. Its log will be permanently removed when the writer releases it. Cleanup also resumes when DSH starts again.",
			"dialog.cancel": "Cancel",
			"dialog.confirm": "Delete permanently",
			"dialog.deleting": "Deleting…",
			"dialog.close": "Close",
			"error.not-archived": "This session is no longer archived. Refresh and try again.",
			"error.active": "This session is running. Stop it before deleting.",
			"error.locked": "DSH still owns this session. Close its owning instance or restart DSH, then retry from the sidebar.",
			"error.busy": "A delete is already in progress. Please wait.",
			"error.network": "Cannot reach the Host. Make sure the app is still running.",
			"error.internal": "Deletion failed; the session may still exist.",
			"error.unavailable": "The Host session store or workspace service is unavailable."
		};

		// ── pending-delete store ─────────────────────────────────────────────

		let pending = null;
		let onDeleted = null;
		let sharedCtx = null;
		const listeners = new Set();

		// ── unread marks ─────────────────────────────────────────────────────
		//
		// DSH keeps "unread" only in browser memory: a Session is unread after
		// its run settles, and it clears when the Session becomes the main view.
		// That state is gone after a reload, so these marks persist in
		// localStorage and additionally mirror into the official set when it is
		// reachable, so the shipped dot/status text agree with ours.

		const UNREAD_KEY = "dsh-session-actions.unread";
		const unread = new Set();
		const unreadListeners = new Set();

		function storage() {
			try {
				return typeof localStorage === "undefined" ? null : localStorage;
			} catch (_error) {
				return null;
			}
		}

		function loadUnread() {
			const box = storage();
			if (box === null) return;
			try {
				// Migrate marks written before the plugin was renamed to
				// dsh-session-actions, then drop the old key.
				const legacyKey = "dsh-archive-delete.unread";
				let raw = box.getItem(UNREAD_KEY);
				if (raw === null) {
					const legacy = box.getItem(legacyKey);
					if (legacy !== null) {
						box.setItem(UNREAD_KEY, legacy);
						try {
							box.removeItem(legacyKey);
						} catch (_error) {}
						raw = legacy;
					}
				}
				if (raw === null) return;
				const parsed = JSON.parse(raw);
				if (!Array.isArray(parsed)) return;
				for (const id of parsed) {
					if (typeof id === "string" && id !== "") unread.add(id);
				}
			} catch (_error) {}
		}

		function saveUnread() {
			const box = storage();
			if (box === null) return;
			try {
				box.setItem(UNREAD_KEY, JSON.stringify([...unread]));
			} catch (_error) {}
		}

		function emitUnread() {
			for (const listener of [...unreadListeners]) {
				try {
					listener();
				} catch (_error) {}
			}
		}

		function subscribeUnread(listener) {
			unreadListeners.add(listener);
			return () => {
				unreadListeners.delete(listener);
			};
		}

		function isUnread(sessionId) {
			return unread.has(sessionId);
		}

		function mirrorToOfficial(ctx, sessionId, on) {
			// Best-effort agreement with the shipped indicator. Both the field and
			// publishStatus are internal to ui-session; absence is not an error.
			try {
				const uiSession = ctx === undefined ? undefined : ctx.uiSession;
				const set = uiSession === undefined ? undefined : uiSession.completionUnread;
				if (!(set instanceof Set)) return;
				if (on) set.add(sessionId);
				else set.delete(sessionId);
				if (typeof uiSession.publishStatus === "function") uiSession.publishStatus();
			} catch (_error) {}
		}

		function setUnread(ctx, sessionId, on) {
			if (on) unread.add(sessionId);
			else unread.delete(sessionId);
			saveUnread();
			emitUnread();
			mirrorToOfficial(ctx, sessionId, on);
		}

		loadUnread();

		function emit() {
			for (const listener of [...listeners]) {
				try {
					listener();
				} catch (_error) {}
			}
		}

		function subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		}

		function getPending() {
			return pending;
		}

		function openDelete(target) {
			pending = {
				sessionId: target.sessionId,
				title: typeof target.title === "string" ? target.title : "",
				phase: "confirm",
				error: null
			};
			emit();
		}

		function closeDelete() {
			if (pending === null || pending.phase === "deleting") return;
			pending = null;
			emit();
		}

		function failDelete(code) {
			if (pending === null) return;
			pending = { ...pending, phase: "confirm", error: code || "internal" };
			emit();
		}

		async function confirmDelete() {
			const target = pending;
			if (target === null || target.phase !== "confirm") return;
			pending = { ...target, phase: "deleting", error: null };
			emit();
			try {
				const response = await fetch(ENDPOINT, {
					method: "POST",
					headers: { "content-type": "application/json" },
					credentials: "same-origin",
					body: JSON.stringify({ sessionId: target.sessionId, deferIfOwned: true })
				});
				let data = null;
				try {
					data = await response.json();
				} catch (_error) {}
				if (!response.ok || data === null || data.ok !== true) {
					failDelete(data && typeof data.code === "string" ? data.code : "internal");
					return;
				}
				const deletedId = target.sessionId;
				pending = data.queued === true ? { ...target, phase: "queued", error: null } : null;
				emit();
				try {
					if (onDeleted !== null) onDeleted(deletedId);
				} catch (_error) {}
			} catch (_error) {
				failDelete("network");
			}
		}

		// ── icons ────────────────────────────────────────────────────────────

		function TrashIcon({ size = 16 }) {
			return react.createElement(
				"svg",
				{
					width: size,
					height: size,
					viewBox: "0 0 24 24",
					fill: "none",
					stroke: "currentColor",
					strokeWidth: 1.8,
					strokeLinecap: "round",
					strokeLinejoin: "round",
					"aria-hidden": "true"
				},
				react.createElement("path", { d: "M3 6h18" }),
				react.createElement("path", { d: "M8 6V4h8v2" }),
				react.createElement("path", { d: "M19 6l-1 14H6L5 6" }),
				react.createElement("path", { d: "M10 11v5M14 11v5" })
			);
		}

		// ── menu row ─────────────────────────────────────────────────────────

		function DeleteMenuItem({ sessionId, displayTitle, useSessions, useMenuOpenState, t }) {
			// Any real Session can be deleted directly; the provisional blank
			// "New Session" row has no log worth deleting.
			const blank = useSessions((state) => state.byId[sessionId]?.blank === true);
			const [, setMenuOpen] = useMenuOpenState();

			if (blank) return null;

			const label = t("menu.delete");
			const onSelect = () => {
				setMenuOpen(false);
				openDelete({ sessionId, title: displayTitle });
			};

			const MenuItemButton = primitives && primitives.MenuItemButton;
			if (typeof MenuItemButton === "function") {
				return react.createElement(
					MenuItemButton,
					{ separatorBefore: true, onSelect, title: t("menu.deleteHint") },
					react.createElement("span", { className: "dsh-ad-menu-icon" }, react.createElement(TrashIcon, { size: 14 })),
					label
				);
			}

			return react.createElement(
				"button",
				{
					type: "button",
					role: "menuitem",
					className: "dsh-ad-menu-item",
					title: t("menu.deleteHint"),
					onClick: onSelect
				},
				react.createElement("span", { className: "dsh-ad-menu-icon" }, react.createElement(TrashIcon, { size: 14 })),
				label
			);
		}

		// ── mark-unread row ─────────────────────────────────────────────────

		function UnreadMenuItem({ sessionId, useMenuOpenState, t }) {
			const [, setMenuOpen] = useMenuOpenState();
			const marked = react.useSyncExternalStore(
				subscribeUnread,
				() => isUnread(sessionId),
				() => isUnread(sessionId)
			);
			const label = marked ? t("menu.markRead") : t("menu.markUnread");
			const hint = marked ? t("menu.markReadHint") : t("menu.markUnreadHint");
			const onSelect = () => {
				setMenuOpen(false);
				setUnread(sharedCtx, sessionId, !marked);
			};

			const MenuItemButton = primitives && primitives.MenuItemButton;
			if (typeof MenuItemButton === "function") {
				return react.createElement(
					MenuItemButton,
					{ onSelect, title: hint },
					react.createElement("span", { className: "dsh-ad-menu-icon" }, react.createElement(DotIcon, { size: 14, filled: marked })),
					label
				);
			}
			return react.createElement(
				"button",
				{
					type: "button",
					role: "menuitem",
					className: "dsh-ad-menu-item dsh-ad-menu-item-neutral",
					title: hint,
					onClick: onSelect
				},
				react.createElement("span", { className: "dsh-ad-menu-icon" }, react.createElement(DotIcon, { size: 14, filled: marked })),
				label
			);
		}

		// ── row unread dot ───────────────────────────────────────────────────

		function UnreadDot({ sessionId, t }) {
			const marked = react.useSyncExternalStore(
				subscribeUnread,
				() => isUnread(sessionId),
				() => isUnread(sessionId)
			);
			if (!marked) return null;
			return react.createElement(
				"span",
				{
					className: "dsh-ad-unread-dot",
					"data-dsh-unread": "true",
					title: t("row.unread"),
					"aria-label": t("row.unread")
				}
			);
		}

		function DotIcon({ size = 16, filled = false }) {
			return react.createElement(
				"svg",
				{
					width: size,
					height: size,
					viewBox: "0 0 24 24",
					fill: filled ? "currentColor" : "none",
					stroke: "currentColor",
					strokeWidth: 1.8,
					"aria-hidden": "true"
				},
				react.createElement("circle", { cx: 12, cy: 12, r: filled ? 6 : 7 })
			);
		}

		// ── confirmation modal ───────────────────────────────────────────────

		function DeleteDialog({ t }) {
			const state = react.useSyncExternalStore(subscribe, getPending, getPending);
			const confirmRef = react.useRef(null);

			react.useEffect(() => {
				if (state === null) return undefined;
				const onKeyDown = (event) => {
					if (event.key === "Escape") {
						event.preventDefault();
						closeDelete();
					}
				};
				document.addEventListener("keydown", onKeyDown, true);
				return () => document.removeEventListener("keydown", onKeyDown, true);
			}, [state !== null]);

			react.useEffect(() => {
				if (state !== null && state.phase === "confirm" && confirmRef.current !== null) {
					confirmRef.current.focus();
				}
			}, [state !== null, state && state.phase, state && state.error]);

			if (state === null) return null;

			const title = state.title.trim();
			const body = title === "" ? t("dialog.bodyUntitled") : t("dialog.body", { title });
			const busy = state.phase === "deleting";
			const queued = state.phase === "queued";
			const errorText = state.error === null ? null : t("error." + state.error);

			return react.createElement(
				"div",
				{
					className: "dsh-ad-backdrop",
					"data-dsh-session-actions-dialog": true,
					onMouseDown: (event) => {
						if (event.target === event.currentTarget) closeDelete();
					}
				},
				react.createElement(
					"div",
					{
						className: "dsh-ad-dialog",
						role: "dialog",
						"aria-modal": "true",
						"aria-labelledby": "dsh-ad-dialog-title",
						"aria-describedby": "dsh-ad-dialog-body"
					},
					react.createElement(
						"div",
						{ className: "dsh-ad-dialog-head" },
						react.createElement("span", { className: "dsh-ad-dialog-icon" }, react.createElement(TrashIcon, { size: 18 })),
						react.createElement("h2", { id: "dsh-ad-dialog-title", className: "dsh-ad-dialog-title" }, t(queued ? "dialog.queued" : "dialog.title")),
						react.createElement(
							"button",
							{
								type: "button",
								className: "dsh-ad-close",
								"aria-label": t("dialog.close"),
								disabled: busy,
								onClick: closeDelete
							},
							"×"
						)
					),
					react.createElement("p", { id: "dsh-ad-dialog-body", className: "dsh-ad-dialog-body" }, queued ? t("dialog.queueDetail") : body),
					!queued && react.createElement("p", { className: "dsh-ad-dialog-warning" }, t("dialog.warning")),
					errorText === null ? null : react.createElement("p", { className: "dsh-ad-dialog-error", role: "alert" }, errorText),
					react.createElement(
						"div",
						{ className: "dsh-ad-dialog-actions" },
						react.createElement(
							"button",
							{ type: "button", className: "dsh-ad-btn", disabled: busy, onClick: closeDelete },
							t(queued ? "dialog.close" : "dialog.cancel")
						),
						!queued && react.createElement(
							"button",
							{
								ref: confirmRef,
								type: "button",
								className: "dsh-ad-btn dsh-ad-btn-danger",
								disabled: busy,
								onClick: confirmDelete
							},
							busy ? t("dialog.deleting") : t("dialog.confirm")
						)
					)
				)
			);
		}

		// ── styles ───────────────────────────────────────────────────────────

		const CSS = [
			".dsh-ad-menu-item{display:flex;align-items:center;gap:8px;box-sizing:border-box;width:100%;border:none;border-top:.5px solid var(--dsw-alias-border-l1);background:0 0;color:var(--dsw-alias-state-error-primary,#d33);cursor:pointer;font:inherit;font-size:13px;line-height:20px;text-align:left;padding:7px 10px;border-radius:0 0 var(--dsw-radius-sm,6px) var(--dsw-radius-sm,6px)}",
			".dsh-ad-menu-item:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}",
			".dsh-ad-menu-item-neutral{color:var(--dsw-alias-label-primary);border-top:none}",
			".dsh-ad-unread-dot{display:inline-block;width:7px;height:7px;flex:0 0 auto;border-radius:50%;background:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe))}",
			".dsh-ad-menu-icon{display:inline-flex;align-items:center;color:currentColor}",
			".dsh-ad-backdrop{position:fixed;inset:0;z-index:2000;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(0,0,0,.36);pointer-events:auto}",
			".dsh-ad-dialog{box-sizing:border-box;width:min(440px,100%);border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg,14px);background:var(--dsw-alias-bg-overlay,#fff);box-shadow:var(--dsw-elevation-panel,0 12px 40px rgba(0,0,0,.26));padding:18px 18px 16px;color:var(--dsw-alias-label-primary)}",
			".dsh-ad-dialog-head{display:flex;align-items:center;gap:9px}",
			".dsh-ad-dialog-icon{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;flex:0 0 auto;border-radius:8px;color:var(--dsw-alias-state-error-primary,#d33);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d33) 12%,transparent)}",
			".dsh-ad-dialog-title{margin:0;font-size:15px;line-height:22px;font-weight:600;flex:1 1 auto}",
			".dsh-ad-close{display:grid;place-items:center;width:26px;height:26px;border:none;border-radius:6px;background:0 0;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:18px;line-height:1;padding:0}",
			".dsh-ad-close:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06));color:var(--dsw-alias-label-primary)}",
			".dsh-ad-dialog-body{margin:12px 0 0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",
			".dsh-ad-dialog-warning{margin:8px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-warn-primary,#a60)}",
			".dsh-ad-dialog-error{margin:10px 0 0;padding:7px 9px;border-radius:7px;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary,#d33);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d33) 10%,transparent)}",
			".dsh-ad-dialog-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:18px}",
			".dsh-ad-btn{min-width:72px;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary);cursor:pointer;font:inherit;font-size:13px;line-height:18px;padding:7px 14px}",
			".dsh-ad-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}",
			".dsh-ad-btn:disabled{opacity:.55;cursor:default}",
			".dsh-ad-btn-danger{border-color:transparent;background:var(--dsw-alias-state-error-primary,#d33);color:#fff}",
			".dsh-ad-btn-danger:hover:not(:disabled){filter:brightness(.94);background:var(--dsw-alias-state-error-primary,#d33)}"
		].join("\n");

		function installStyles() {
			if (typeof document === "undefined") return;
			if (document.querySelector('style[data-plugin-css="dsh-session-actions/dialog.css"]') !== null) return;
			const tag = document.createElement("style");
			tag.dataset.plugin = "dsh-session-actions";
			tag.dataset.pluginCss = "dsh-session-actions/dialog.css";
			tag.textContent = CSS;
			document.head.appendChild(tag);
		}

		// ── post-delete client cleanup ───────────────────────────────────────
		//
		// Deleting a Session is not a normal Session event, so the official
		// controller never receives its "removed" notification and keeps both
		// the sidebar summary and the main-view reference. Apply the same effect
		// the remote removal would have, then leave the deleted conversation.

		function cleanupDeletedSession(ctx, sessionId) {
			const sessions = ctx.sessions;
			const manager = sessions === undefined ? undefined : sessions.manager;
			let wasCurrent = false;
			try {
				const list = sessions.list.getSnapshot();
				wasCurrent = (list.byId[sessionId]?.retainedBy?.mainView ?? 0) > 0;
			} catch (_error) {}

			try {
				if (manager !== undefined && typeof manager.handleSessionRemoved === "function") {
					manager.handleSessionRemoved(sessionId);
				} else if (manager !== undefined && typeof manager.refreshList === "function") {
					manager.refreshList();
				}
			} catch (_error) {}

			if (wasCurrent) {
				try {
					ctx.uiWorkspace.startSession();
				} catch (_error) {}
			}
		}

		// ── unread reconciliation ────────────────────────────────────────────
		//
		// A mark clears when its Session becomes the main view — the same rule
		// the shipped indicator applies. Only a false→true transition clears, so
		// marking the already-open Session does not instantly undo itself.
		// Marks for Sessions that no longer exist are dropped.

		function isMainSession(sessions, sessionId) {
			try {
				const list = sessions.list.getSnapshot();
				return (list.byId[sessionId]?.retainedBy?.mainView ?? 0) > 0;
			} catch (_error) {
				return false;
			}
		}

		function installUnreadReconciler(ctx) {
			const sessions = ctx.sessions;
			if (sessions === undefined || sessions.list === undefined) return;
			const wasMain = new Map();
			ctx.effect(() => {
				const reconcile = () => {
					const present = (() => {
						try {
							return new Set(Object.keys(sessions.list.getSnapshot().byId));
						} catch (_error) {
							return null;
						}
					})();
					let changed = false;
					for (const sessionId of [...unread]) {
						if (present !== null && !present.has(sessionId)) {
							unread.delete(sessionId);
							changed = true;
							wasMain.delete(sessionId);
							continue;
						}
						const nowMain = isMainSession(sessions, sessionId);
						const before = wasMain.get(sessionId);
						wasMain.set(sessionId, nowMain);
						if (nowMain && before === false) {
							unread.delete(sessionId);
							changed = true;
						}
					}
					if (changed) {
						saveUnread();
						emitUnread();
					}
				};
				reconcile();
				return sessions.list.subscribe(reconcile);
			}, "dsh-session-actions: unread reconciler");
		}

		// ── plugin body ──────────────────────────────────────────────────────

		const inject = ["slots", "locale", "sessions", "uiWorkspace"];

		function apply(ctx) {
			sharedCtx = ctx;
			onDeleted = (sessionId) => {
				setUnread(ctx, sessionId, false);
				cleanupDeletedSession(ctx, sessionId);
			};
			installUnreadReconciler(ctx);
			installStyles();
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "dsh-session-actions: dictionaries");

			ctx.slots.inject("sidebar.workspaces.session.menu.item", () => {
				const dispose = ctx.slots.register(
					{
						name: "sidebar.workspaces.session.menu.item",
						id: "session-actions",
						order: 500,
						locale: NS
					},
					DeleteMenuItem
				);
				return () => dispose();
			});

			ctx.slots.inject("sidebar.workspaces.session.menu.item", () => {
				const dispose = ctx.slots.register(
					{
						name: "sidebar.workspaces.session.menu.item",
						id: "session-actions-unread",
						order: 480,
						locale: NS
					},
					UnreadMenuItem
				);
				return () => dispose();
			});

			ctx.slots.inject("sidebar.session.row.trailing", () => {
				const dispose = ctx.slots.register(
					{
						name: "sidebar.session.row.trailing",
						id: "session-actions-unread-dot",
						order: 5,
						locale: NS
					},
					UnreadDot
				);
				return () => dispose();
			});

			ctx.slots.inject("shell.overlay", () => {
				const dispose = ctx.slots.register(
					{
						name: "shell.overlay",
						id: "session-actions-dialog",
						order: 900,
						locale: NS
					},
					DeleteDialog
				);
				return () => dispose();
			});
		}

		exports.apply = apply;
		exports.inject = inject;
		exports.__test = {
			cleanupDeletedSession,
			installUnreadReconciler,
			isUnread,
			setUnread,
			closeDelete,
			confirmDelete,
			getPending,
			openDelete,
			subscribe
		};
		return module.exports;
	}
});
