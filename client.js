/**
 * Browser half of the Model Monitor bundle.
 *
 * Renders one dock group beside the built-in activity/usage stats:
 *  - a fixed-width status pill (Off / Loading / Online / Error, plus an
 *    asleep badge),
 *  - one compact toggle button whose behavior depends on the status
 *    (start when off, stop-with-confirm otherwise),
 *  - a gear button (settings popover) shown when the model is off or no
 *    launch command is configured,
 *  - a compact metrics strip (GPU / VRAM / temperature / RAM) that opens
 *    the full "Model Monitor" tab in the right sidebar.
 *
 * In the new-chat (hero) view the session-scoped composer dock is not
 * mounted, so the same status pill and toggle button also render as a
 * floating pill in the bottom-right corner through the root-scope, additive
 * shell.overlay slot; it hides again while a conversation is open.
 *
 * The full monitor (GPU, system, model & context cards
 * with SVG sparklines) lives in a custom right-sidebar tab registered
 * through ctx.sidebarRightTabs; without that service it falls back to a
 * floating panel portaled into document.body.
 *
 * A "Model Monitor" section on the DSH settings page edits the configuration
 * (launch command, args, health URL, detection port, stop names/command,
 * poll interval, and GPU metrics) through the /model-monitor/config
 * route (persisted as JSON on the host); the same form is available from the
 * dock gear. No host settings service is required.
 *
 * Plain JS (no JSX, no build step); React comes from the frozen module
 * table. All host communication goes through same-origin relative routes
 * registered by the host half (/model-monitor/*). Every visible string
 * goes through the locale service with an English fallback.
 *
 * @module @local/model-monitor (client)
 */
window.__ModuleLoader__.load({
	id: "@local/model-monitor",
	factory(require) {
		const React = require("react");
		const h = React.createElement;
		const { useEffect, useLayoutEffect, useMemo, useRef, useState } = React;
		let createPortal = null;
		try {
			const ReactDOM = require("react-dom");
			if (typeof ReactDOM?.createPortal === "function") createPortal = ReactDOM.createPortal;
		} catch {
			/* react-dom not in the module table */
		}
		if (typeof React.createPortal === "function") createPortal = React.createPortal;

		const NS = "model-monitor";
		const ENTRY = "model-monitor";
		const DOCK_SLOT = "conversation.composer.dock";
		const OVERLAY_SLOT = "shell.overlay";
		const TAB_KIND = "model-monitor";
		const TOAST_MS = 3500;

		/** English UI strings; every visible label goes through `t()`. */
		const en = {
			nav: "Model Monitor",
			"status.off": "Off",
			"status.loading": "Loading…",
			"status.online": "Online",
			"status.error": "Error",
			"status.asleep": "asleep",
			"action.start": "Start",
			"action.stop": "Stop",
			"action.startHint": "Start the model",
			"action.stopHint": "Stop the model",
			"action.openBrowserHint": "Open the model monitoring UI in a browser",
			"action.openBrowserHintDisabled": "Set a health URL or detection port in settings to enable the browser link",
			"action.configureHint": "Configure the model to start it",
			"action.close": "Close",
			"action.stopConfirmTitle": "Stop the model?",
			"action.stopConfirmBody": "This terminates the running model process and frees its GPU memory.",
			"action.cancel": "Cancel",
			"action.noCommand": "No launch command is configured. Open settings to set one.",
			"action.started": "Model start requested.",
			"action.stopped": "Model stop requested.",
			"action.failed": "Action failed",
			"monitor.title": "Model Monitor",
			"monitor.openMonitor": "Open model monitor",
			"monitor.gpu": "GPU",
			"monitor.gpuDisabled": "GPU metrics unavailable",
			"monitor.system": "System",
			"monitor.modelContext": "Model & context",
			"monitor.utilization": "Utilization",
			"monitor.temperature": "Temperature",
			"monitor.memory": "Memory",
			"monitor.power": "Power",
			"monitor.fan": "Fan",
			"monitor.pstate": "Perf state",
			"monitor.clock": "Clock",
			"monitor.cpu": "CPU",
			"monitor.ram": "RAM",
			"monitor.context": "Context",
			"monitor.tokens": "tokens",
			"monitor.throughput": "Throughput",
			"monitor.state": "State",
			"monitor.queue": "Queue",
			"monitor.lastReq": "last req",
			"monitor.decode": "Decode",
			"monitor.prompt": "Prompt",
			"monitor.speed": "Speed",
			"monitor.prefill": "Prefill",
			"monitor.lastPromptTimedCached": "last prompt {tokens} tok in {seconds} s · {pct}% cached",
			"monitor.lastPromptTimed": "last prompt {tokens} tok in {seconds} s",
			"monitor.lastPromptCached": "last prompt {tokens} tok · {pct}% cached",
			"monitor.lastPromptPlain": "last prompt {tokens} tok",
			"monitor.experts": "Experts",
			"monitor.expertsCells": "cells",
			"monitor.expertsVram": "VRAM",
			"monitor.expertsPeer": "peer",
			"monitor.expertsCpu": "CPU",
			"monitor.expertsSsd": "SSD",
			"monitor.off": "Model is off",
			"monitor.offHint": "Start the model to see live model metrics.",
			"monitor.transportError": "Cannot reach the monitor host.",
			"monitor.retry": "Retry",
			"monitor.notReported": "not reported",
			"settings.title": "Model Monitor",
			"settings.launch": "Launch",
			"settings.command": "Command",
			"settings.commandHint": "Executable or script that starts the model (for example an .exe or a .ps1 script).",
			"settings.args": "Arguments",
			"settings.argsHint": "One argument per line.",
			"settings.workingDir": "Working directory",
			"settings.detection": "Detection",
			"settings.healthUrl": "Health URL",
			"settings.healthUrlHint": "URL polled for readiness, e.g. http://127.0.0.1:8080/health. Optional.",
			"settings.detectPort": "Detection port",
			"settings.detectPortHint": "Port checked for a listening server; 0 disables the check.",
			"settings.stop": "Stop",
			"settings.processNames": "Process names",
			"settings.processNamesHint": "Comma-separated process names to stop, without .exe.",
			"settings.stopCommand": "Extra stop command",
			"settings.stopCommandHint": "Optional PowerShell command run during stop.",
			"settings.behaviour": "Behaviour",
			"settings.pollSeconds": "Poll interval (seconds)",
			"settings.gpuMetrics": "Collect GPU metrics",
			"settings.save": "Save",
			"settings.saving": "Saving…",
			"settings.saved": "Settings saved.",
			"settings.saveFailed": "Save failed",
		};

		/** Bound to the client locale service in apply(); falls back to `en` (flat dotted keys). */
		let t = (key) => en[key] ?? key;

		/** Same as t() but interpolates {name} placeholders from params. */
		function tf(key, params) {
			return t(key).replace(/\{(\w+)\}/g, (whole, name) => (params && params[name] !== undefined ? String(params[name]) : whole));
		}

		// ---------------- formatters ----------------

		function fmtMiB(mib) {
			if (typeof mib !== "number" || !Number.isFinite(mib)) return "—";
			if (mib >= 1024) return `${(mib / 1024).toFixed(1)} GiB`;
			return `${Math.round(mib)} MiB`;
		}

		function fmtGiB(bytes) {
			if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "—";
			return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GiB`;
		}

		function fmtTokens(count) {
			if (typeof count !== "number" || !Number.isFinite(count) || count <= 0) return "0";
			if (count >= 1048576) return `${(count / 1048576).toFixed(1)}M`;
			if (count >= 1024) return `${(count / 1024).toFixed(1)}K`;
			return String(count);
		}

		function fmtPct(value) {
			return typeof value === "number" && Number.isFinite(value) ? `${Math.round(value)}%` : "—";
		}

		function fmtDeg(value) {
			return typeof value === "number" && Number.isFinite(value) ? `${value.toFixed(0)}°C` : "—";
		}

		function fmtWatt(value) {
			return typeof value === "number" && Number.isFinite(value) ? `${value.toFixed(0)} W` : "—";
		}

		// ---------------- external store ----------------

		const store = {
			status: { phase: "off", starting: false, asleep: false, error: null, progress: [], configured: { launch: false, health: false, port: false } },
			metrics: null,
			history: [],
			transport: true,
			config: { value: null, revision: 0, writable: false },
			busy: false,
			toast: null,
			popover: null, // null | { kind: "stop" } | { kind: "settings" }
			fallbackOpen: false,
		};
		const listeners = new Set();

		function emit() {
			for (const listener of [...listeners]) listener();
		}

		function subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		}

		function useStore() {
			const [, setTick] = useState(0);
			useEffect(() => subscribe(() => setTick((n) => n + 1)), []);
			return store;
		}

		let toastTimer = null;
		function showToast(text, kind = "ok", anchor = null) {
			// Never show an empty/blank toast (e.g. a successful action with no message).
			if (typeof text !== "string" || text.trim() === "") return;
			store.toast = { text, kind, anchor };
			if (toastTimer !== null) clearTimeout(toastTimer);
			toastTimer = setTimeout(() => {
				store.toast = null;
				emit();
			}, TOAST_MS);
			emit();
		}

		// ---------------- transport ----------------

		async function fetchJson(url, options) {
			const response = await fetch(url, options);
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			return response.json();
		}

		async function pollStatus() {
			try {
				store.status = await fetchJson("/model-monitor/status");
				store.transport = true;
			} catch {
				store.transport = false;
			}
			emit();
		}

		async function pollMetrics() {
			try {
				const [metrics, history] = await Promise.all([fetchJson("/model-monitor/metrics"), fetchJson("/model-monitor/history")]);
				store.metrics = metrics;
				store.history = Array.isArray(history?.points) ? history.points : [];
				store.transport = true;
			} catch {
				store.transport = false;
			}
			emit();
		}

		async function performAction(action, anchor) {
			if (store.busy) return;
			store.busy = true;
			store.popover = null;
			// Anchor result toasts to the button that triggered the action; when the
			// caller does not pass one (e.g. the stop dialog), reuse the anchor of
			// the popover that is about to close.
			const toastAnchor = anchor ?? store.popoverAnchor ?? null;
			emit();
			try {
				const result = await fetchJson("/model-monitor/action", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ action }),
				});
				showToast(result.message ?? "", result.ok ? "ok" : "error", toastAnchor);
				if (!result.ok && action === "start" && !store.status.configured?.launch) {
					store.popover = { kind: "settings" };
					store.popoverAnchor = toastAnchor;
				}
			} catch {
				showToast(t("action.failed"), "error", toastAnchor);
			}
			store.busy = false;
			emit();
			void pollStatus();
		}

		// ---------------- configuration binding ----------------

		/**
		 * Configuration lives in a JSON file on the host (see index.js) and is
		 * read/written through the /model-monitor/config route. No host
		 * settings service is required, which keeps the plugin portable.
		 */
		async function fetchConfig() {
			try {
				const data = await fetchJson("/model-monitor/config");
				store.config = { value: data?.config ?? null, revision: 0, writable: true };
			} catch {
				/* keep the previous snapshot; the transport banner covers outages */
			}
			emit();
		}

		function bindConfig() {
			void fetchConfig();
		}

		function configValue(key, fallback) {
			const value = store.config.value?.[key];
			return value ?? fallback;
		}

		async function saveConfig(draft) {
			try {
				const result = await fetchJson("/model-monitor/config", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ config: draft }),
				});
				if (result.ok === false) {
					showToast(result.message ?? t("settings.saveFailed"), "error");
					await fetchConfig();
					return false;
				}
				showToast(t("settings.saved"), "ok");
				await fetchConfig();
				return true;
			} catch {
				showToast(t("settings.saveFailed"), "error");
				return false;
			}
		}

		// ---------------- icons ----------------

		function PowerIcon(props) {
			return h(
				"svg",
				{ viewBox: "0 0 24 24", width: props.size ?? 14, height: props.size ?? 14, fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
				h("path", { d: "M12 3v8" }),
				h("path", { d: "M6.3 6.3a8 8 0 1 0 11.4 0" }),
			);
		}

		function GearIcon(props) {
			return h(
				"svg",
				{ viewBox: "0 0 24 24", width: props.size ?? 14, height: props.size ?? 14, fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
				h("circle", { cx: 12, cy: 12, r: 3 }),
				h("path", { d: "M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.55-1 1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34h.09a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55h.09a1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v.09a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.55 1z" }),
			);
		}

		function ChipIcon(props) {
			return h(
				"svg",
				{ viewBox: "0 0 24 24", width: props.size ?? 16, height: props.size ?? 16, fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
				h("rect", { x: 4, y: 4, width: 16, height: 16, rx: 2 }),
				h("rect", { x: 9, y: 9, width: 6, height: 6, rx: 1 }),
				h("path", { d: "M9 1v3M15 1v3M9 20v3M15 20v3M1 9h3M1 15h3M20 9h3M20 15h3" }),
			);
		}

		function ExternalIcon(props) {
			return h(
				"svg",
				{ viewBox: "0 0 24 24", width: props.size ?? 14, height: props.size ?? 14, fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
				h("path", { d: "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" }),
				h("path", { d: "M15 3h6v6" }),
				h("path", { d: "M10 14 21 3" }),
			);
		}

		// ---------------- small building blocks ----------------

		function Bar({ used, total, color }) {
			const pct = total > 0 ? Math.min(100, (used / total) * 100) : 0;
			return h(
				"div",
				{ className: "mm-bar" },
				h("div", { className: "mm-bar-fill", style: { width: `${pct}%`, background: color } }),
			);
		}

		// fluid=true stretches the SVG to its flex parent (height:100%) — used
		// by the speed card so the graph fills the available space. Fixed-height
		// callers (GpuCard, SystemCard) are unaffected.
		function Sparkline({ values, color, height = 30, fluid = false }) {
			const points = useMemo(() => {
				const clean = values.filter((v) => typeof v === "number" && Number.isFinite(v));
				if (clean.length < 2) return null;
				const min = Math.min(...clean);
				const max = Math.max(...clean);
				const range = max - min || 1;
				const step = 100 / (values.length - 1);
				const coords = [];
				values.forEach((value, index) => {
					if (typeof value !== "number" || !Number.isFinite(value)) return;
					const x = index * step;
					const y = height - 2 - ((value - min) / range) * (height - 4);
					coords.push(`${x.toFixed(2)},${y.toFixed(2)}`);
				});
				return coords.length >= 2 ? coords.join(" ") : null;
			}, [values, height]);
			if (points === null) {
				return fluid
					? h("div", { className: "mm-spark-empty mm-spark-fluid", style: { height: "100%" } }, "—")
					: h("div", { className: "mm-spark-empty", style: { height } }, "—");
			}
			return h(
				"svg",
				{
					className: fluid ? "mm-spark mm-spark-fluid" : "mm-spark",
					viewBox: `0 0 100 ${height}`,
					preserveAspectRatio: "none",
					style: fluid ? { height: "100%" } : { height },
				},
				h("polyline", { points, fill: "none", stroke: color, strokeWidth: 1.5, vectorEffect: "non-scaling-stroke" }),
			);
		}

		function Stat({ label, value, accent }) {
			return h(
				"div",
				{ className: "mm-stat" },
				h("div", { className: "mm-stat-value", style: accent ? { color: accent } : undefined }, value),
				h("div", { className: "mm-stat-label" }, label),
			);
		}

		function Card({ title, children, className }) {
			return h(
				"section",
				{ className: className !== undefined && className !== "" ? `mm-card ${className}` : "mm-card" },
				h("header", { className: "mm-card-title" }, title),
				children,
			);
		}

		function statusKey(phase) {
			if (phase === "loading") return "status.loading";
			if (phase === "online") return "status.online";
			if (phase === "error") return "status.error";
			return "status.off";
		}

		function statusColor(phase) {
			if (phase === "loading") return "var(--dsw-alias-interactive-warning,#c98a00)";
			if (phase === "online") return "var(--dsw-alias-interactive-success,#2ea043)";
			if (phase === "error") return "var(--dsw-alias-interactive-danger,#e5534b)";
			return "var(--dsw-alias-label-tertiary,#9a9a9a)";
		}

		// ---------------- dock group ----------------

		/**
		 * Dock status pill: indicator only, no text — the state reads from the
		 * dot colour (or spinner while loading). When the model is asleep the
		 * dot ripples through a green→blue wave; the full wording stays in the
		 * tooltip and in the monitoring panel.
		 */
		function StatusPill() {
			const { status } = useStore();
			const phase = status.phase;
			const tip = status.error ?? `${t(statusKey(phase))}${status.asleep ? ` — ${t("status.asleep")}` : ""}`;
			return h(
				"span",
				{ className: `mm-pill mm-pill-compact mm-pill-${phase}`, title: tip },
				phase === "loading"
					? h("span", { className: "mm-spinner" })
					: status.asleep
						? h("span", { className: "mm-dot mm-dot-asleep" })
						: h("span", { className: "mm-dot", style: { background: statusColor(phase) } }),
			);
		}

		/** Opens the model's own monitoring UI (e.g. the inference server web page) in the external browser. The URL is derived host-side from the configured health URL or detection port. */
		function OpenBrowserButton() {
			const { status } = useStore();
			const baseUrl = typeof status.baseUrl === "string" ? status.baseUrl : null;
			const label = baseUrl ? `${t("action.openBrowserHint")} — ${baseUrl}` : t("action.openBrowserHintDisabled");
			return h(
				"button",
				{
					type: "button",
					className: "mm-toggle mm-open",
					title: label,
					"aria-label": t("action.openBrowserHint"),
					disabled: !baseUrl,
					onClick: () => {
						if (!baseUrl) return;
						window.open(baseUrl, "_blank", "noopener,noreferrer");
					},
				},
				h(ExternalIcon, { size: 13 }),
			);
		}

		function ToggleButton() {
			const { status, busy } = useStore();
			const configured = status.configured?.launch !== false;
			const running = status.phase === "online" || status.phase === "loading";
			const label = !configured ? t("action.configureHint") : running ? t("action.stopHint") : t("action.startHint");
			const className = `mm-toggle${running ? " mm-toggle-stop" : " mm-toggle-start"}`;
			return h(
				"button",
				{
					type: "button",
					className,
					title: label,
					"aria-label": label,
					disabled: busy,
					onClick: (ev) => {
						const anchor = anchorRect(ev.currentTarget);
						if (!configured) {
							store.popoverAnchor = anchor;
							store.popover = { kind: "settings" };
							emit();
							return;
						}
						if (running) {
							store.popoverAnchor = anchor;
							store.popover = { kind: "stop" };
							emit();
							return;
						}
						void performAction("start", anchor);
					},
				},
				h(PowerIcon, { size: 14 }),
			);
		}

		function GearButton() {
			const { status } = useStore();
			const visible = status.phase === "off" || status.configured?.launch === false;
			if (!visible) return null;
			return h(
				"button",
				{
					type: "button",
					className: "mm-gear",
					title: t("settings.title"),
					"aria-label": t("settings.title"),
					onClick: (ev) => {
						const opening = store.popover?.kind !== "settings";
						store.popover = opening ? { kind: "settings" } : null;
						if (opening) store.popoverAnchor = anchorRect(ev.currentTarget);
						emit();
					},
				},
				h(GearIcon, { size: 13 }),
			);
		}

		/**
		 * Dock metrics strip: GPU %, temperature, RAM % on one row; VRAM is
		 * kept as an unlabelled hairline bar under the whole row (green fill =
		 * share of VRAM used) so the informativeness survives without the
		 * width cost of a "used/total" text segment.
		 */
		function MetricsStrip({ onOpen }) {
			const { metrics } = useStore();
			const gpu = metrics?.gpu ?? null;
			const ram = metrics?.ram ?? null;
			const vramPct = gpu && gpu.vramTotal > 0 ? Math.min(100, (gpu.vramUsed / gpu.vramTotal) * 100) : 0;
			return h(
				"button",
				{
					type: "button",
					className: "mm-strip",
					title: t("monitor.openMonitor"),
					onClick: onOpen,
				},
				h(
					"span",
					{ className: "mm-strip-row" },
					h("span", { className: "mm-strip-item" }, "GPU ", h("b", null, fmtPct(gpu?.util))),
					h("span", { className: "mm-strip-item" }, fmtDeg(gpu?.temp)),
					h("span", { className: "mm-strip-item" }, "RAM ", h("b", null, ram && ram.total > 0 ? `${Math.round((ram.used / ram.total) * 100)}%` : "—")),
				),
				h(
					"span",
					{ className: "mm-strip-vram" },
					h("span", { className: "mm-strip-vram-fill", style: { width: `${vramPct}%` } }),
				),
			);
		}

		function DockGroup({ onOpenMonitor }) {
			return h(
				"span",
				{ className: "mm-dock" },
				h("span", { className: "mm-dock-frame" }, h(StatusPill, null), h(ToggleButton, null), h(GearButton, null)),
				h(MetricsStrip, { onOpen: onOpenMonitor }),
				// Portal layers (popover, toast, floating monitor) must be part of
				// the mounted tree; they render into document.body themselves.
				h(PopoverLayer, null),
				h(ToastLayer, null),
				h(FallbackPanel, null),
			);
		}

		// ---------------- hero (new-chat) floating pill ----------------

		/**
		 * True while a conversation is in the hero (new-chat) phase. Root-scope
		 * slots get no sessionId, so the phase is read from the DOM: the
		 * conversation root carries data-phase in {hero, settling, active}.
		 * A debounced MutationObserver tracks mounts, unmounts and phase
		 * changes; streaming DOM churn is coalesced into one recomputation.
		 */
		function useHeroVisible() {
			const [visible, setVisible] = useState(() => document.querySelector('[data-phase="hero"]') !== null);
			useEffect(() => {
				let timer = 0;
				const recompute = () => {
					timer = 0;
					setVisible(document.querySelector('[data-phase="hero"]') !== null);
				};
				const schedule = () => {
					if (timer === 0) timer = setTimeout(recompute, 60);
				};
				const observer = new MutationObserver(schedule);
				observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-phase"] });
				schedule(); // covers a conversation mounted after the plugin activated
				return () => {
					observer.disconnect();
					if (timer !== 0) clearTimeout(timer);
				};
			}, []);
			return visible;
		}

		/**
		 * Floating status pill for the hero view: the composer dock (a
		 * session-scoped slot) is not mounted there, so the start/stop control
		 * would otherwise be unreachable in a new chat. The popover and toast
		 * layers mount here too — the dock's copies are unmounted in the hero
		 * view. Positioning comes from .mm-hero-pill inside the click-through
		 * shell.overlay layer.
		 */
		function HeroPill() {
			const hero = useHeroVisible();
			if (!hero) return null;
			return h(
				"div",
				{ className: "mm-hero-pill", role: "group", "aria-label": t("nav") },
				h("span", { className: "mm-dock-frame" }, h(StatusPill, null), h(ToggleButton, null), h(GearButton, null)),
				h(PopoverLayer, null),
				h(ToastLayer, null),
			);
		}

		// ---------------- popovers ----------------

		function anchorRect(el) {
			if (!el || typeof el.getBoundingClientRect !== "function") return null;
			const r = el.getBoundingClientRect();
			return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
		}

		/**
		 * Place a fixed-position popup relative to its trigger button: centered
		 * above it when there is room, flipped below otherwise, always clamped
		 * into the viewport. Without an anchor it falls back to bottom-center.
		 */
		function placeNearAnchor(el, anchor) {
			const rect = el.getBoundingClientRect();
			const vw = window.innerWidth;
			const vh = window.innerHeight;
			const m = 8;
			const gap = 8;
			if (!anchor) {
				return {
					left: Math.max(m, (vw - rect.width) / 2),
					top: Math.max(m, vh - rect.height - 24),
				};
			}
			let left = anchor.left + anchor.width / 2 - rect.width / 2;
			left = Math.max(m, Math.min(left, vw - rect.width - m));
			let top;
			if (anchor.top - gap >= rect.height + m) {
				top = anchor.top - rect.height - gap;
			} else if (anchor.bottom + gap + rect.height <= vh - m) {
				top = anchor.bottom + gap;
			} else {
				// Not enough room in either direction: keep it above the button and
				// clamp into view (the settings popup scrolls internally).
				top = Math.max(m, Math.min(anchor.top - rect.height - gap, vh - rect.height - m));
			}
			return { left, top };
		}

		function popupStyle(pos) {
			return pos === null
				? { left: 0, top: 0, visibility: "hidden" }
				: { left: `${Math.round(pos.left)}px`, top: `${Math.round(pos.top)}px` };
		}

		function StopConfirm({ rootRef, style }) {
			return h(
				"div",
				{ ref: rootRef, style, className: "mm-pop", role: "dialog", "aria-modal": "true", "aria-label": t("action.stopConfirmTitle") },
				h("div", { className: "mm-pop-title" }, t("action.stopConfirmTitle")),
				h("div", { className: "mm-pop-body" }, t("action.stopConfirmBody")),
				h(
					"div",
					{ className: "mm-pop-actions" },
					h(
						"button",
						{ type: "button", className: "mm-btn", onClick: () => { store.popover = null; emit(); } },
						t("action.cancel"),
					),
					h(
						"button",
						{ type: "button", className: "mm-btn mm-btn-danger", disabled: store.busy, onClick: () => void performAction("stop") },
						t("action.stop"),
					),
				),
			);
		}

		const FORM_FIELDS = [
			{ section: "settings.launch" },
			{ key: "launchCommand", label: "settings.command", hint: "settings.commandHint", type: "text" },
			{ key: "launchArgs", label: "settings.args", hint: "settings.argsHint", type: "textarea" },
			{ key: "launchWorkingDir", label: "settings.workingDir", type: "text" },
			{ section: "settings.detection" },
			{ key: "healthUrl", label: "settings.healthUrl", hint: "settings.healthUrlHint", type: "text" },
			{ key: "detectPort", label: "settings.detectPort", hint: "settings.detectPortHint", type: "number", min: 1, max: 65535, step: 1 },
			{ section: "settings.stop" },
			{ key: "stopProcessNames", label: "settings.processNames", hint: "settings.processNamesHint", type: "text" },
			{ key: "stopCommand", label: "settings.stopCommand", hint: "settings.stopCommandHint", type: "textarea" },
			{ section: "settings.behaviour" },
			{ key: "pollSeconds", label: "settings.pollSeconds", type: "number", min: 1, max: 60, step: 1 },
			{ key: "gpuMetrics", label: "settings.gpuMetrics", type: "checkbox" },
		];

		/** Stable empty config so a missing value does not change identity each render. */
		const EMPTY_CONFIG = {};

		function SettingsForm() {
			const { config } = useStore();
			const value = config.value ?? EMPTY_CONFIG;
			const [draft, setDraft] = useState(() => snapshotDraft(value));
			const [saving, setSaving] = useState(false);
			const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(snapshotDraft(value)), [draft, value]);

			function snapshotDraft(source) {
				return {
					launchCommand: source.launchCommand ?? "",
					launchArgs: source.launchArgs ?? "",
					launchWorkingDir: source.launchWorkingDir ?? "",
					healthUrl: source.healthUrl ?? "",
					detectPort: source.detectPort ?? 0,
					stopProcessNames: source.stopProcessNames ?? "",
					stopCommand: source.stopCommand ?? "",
					pollSeconds: source.pollSeconds ?? 3,
					gpuMetrics: source.gpuMetrics !== false,
				};
			}

			// Keep the draft in sync with the host configuration until the user
			// starts editing; a dirty draft is never clobbered by a refresh.
			const editedRef = useRef(false);
			useEffect(() => {
				if (!editedRef.current) setDraft(snapshotDraft(value));
			}, [value]);

			const set = (field, fieldValue) => {
				editedRef.current = true;
				setDraft((prev) => ({ ...prev, [field]: fieldValue }));
			};

			/**
			 * Numeric fields live in the draft as raw strings (so clearing an
			 * input never silently becomes 0). Convert them back for saving;
			 * an empty field is sent as null and the host keeps the old value.
			 */
			function coerceDraft(source) {
				const out = { ...source };
				for (const field of FORM_FIELDS) {
					if (field.type !== "number") continue;
					const raw = out[field.key];
					if (typeof raw !== "string") continue;
					const trimmed = raw.trim();
					out[field.key] = trimmed === "" ? null : Number(trimmed);
				}
				return out;
			}

			return h(
				"div",
				{ className: "mm-form" },
				FORM_FIELDS.map((field, index) => {
					if (field.section) {
						return h("div", { key: `s${index}`, className: "mm-form-section" }, t(field.section));
					}
					const inputId = `mm-field-${field.key}`;
					let control;
					if (field.type === "textarea") {
						control = h("textarea", {
							id: inputId,
							className: "mm-input mm-textarea",
							rows: field.key === "launchArgs" ? 3 : 2,
							value: draft[field.key] ?? "",
							disabled: !config.writable,
							onChange: (event) => set(field.key, event.target.value),
						});
					} else if (field.type === "checkbox") {
						control = h("label", { className: "mm-check" },
							h("input", {
								id: inputId,
								type: "checkbox",
								checked: draft[field.key] !== false,
								disabled: !config.writable,
								onChange: (event) => set(field.key, event.target.checked),
							}),
							h("span", null, t(field.label)),
						);
						return h("div", { key: field.key, className: "mm-form-row mm-form-row-check" }, control);
					} else {
						control = h("input", {
							id: inputId,
							className: "mm-input",
							type: field.type === "number" ? "number" : "text",
							...(field.type === "number" ? { min: field.min, max: field.max, step: field.step ?? 1 } : {}),
							value: draft[field.key] ?? "",
							disabled: !config.writable,
							onChange: (event) => set(field.key, event.target.value),
						});
					}
					return h(
						"div",
						{ key: field.key, className: "mm-form-row" },
						h("label", { className: "mm-form-label", htmlFor: inputId }, t(field.label)),
						control,
						field.hint ? h("div", { className: "mm-form-hint" }, t(field.hint)) : null,
					);
				}),
				h(
					"div",
					{ className: "mm-form-actions" },
					h(
						"button",
						{
							type: "button",
							className: "mm-btn mm-btn-primary",
							disabled: saving || !dirty || !config.writable,
							onClick: async () => {
								setSaving(true);
								await saveConfig(coerceDraft(draft));
								setSaving(false);
							},
						},
						saving ? t("settings.saving") : t("settings.save"),
					),
				),
			);
		}

		function PopoverLayer() {
			const { popover } = useStore();
			const open = popover !== null && createPortal !== null;
			const popRef = useRef(null);
			const [pos, setPos] = useState(null);
			useEffect(() => {
				if (!open) return undefined;
				const onKey = (ev) => {
					if (ev.key === "Escape") { store.popover = null; emit(); }
				};
				const onDown = (ev) => {
					const target = ev.target;
					if (!(target instanceof Element)) return;
					// Keep the dock buttons' own toggle behavior intact.
					if (target.closest(".mm-pop") || target.closest(".mm-gear") || target.closest(".mm-toggle")) return;
					store.popover = null;
					emit();
				};
				document.addEventListener("keydown", onKey);
				document.addEventListener("pointerdown", onDown);
				return () => {
					document.removeEventListener("keydown", onKey);
					document.removeEventListener("pointerdown", onDown);
				};
			}, [open]);
			// Measure the rendered popup and anchor it to its trigger button.
			// The anchor object is re-registered on every trigger click, so
			// including it in the deps re-places the popup when the same kind
			// is reopened from a different button.
			const kind = open ? popover.kind : "";
			const anchor = open ? store.popoverAnchor : null;
			useLayoutEffect(() => {
				if (!open) { setPos(null); return undefined; }
				const place = () => {
					const el = popRef.current;
					if (el) setPos(placeNearAnchor(el, store.popoverAnchor));
				};
				place();
				window.addEventListener("resize", place);
				return () => window.removeEventListener("resize", place);
			}, [open, kind, anchor]);
			if (!open) return null;
			const style = popupStyle(pos);
			const content = popover.kind === "stop" ? h(StopConfirm, { rootRef: popRef, style }) : h(
				"div",
				{ ref: popRef, style, className: "mm-pop mm-pop-settings", role: "dialog", "aria-modal": "true", "aria-label": t("settings.title") },
				h("div", { className: "mm-pop-title" }, t("settings.title")),
				h(SettingsForm, null),
			);
			return createPortal(content, document.body);
		}

		function ToastLayer() {
			const { toast } = useStore();
			const open = toast !== null && createPortal !== null;
			const toastRef = useRef(null);
			const [pos, setPos] = useState(null);
			const key = open ? `${toast.kind}:${toast.text}` : "";
			useLayoutEffect(() => {
				if (!open) { setPos(null); return undefined; }
				const place = () => {
					const el = toastRef.current;
					if (el) setPos(placeNearAnchor(el, toast.anchor));
				};
				place();
				window.addEventListener("resize", place);
				return () => window.removeEventListener("resize", place);
			}, [open, key]);
			if (!open) return null;
			return createPortal(
				h("div", { ref: toastRef, style: popupStyle(pos), className: `mm-toast mm-toast-${toast.kind}`, role: "status" }, toast.text),
				document.body,
			);
		}

		// ---------------- monitor content ----------------

		function useStoreHistory(key) {
			const { history } = useStore();
			return useMemo(() => history.map((point) => point[key]), [history, key]);
		}

		function GpuCard() {
			const { metrics } = useStore();
			const gpuUtilHistory = useStoreHistory("gpuUtil");
			const gpu = metrics?.gpu ?? null;
			const disabled = metrics?.gpuEnabled === false || metrics?.gpuUnavailable === true;
			const body = disabled
				? h("div", { className: "mm-empty" }, t("monitor.gpuDisabled"))
				: h(
					"div",
					null,
					h(
						"div",
						{ className: "mm-stats" },
						h(Stat, { label: t("monitor.utilization"), value: fmtPct(gpu?.util), accent: "var(--dsw-alias-interactive-success,#2ea043)" }),
						h(Stat, { label: t("monitor.temperature"), value: fmtDeg(gpu?.temp), accent: "var(--dsw-alias-interactive-warning,#c98a00)" }),
						h(Stat, { label: t("monitor.power"), value: gpu ? `${fmtWatt(gpu.powerDraw)} / ${fmtWatt(gpu.powerLimit)}` : "—" }),
					),
					h(Sparkline, { values: gpuUtilHistory, color: "var(--dsw-alias-interactive-success,#2ea043)" }),
					h(
						"div",
						{ className: "mm-row" },
						h("span", { className: "mm-row-label" }, t("monitor.memory")),
						h("span", { className: "mm-row-value" }, gpu ? `${fmtMiB(gpu.vramUsed)} / ${fmtMiB(gpu.vramTotal)}` : "—"),
					),
					h(Bar, { used: gpu?.vramUsed ?? 0, total: gpu?.vramTotal ?? 0, color: "var(--dsw-alias-interactive-success,#2ea043)" }),
					h(
						"div",
						{ className: "mm-meta" },
						h("span", null, `${t("monitor.utilization")} (mem): ${fmtPct(gpu?.memUtil)}`),
						h("span", null, `${t("monitor.fan")}: ${gpu?.fan === null || gpu?.fan === undefined ? "—" : `${gpu.fan}%`}`),
						h("span", null, `${t("monitor.pstate")}: ${gpu?.pstate ?? "—"}`),
						h("span", null, `${t("monitor.clock")}: ${gpu?.clock ? `${gpu.clock} MHz` : "—"}`),
						gpu?.name ? h("span", { className: "mm-meta-gpu-name" }, gpu.name) : null,
					),
				);
			return h(Card, { title: t("monitor.gpu") }, body);
		}

		function SystemCard() {
			const { metrics } = useStore();
			const cpuHistory = useStoreHistory("cpu");
			const ram = metrics?.ram ?? null;
			return h(
				Card,
				{ title: t("monitor.system") },
				h("div", { className: "mm-stats" },
					h(Stat, { label: t("monitor.cpu"), value: fmtPct(metrics?.cpu), accent: "var(--dsw-alias-interactive-success,#2ea043)" }),
					h(Stat, { label: t("monitor.ram"), value: ram ? fmtGiB(ram.used) : "—" }),
				),
				h(Sparkline, { values: cpuHistory, color: "var(--dsw-alias-interactive-success,#2ea043)" }),
				h("div", { className: "mm-row" },
					h("span", { className: "mm-row-label" }, t("monitor.ram")),
					h("span", { className: "mm-row-value" }, ram ? `${fmtGiB(ram.used)} / ${fmtGiB(ram.total)}` : "—"),
				),
				h(Bar, { used: ram?.used ?? 0, total: ram?.total ?? 0, color: "var(--dsw-alias-interactive-success,#2ea043)" }),
			);
		}

		// Expert placement tiers (Basalt experts_map): 0 = VRAM, 1 = peer GPU,
		// 2 = CPU, 3 = SSD. Cells are painted by a grey-green heat gradient (see
		// heatColor below), not by tier fills; tiers only feed the legend and
		// tooltip counts. Unknown tiers count as CPU.
		const EXPERT_TIERS = [
			{ key: "monitor.expertsVram" },
			{ key: "monitor.expertsPeer" },
			{ key: "monitor.expertsCpu" },
			{ key: "monitor.expertsSsd" },
		];

		// Row layout: vertical caption on the left, then a column holding the
		// value row, a fluid sparkline that grows to fill the space, and the
		// optional detail line.
		function SpeedStat({ label, value, unit, hint, values, color, sub }) {
			return h(
				"div",
				{ className: "mm-speed-col" },
				h("div", { className: "mm-speed-vlabel" }, label),
				h(
					"div",
					{ className: "mm-speed-main" },
					h(
						"div",
						{ className: "mm-speed-value" },
						h("span", { className: "mm-speed-num" }, value),
						unit !== null ? h("span", { className: "mm-speed-unit" }, unit) : null,
						hint !== null ? h("span", { className: "mm-speed-unit" }, `(${hint})`) : null,
					),
					h(
						"div",
						{ className: "mm-speed-spark" },
						h(Sparkline, { values: Array.isArray(values) ? values : [], color, height: 40, fluid: true }),
					),
					typeof sub === "string" && sub !== "" ? h("div", { className: "mm-speed-sub", title: sub }, sub) : null,
				),
			);
		}

		// Experts map card (MoE models): a Basalt-style hexagonal placement map
		// (pointy-top hexagons, 48 per row) with its own full-width card so the
		// hexes stay readable. Brightness is smoothed over a ring buffer of the
		// last few metric samples; the CSS transitions ease the cells between
		// samples. Renders nothing when the active model reports no experts map
		// (non-MoE or unknown server).
		const HEX_COLS = 48;
		function hexGeometry(count) {
			const w = 10, g = 2, hh = w * 1.1547;
			const sx = w + g, sy = hh * 0.75 + g * 0.87;
			const cols = Math.min(count, HEX_COLS);
			const rows = Math.ceil(count / cols);
			const usedW = cols * sx + sx / 2 - g;
			const usedH = rows * sy + hh * 0.25;
			const points = [];
			const xs = [];
			const ys = [];
			for (let i = 0; i < count; i++) {
				const row = Math.floor(i / cols), col = i % cols;
				const cx = w / 2 + col * sx + (row % 2 ? sx / 2 : 0);
				const cy = hh / 2 + row * sy;
				let pts = "";
				for (let k = 0; k < 6; k++) {
					const a = (Math.PI / 3) * k - Math.PI / 2;
					pts += `${(cx + (Math.cos(a) * hh) / 2).toFixed(1)},${(cy + (Math.sin(a) * hh) / 2).toFixed(1)} `;
				}
				points.push(pts.trim());
				xs.push(cx);
				ys.push(cy);
			}
			return { points, xs, ys, r: hh / 2, usedW, usedH };
		}

		/* ---- liveliness overlay: a canvas over the SVG hexes draws the
		   routing per frame, on top of the eased tier fills. Each cell's
		   lookups a second (map.recent) set a target heat that rises fast and
		   cools slowly; between frames each cell sparks at its own measured
		   rate (scaled so the whole map sparks ~70 times a second at most),
		   and the busiest cells send out a hex ripple. Only drawn while
		   anything is hot; paused in a hidden tab; prefers-reduced-motion
		   snaps the heat and drops the sparks, one static frame per feed.
		   State lives in a ref-scoped object (never module-level), so nothing
		   survives an unmount. Ported from Basalt's XA state machine. ---- */
		function makeHexFx() {
			return {
				mounted: false, cv: null, ctx: null, ro: null, wrap: null,
				W: 0, H: 0, sc: 1, ox: 0, oy: 0, usedW: 0, usedH: 0,
				xs: null, ys: null, R: 0,
				heat: null, spark: null, rate: null, lastSig: "",
				base: 0, scale: 1, spr: 0,
				rip: [], raf: 0, last: 0,
			};
		}
		function fxReduced() {
			return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
		}
		// a cell's target heat for its rate: 0 at the quieter cells, 1 at the busy end
		function fxTarget(fx, i) {
			return fx.rate ? Math.min(1, Math.max(0, fx.rate[i] - fx.base) / fx.scale) : 0;
		}
		function fxHex(g, x, y, R) {
			g.beginPath();
			for (let k = 0; k < 6; k++) {
				const a = (Math.PI / 3) * k - Math.PI / 2;
				const px = x + Math.cos(a) * R, py = y + Math.sin(a) * R;
				if (k) g.lineTo(px, py); else g.moveTo(px, py);
			}
			g.closePath();
		}
		// measure the wrapper box, size the canvas backing store (capped at 2x
		// dpr), and map the SVG unit box onto it the way xMidYMid meet does
		function fxResize(fx) {
			const wrap = fx.wrap;
			if (!fx.mounted || !wrap || !fx.cv || !fx.cv.isConnected || !fx.usedW) return;
			const W = wrap.clientWidth, H = wrap.clientHeight;
			if (W <= 0 || H <= 0) return;
			const dpr = Math.min(2, window.devicePixelRatio || 1);
			fx.cv.width = Math.round(W * dpr);
			fx.cv.height = Math.round(H * dpr);
			const g = fx.cv.getContext("2d");
			if (!g) { fx.ctx = null; return; }
			g.setTransform(dpr, 0, 0, dpr, 0, 0);
			fx.ctx = g;
			fx.W = W;
			fx.H = H;
			const sc = Math.min(W / fx.usedW, H / fx.usedH);
			fx.sc = sc;
			fx.ox = (W - fx.usedW * sc) / 2;
			fx.oy = (H - fx.usedH * sc) / 2;
			if (fxReduced()) fxFrame(fx, 0); else fxKick(fx);
		}
		// rates: each cell's lookups a second, or null when there is no map
		function fxFeed(fx, rates) {
			if (!fx.mounted || !fx.cv || !fx.cv.isConnected || !fx.heat) return;
			if (!rates || rates.length !== fx.heat.length) { fx.rate = null; fx.rip = []; fxKick(fx); return; }
			fx.rate = Float32Array.from(rates, (v) => (v > 0 ? v : 0));
			// the scale: from the quieter cells (the 30th percentile) to the
			// busy end (the 97th), so a cell glows for being busier than most,
			// not for being looked up at all
			const all = Array.from(fx.rate).sort((a, b) => a - b);
			const on = all.filter((v) => v > 0);
			fx.base = all.length ? all[Math.floor(all.length * 0.3)] : 0;
			fx.scale = Math.max(1, (all.length ? all[Math.min(all.length - 1, Math.floor(all.length * 0.97))] : 0) - fx.base);
			fx.spr = on.reduce((a, b) => a + b, 0);
			if (fxReduced()) {
				for (let i = 0; i < fx.heat.length; i++) fx.heat[i] = fxTarget(fx, i);
				fx.spark.fill(0);
				fxFrame(fx, 0);
				return;
			}
			fxKick(fx);
		}
		function fxKick(fx) {
			if (!fx.mounted || !fx.cv || !fx.cv.isConnected || !fx.ctx) return;
			if (document.hidden) return;
			if (fx.raf) return;
			if (fxReduced()) { fxFrame(fx, 0); return; }
			fx.last = performance.now();
			fx.raf = requestAnimationFrame((now) => fxLoop(fx, now));
		}
		function fxLoop(fx, now) {
			fx.raf = 0;
			if (!fx.mounted || !fx.cv || !fx.cv.isConnected || !fx.ctx) return;
			const dt = Math.min(0.1, (now - fx.last) / 1000);
			if (document.hidden) return;   // stop; visibilitychange re-kicks on show
			if (dt < 0.022) {              // ~45 frames a second is plenty
				fx.raf = requestAnimationFrame((t) => fxLoop(fx, t));
				return;
			}
			fx.last = now;
			const busy = fxFrame(fx, dt);
			if (busy) fx.raf = requestAnimationFrame((t) => fxLoop(fx, t));
		}
		// one frame, dt seconds after the last (0: a static frame);
		// true while anything is left to draw
		function fxFrame(fx, dt) {
			const g = fx.ctx;
			if (!g || !fx.heat) return false;
			const n = fx.heat.length, R = fx.R * fx.sc, rate = fx.rate;
			g.clearRect(0, 0, fx.W, fx.H);
			const up = 1 - Math.exp(-dt / 0.25), down = 1 - Math.exp(-dt / 1.4), fade = Math.exp(-dt / 0.28);
			// sparks: Poisson at each cell's own rate, all of them scaled to
			// ~70 a second at most
			const k = rate && fx.spr > 0 ? Math.min(1, 70 / fx.spr) : 0;
			let busy = false;
			for (let i = 0; i < n; i++) {
				const t = fxTarget(fx, i);
				let h = fx.heat[i];
				if (dt) h += (t - h) * (t > h ? up : down);
				fx.heat[i] = h;
				let s = fx.spark[i] * (dt ? fade : 1);
				if (dt && k && rate[i] > 0 && Math.random() < rate[i] * k * dt) {
					s = 1;
					if (t > 0.6 && fx.rip.length < 10 && Math.random() < 0.12) fx.rip.push({ i, a: 0 });
				}
				fx.spark[i] = s;
				const v = Math.max(h, s * 0.9);
				if (v > 0.01) busy = true;
				if (v < 0.04) continue;
				const x = fx.ox + fx.xs[i] * fx.sc, y = fx.oy + fx.ys[i] * fx.sc;
				// the cell: the green scale by heat, a spark lifts it toward the near-white stop
				const col = heatColor(0.3 + 0.56 * Math.min(1, h + s * 0.45));
				g.globalCompositeOperation = "source-over";
				g.globalAlpha = Math.min(1, v * 1.15);
				g.fillStyle = col;
				fxHex(g, x, y, R * 0.96);
				g.fill();
				g.globalCompositeOperation = "lighter";
				if (s > 0.3) { g.globalAlpha = (s - 0.3) * 0.8; g.fillStyle = heatColor(0.95); fxHex(g, x, y, R * 0.5); g.fill(); }
				// the glow: a wider, faint hex around the hot ones
				if (v > 0.5) { g.globalAlpha = (v - 0.5) * 0.3; g.fillStyle = col; fxHex(g, x, y, R * 2); g.fill(); }
			}
			g.globalCompositeOperation = "lighter";
			// the ripples: a bright hex outline that widens and fades over ~0.9 s
			g.lineWidth = 1;
			fx.rip = fx.rip.filter((r) => (r.a += dt / 0.9) < 1);
			for (const r of fx.rip) {
				g.globalAlpha = 0.28 * (1 - r.a) * (1 - r.a);
				g.strokeStyle = heatColor(0.75 + 0.2 * (1 - r.a));
				fxHex(g, fx.ox + fx.xs[r.i] * fx.sc, fx.oy + fx.ys[r.i] * fx.sc, R * (1.1 + r.a * 2.4));
				g.stroke();
			}
			g.globalAlpha = 1;
			g.globalCompositeOperation = "source-over";
			return busy || fx.rip.length > 0 || (rate != null && fx.spr > 0);
		}
		// stop the loop and wipe the canvas (map gone, or unmount)
		function fxStop(fx) {
			if (fx.raf) { cancelAnimationFrame(fx.raf); fx.raf = 0; }
			fx.rate = null;
			fx.lastSig = "";
			fx.rip = [];
			if (fx.ctx) fx.ctx.clearRect(0, 0, fx.W, fx.H);
		}

		// Five-stop heat gradient, cold to hot: grey idle -> dark green ->
		// green -> bright green -> near-white hot. Piecewise-linear lerp over
		// tHeat clamped to [0, 1].
		const HEAT_STOPS = [
			{ at: 0, rgb: [74, 82, 88] },
			{ at: 0.25, rgb: [8, 42, 24] },
			{ at: 0.5, rgb: [46, 160, 67] },
			{ at: 0.75, rgb: [86, 211, 92] },
			{ at: 1, rgb: [240, 253, 235] },
		];
		function heatColor(tHeat) {
			const t = Math.min(1, Math.max(0, tHeat));
			let i = 0;
			while (i < HEAT_STOPS.length - 2 && t > HEAT_STOPS[i + 1].at) i++;
			const a = HEAT_STOPS[i];
			const b = HEAT_STOPS[i + 1];
			const f = (t - a.at) / (b.at - a.at);
			return `rgb(${Math.round(a.rgb[0] + (b.rgb[0] - a.rgb[0]) * f)}, ${Math.round(a.rgb[1] + (b.rgb[1] - a.rgb[1]) * f)}, ${Math.round(a.rgb[2] + (b.rgb[2] - a.rgb[2]) * f)})`;
		}

		// per-cell lookups in the last second, sanitized (non-finite/negative -> 0)
		function recentRates(map, n) {
			return Array.isArray(map.recent) && map.recent.length === n
				? map.recent.map((v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0))
				: new Array(n).fill(0);
		}

		function ExpertsCard() {
			const { metrics } = useStore();
			const map = metrics?.expertsMap ?? null;
			// liveliness visualizes the model thinking; idle (or unknown) state
			// calms the map immediately -- experts_map.recent decays far too
			// slowly (~50% / 4 s) to signal that on its own
			const liveState = metrics?.model?.liveState ?? null;
			const thinking = liveState == null || liveState !== "idle";
			const smoothRef = useRef({ key: "", buf: [] });
			const fxRef = useRef(null);
			if (fxRef.current === null) fxRef.current = makeHexFx();
			const wrapRef = useRef(null);
			const cvRef = useRef(null);
			const cells = useMemo(() => {
				const sm = smoothRef.current;
				if (map === null || typeof map !== "object" || !Array.isArray(map.tier) || map.tier.length === 0) {
					// data gone: drop stale samples so they never mix into the next run
					sm.key = "";
					sm.buf = [];
					return null;
				}
				const n = map.tier.length;
				if (!thinking) {
					// idle: drop stale samples and show every cell cold (the
					// scale's grey stop), sanitizing the tier as usual
					sm.key = "";
					sm.buf = [];
					return map.tier.map((tier) => {
						const idx = Number.isInteger(tier) && tier >= 0 && tier < EXPERT_TIERS.length ? tier : 2;
						return { tier: idx, fill: heatColor(0) };
					});
				}
				const recent = recentRates(map, n);
				// ring buffer of the last 6 distinct samples (~6 s at a 1 s poll)
				const sig = `${n}:${recent.join(",")}`;
				if (sm.key !== sig) {
					sm.buf.push(recent);
					if (sm.buf.length > 6) sm.buf.shift();
					sm.key = sig;
				}
				const avg = recent.map((_, i) => {
					let sum = 0;
					for (const sample of sm.buf) sum += sample[i];
					return sum / sm.buf.length;
				});
				const sorted = [...avg].sort((a, b) => a - b);
				let med = sorted.length > 0 ? sorted[sorted.length >> 1] : 0;
				if (!(med > 0)) med = 1;
				return map.tier.map((tier, i) => {
					const idx = Number.isInteger(tier) && tier >= 0 && tier < EXPERT_TIERS.length ? tier : 2;
					const tHeat = 1 - Math.exp(-avg[i] / (med * 3));
					return { tier: idx, fill: heatColor(tHeat) };
				});
			}, [map, thinking]);
			const cellCount = cells === null ? 0 : cells.length;
			const geo = useMemo(() => (cells === null ? null : hexGeometry(cells.length)), [cellCount]);
			// mount lifecycle: the overlay's rAF, resize observer and listeners
			useEffect(() => {
				const fx = fxRef.current;
				fx.mounted = true;
				function onWinResize() { fxResize(fx); }
				function onVis() { if (!document.hidden) fxKick(fx); }
				let ro = null;
				if (typeof ResizeObserver === "function") {
					ro = new ResizeObserver(() => fxResize(fx));
					fx.ro = ro;
					if (wrapRef.current) ro.observe(wrapRef.current);
				} else {
					window.addEventListener("resize", onWinResize);
				}
				document.addEventListener("visibilitychange", onVis);
				return () => {
					fx.mounted = false;
					if (ro) { ro.disconnect(); fx.ro = null; }
					else window.removeEventListener("resize", onWinResize);
					document.removeEventListener("visibilitychange", onVis);
					fxStop(fx);   // cancel the loop and wipe the canvas
				};
			}, []);
			// data flow: resize the backing store to the wrapper, then feed the
			// per-second lookups only when the recent content actually changed
			// (identical content lets the already-running loop keep animating)
			useEffect(() => {
				const fx = fxRef.current;
				fx.wrap = wrapRef.current;
				if (cells === null || geo === null) { fxStop(fx); return; }
				fx.cv = cvRef.current;
				fx.xs = geo.xs;
				fx.ys = geo.ys;
				fx.R = geo.r;
				fx.usedW = geo.usedW;
				fx.usedH = geo.usedH;
				const n = cells.length;
				if (!fx.heat || fx.heat.length !== n) {
					// new cell count: fresh state (values are kept when it is unchanged)
					fx.heat = new Float32Array(n);
					fx.spark = new Float32Array(n);
					fx.rate = null;
				}
				if (fx.ro && wrapRef.current) fx.ro.observe(wrapRef.current);
				fxResize(fx);
				// idle: feed zeros so the heat decays (tau 1.4 s) and the loop
				// self-stops -- stopping the feed would leave stale targets hot
				const rates = thinking ? recentRates(map, n) : new Array(n).fill(0);
				const sig = `${n}:${rates.join(",")}`;
				if (sig === fx.lastSig) return;
				fx.lastSig = sig;
				fxFeed(fx, rates);
			}, [map, cells, geo, thinking]);
			if (cells === null || geo === null) return null;
			const counts = EXPERT_TIERS.map(() => 0);
			for (const cell of cells) counts[cell.tier] += 1;
			const legendParts = [];
			if (typeof map.total === "number" && Number.isFinite(map.total) && map.total > 0) {
				legendParts.push(`${map.total.toLocaleString("en-US")} ${t("monitor.experts").toLowerCase()}`);
			}
			legendParts.push(`${cells.length} ${t("monitor.expertsCells")}`);
			const tooltip = EXPERT_TIERS.map((tier, i) => `${t(tier.key)} ${counts[i]}`).join(" · ");
			return h(
				Card,
				{ title: t("monitor.experts"), className: "mm-card-wide" },
				h(
					"div",
					{ className: "mm-experts", title: tooltip, ref: wrapRef },
					h(
						"svg",
						{
							className: "mm-hexmap",
							viewBox: `0 0 ${geo.usedW.toFixed(1)} ${geo.usedH.toFixed(1)}`,
							preserveAspectRatio: "xMidYMid meet",
							"aria-hidden": "true",
						},
						cells.map((cell, i) =>
							h("polygon", {
								key: i,
								points: geo.points[i],
								className: "mm-hex",
								style: { fill: cell.fill },
							}),
						),
					),
					h("canvas", { className: "mm-hexfx", ref: cvRef, "aria-hidden": "true" }),
				),
				h("div", { className: "mm-experts-legend" }, legendParts.join(" · ")),
			);
		}

		function ModelCard() {
			const { metrics, status } = useStore();
			const model = metrics?.model ?? null;
			// Basalt zeroes kv.used_tokens when idle; keep showing the last
			// request's context (host remembers it in model.lastKvUsed).
			const shownKv = model?.kvUsed > 0 ? model.kvUsed : (model?.lastKvUsed ?? 0);
			const kvPct = model?.kvCapacity > 0 ? Math.min(100, (shownKv / model.kvCapacity) * 100) : 0;
			const kvRemembered = (model?.kvUsed ?? 0) <= 0 && shownKv > 0;
			const liveTok = typeof model?.tokS === "number" && Number.isFinite(model.tokS) && model.tokS > 0 ? model.tokS : null;
			const lastTok = typeof model?.lastTokS === "number" && Number.isFinite(model.lastTokS) && model.lastTokS > 0 ? model.lastTokS : null;
			const shownTok = liveTok ?? lastTok;
			const throughputLabel = liveTok === null && lastTok !== null
				? `${t("monitor.throughput")} (${t("monitor.lastReq")})`
				: t("monitor.throughput");
			const body = status.phase === "off"
				? h("div", { className: "mm-empty" }, t("monitor.off"), h("div", { className: "mm-empty-hint" }, t("monitor.offHint")))
				: h(
					"div",
					null,
					h(
						"div",
						{ className: "mm-stats" },
						h(Stat, { label: t("status.online"), value: status.asleep ? t("status.asleep") : (status.phase === "online" ? t("status.online") : t(statusKey(status.phase))), accent: statusColor(status.phase) }),
						h(Stat, { label: "n_ctx", value: model?.nCtx ? fmtTokens(model.nCtx) : "—" }),
						h(Stat, { label: throughputLabel, value: shownTok !== null ? `${shownTok.toFixed(1)} tok/s` : "—" }),
					),
					h("div", { className: "mm-row" },
						h("span", { className: "mm-row-label" }, t("monitor.context")),
						h("span", { className: "mm-row-value" }, model?.kvCapacity > 0 ? `${fmtTokens(shownKv)} / ${fmtTokens(model.kvCapacity)} ${t("monitor.tokens")} (${kvPct.toFixed(1)}%)${kvRemembered ? ` (${t("monitor.lastReq")})` : ""}` : t("monitor.notReported")),
					),
					h(Bar, { used: shownKv, total: model?.kvCapacity ?? 0, color: "var(--dsw-alias-interactive-warning,#c98a00)" }),
					h("div", { className: "mm-meta" },
						h("span", null, `${t("monitor.state")}: ${model?.liveState ?? "—"}`),
						h("span", null, `${t("monitor.queue")}: ${model?.queueActive ?? "—"} / ${model?.queueDepth ?? "—"}`),
						typeof model?.lastPromptTokens === "number" && model.lastPromptTokens > 0
							? h("span", null, `${t("monitor.lastReq")}: ${fmtTokens(model.lastPromptTokens)} / ${fmtTokens(model.lastOutputTokens ?? 0)} ${t("monitor.tokens")}`)
							: null,
					),
				);
			return h(Card, { title: t("monitor.modelContext") }, body);
		}

		// Decode / prefill rates in their own single cell: two narrow halves
		// side by side, each a big tok/s number plus a small sparkline. The
		// prefill half adds a Basalt-style detail line about the newest prompt.
		function SpeedCard() {
			const { metrics } = useStore();
			const model = metrics?.model ?? null;
			// Servers only report tok_s while generating; between generations
			// fall back to the last finished request so the stat stays useful.
			const liveTok = typeof model?.tokS === "number" && Number.isFinite(model.tokS) && model.tokS > 0 ? model.tokS : null;
			const lastTok = typeof model?.lastTokS === "number" && Number.isFinite(model.lastTokS) && model.lastTokS > 0 ? model.lastTokS : null;
			const generating = model?.liveState === "generating";
			const decodeLive = generating && liveTok !== null ? liveTok : null;
			const decodeValue = decodeLive ?? lastTok;
			const decodeHint = decodeLive === null && lastTok !== null ? t("monitor.lastReq") : null;
			const prefillLive = typeof model?.livePrefill === "number" && Number.isFinite(model.livePrefill) && model.livePrefill > 0 ? model.livePrefill : null;
			const prefillLast = typeof model?.prefillTokS === "number" && Number.isFinite(model.prefillTokS) && model.prefillTokS > 0 ? model.prefillTokS : null;
			const prefillValue = prefillLive ?? prefillLast;
			const prefillHint = prefillLive === null && prefillLast !== null ? t("monitor.lastReq") : null;
			const tokHistory = Array.isArray(metrics?.tokHistory) ? metrics.tokHistory : [];
			const prefillHistory = Array.isArray(metrics?.prefillHistory) ? metrics.prefillHistory : [];
			// "last prompt 83,155 tok in 1.24 s · 97% cached" — full number
			// with thousands separators, not the abbreviated fmtTokens form.
			const n = model?.lastPromptTokens;
			const tokens = (typeof n === "number" && n > 0) ? n.toLocaleString("en-US") : null;
			const seconds = (typeof model?.lastPromptMs === "number" && model.lastPromptMs > 0) ? (model.lastPromptMs / 1000).toFixed(2) : null;
			const pct = (typeof model?.lastCachedPct === "number" && model.lastCachedPct > 0) ? model.lastCachedPct : null;
			let detail = null;
			if (tokens !== null) {
				if (seconds !== null && pct !== null) detail = tf("monitor.lastPromptTimedCached", { tokens, seconds, pct });
				else if (seconds !== null) detail = tf("monitor.lastPromptTimed", { tokens, seconds });
				else if (pct !== null) detail = tf("monitor.lastPromptCached", { tokens, pct });
				else detail = tf("monitor.lastPromptPlain", { tokens });
			}
			const body = h(
				"div",
				{ className: "mm-speed" },
				h(SpeedStat, {
					label: t("monitor.decode"),
					value: decodeValue !== null ? decodeValue.toFixed(1) : "—",
					unit: "tok/s",
					hint: decodeHint,
					values: tokHistory,
					color: "var(--dsw-alias-interactive-success,#2ea043)",
				}),
				h(SpeedStat, {
					label: t("monitor.prefill"),
					value: prefillValue !== null ? prefillValue.toFixed(1) : "—",
					unit: "tok/s",
					hint: prefillHint,
					values: prefillHistory,
					color: "var(--dsw-alias-interactive-focus,#4c8dff)",
					sub: detail,
				}),
			);
			return h(Card, { title: t("monitor.speed") }, body);
		}

		function MonitorContent() {
			const { status, transport, busy } = useStore();
			const configured = status.configured?.launch !== false;
			const running = status.phase === "online" || status.phase === "loading";
			return h(
				"div",
				{ className: "mm-monitor" },
				transport === false
					? h(
						"div",
						{ className: "mm-banner" },
						t("monitor.transportError"),
						h("button", { type: "button", className: "mm-btn", onClick: () => { void pollStatus(); void pollMetrics(); } }, t("monitor.retry")),
					)
					: null,
				h(
					"header",
					{ className: "mm-monitor-header" },
					h("span", { className: `mm-pill mm-pill-${status.phase}` },
						status.phase === "loading" ? h("span", { className: "mm-spinner" }) : h("span", { className: "mm-dot", style: { background: statusColor(status.phase) } }),
						h("span", { className: "mm-pill-label" }, t(statusKey(status.phase))),
						status.asleep ? h("span", { className: "mm-pill-asleep" }, t("status.asleep")) : null,
					),
					status.modelId ? h("span", { className: "mm-monitor-model" }, status.modelId) : null,
					h("span", { className: "mm-monitor-spacer" }),
					h(OpenBrowserButton, null),
					configured
						? h(
							"button",
							{
								type: "button",
								className: `mm-btn ${running ? "mm-btn-danger" : "mm-btn-primary"}`,
								disabled: busy,
								onClick: (ev) => {
									if (running) { store.popoverAnchor = anchorRect(ev.currentTarget); store.popover = { kind: "stop" }; emit(); return; }
									void performAction("start", anchorRect(ev.currentTarget));
								},
							},
							running ? t("action.stop") : t("action.start"),
						)
						: h(
							"button",
							{ type: "button", className: "mm-btn", onClick: (ev) => { store.popoverAnchor = anchorRect(ev.currentTarget); store.popover = { kind: "settings" }; emit(); } },
							t("settings.title"),
						),
				),
				status.error ? h("div", { className: "mm-banner mm-banner-warn" }, status.error) : null,
				h(
					"div",
					{ className: "mm-grid" },
					h(GpuCard, null),
					h(SystemCard, null),
					h(ModelCard, null),
					h(SpeedCard, null),
					h(ExpertsCard, null),
				),
			);
		}

		// ---------------- right sidebar tab ----------------

		function MonitorTabBody() {
			return h("div", { className: "mm-tab" }, h(MonitorContent, null));
		}

		function FallbackPanel() {
			const { fallbackOpen } = useStore();
			if (!fallbackOpen || createPortal === null) return null;
			return createPortal(
				h(
					"div",
					{ className: "mm-fallback" },
					h("div", { className: "mm-fallback-head" },
						h("span", null, t("monitor.title")),
						h("button", { type: "button", className: "mm-btn", "aria-label": t("action.close"), onClick: () => { store.fallbackOpen = false; emit(); } }, "✕"),
					),
					h("div", { className: "mm-fallback-body" }, h(MonitorContent, null)),
				),
				document.body,
			);
		}

		// ---------------- settings section ----------------

		function SettingsSection() {
			return h("div", { className: "mm-settings-section" }, h(SettingsForm, null));
		}

		function SettingsIcon() {
			return h(ChipIcon, { size: 16 });
		}

		// ---------------- styles ----------------

		const CSS = `
			.mm-dock{display:inline-flex;align-items:center;gap:6px}
			.mm-dock-frame{display:inline-flex;align-items:center;gap:4px;padding:3px 5px;border-radius:11px;border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.3));background:var(--dsw-alias-bg-layer-base,rgba(255,255,255,.04))}
			.mm-hero-pill{position:absolute;right:16px;bottom:16px;pointer-events:auto}
			.mm-pill{display:inline-flex;align-items:center;gap:6px;width:88px;min-width:88px;max-width:88px;box-sizing:border-box;padding:3px 8px;border-radius:9px;font-size:11.5px;font-weight:500;line-height:1;color:var(--dsw-alias-label-primary,#e6e6e6);overflow:hidden}
			.mm-pill-compact{width:auto;min-width:0;max-width:none;padding:5px 7px}
			.mm-pill-label{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
			.mm-pill-asleep{font-size:9px;padding:1px 5px;border-radius:999px;border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.4));color:var(--dsw-alias-label-tertiary,#9a9a9a);flex:none}
			.mm-dot{width:8px;height:8px;border-radius:50%;flex:none}
			.mm-dot-asleep{background:linear-gradient(90deg,var(--dsw-alias-interactive-success,#2ea043),var(--dsw-alias-interactive-focus,#4c8dff),var(--dsw-alias-interactive-success,#2ea043));background-size:220% 100%;animation:mm-wave 2.6s ease-in-out infinite}
			@keyframes mm-wave{0%{background-position:0% 50%}50%{background-position:100% 50%}100%{background-position:0% 50%}}
			.mm-spinner{width:9px;height:9px;border-radius:50%;border:2px solid transparent;border-top-color:var(--dsw-alias-interactive-warning,#c98a00);animation:mm-spin .8s linear infinite;flex:none}
			@keyframes mm-spin{to{transform:rotate(360deg)}}
			.mm-toggle{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:8px;border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.3));background:transparent;color:var(--dsw-alias-label-secondary,#a8a8a8);cursor:pointer;flex:none;padding:0}
			.mm-toggle:hover{background:var(--dsw-alias-bg-layer-hover,rgba(255,255,255,.08))}
			.mm-toggle-start{color:var(--dsw-alias-interactive-success,#2ea043);border-color:color-mix(in srgb,var(--dsw-alias-interactive-success,#2ea043) 45%,transparent)}
			.mm-toggle-stop{color:var(--dsw-alias-interactive-danger,#e5534b);border-color:color-mix(in srgb,var(--dsw-alias-interactive-danger,#e5534b) 45%,transparent)}
			.mm-toggle-start:hover{color:var(--dsw-alias-interactive-success,#2ea043);border-color:var(--dsw-alias-interactive-success,#2ea043)}
			.mm-toggle-stop:hover{color:var(--dsw-alias-interactive-danger,#e5534b);border-color:var(--dsw-alias-interactive-danger,#e5534b)}
			.mm-open{color:var(--dsw-alias-label-secondary,#a8a8a8)}
			.mm-open:hover{color:var(--dsw-alias-interactive-focus,#4c8dff);border-color:var(--dsw-alias-interactive-focus,#4c8dff)}
			.mm-open:disabled{opacity:.4;cursor:default}
			.mm-open:disabled:hover{color:var(--dsw-alias-label-secondary,#a8a8a8);border-color:var(--dsw-alias-border-subtle,rgba(127,127,127,.3));background:transparent}
			.mm-gear{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:8px;border:none;background:transparent;color:var(--dsw-alias-label-tertiary,#9a9a9a);cursor:pointer;flex:none;padding:0}
			.mm-gear:hover{color:var(--dsw-alias-label-primary,#e6e6e6);background:var(--dsw-alias-bg-layer-hover,rgba(255,255,255,.08))}
			.mm-btn:focus-visible,.mm-toggle:focus-visible,.mm-gear:focus-visible,.mm-strip:focus-visible{outline:2px solid var(--dsw-alias-interactive-focus,#4c8dff);outline-offset:1px}
			.mm-strip{display:inline-flex;flex-direction:column;align-items:stretch;gap:4px;padding:4px 9px 5px;border-radius:11px;border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.3));background:var(--dsw-alias-bg-layer-base,rgba(255,255,255,.04));color:var(--dsw-alias-label-secondary,#a8a8a8);font-size:10.5px;font-family:var(--dsw-alias-font-mono,ui-monospace,monospace);cursor:pointer;line-height:1}
			.mm-strip:hover{background:var(--dsw-alias-bg-layer-hover,rgba(255,255,255,.08));color:var(--dsw-alias-label-primary,#e6e6e6)}
			.mm-strip-row{display:inline-flex;align-items:center;gap:8px}
			.mm-strip b{color:var(--dsw-alias-label-primary,#e6e6e6);font-weight:600}
			.mm-strip-vram{display:block;height:2px;border-radius:2px;background:var(--dsw-alias-border-subtle,rgba(127,127,127,.25));overflow:hidden}
			.mm-strip-vram-fill{display:block;height:100%;background:var(--dsw-alias-interactive-success,#2ea043)}
			.mm-pop{position:fixed;z-index:1000;background:var(--dsw-alias-bg-layer-base,#1b1b22);border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.35));border-radius:12px;box-shadow:0 8px 30px rgba(0,0,0,.35);padding:14px;color:var(--dsw-alias-label-primary,#e8e8e8);font-size:13px;font-family:inherit;width:340px;max-width:calc(100vw - 16px)}
			.mm-pop-settings{width:480px;max-height:min(78vh,calc(100vh - 16px));overflow:auto}
			.mm-pop-title{font-size:13px;font-weight:600;margin-bottom:8px}
			.mm-pop-body{font-size:12px;color:var(--dsw-alias-label-secondary,#a8a8a8);margin-bottom:10px}
			.mm-pop-actions{display:flex;justify-content:flex-end;gap:8px}
			.mm-btn{padding:4px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.3));background:transparent;color:var(--dsw-alias-label-secondary,#a8a8a8);font-size:12px;font-family:inherit;cursor:pointer;line-height:1.4}
			.mm-btn:hover{color:var(--dsw-alias-label-primary,#eee);background:var(--dsw-alias-bg-layer-hover,rgba(255,255,255,.06))}
			.mm-btn:disabled{opacity:.5;cursor:default}
			.mm-btn-danger:hover{color:var(--dsw-alias-interactive-danger,#e5534b);border-color:var(--dsw-alias-interactive-danger,#e5534b)}
			.mm-btn-primary{color:var(--dsw-alias-interactive-success,#2ea043);border-color:var(--dsw-alias-interactive-success,#2ea043)}
			.mm-btn-primary:hover{background:var(--dsw-alias-bg-layer-hover,rgba(255,255,255,.06))}
			.mm-toast{position:fixed;z-index:1001;padding:7px 14px;border-radius:10px;font-size:12px;font-family:inherit;background:var(--dsw-alias-bg-layer-base,#1b1b22);border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.35));box-shadow:0 6px 24px rgba(0,0,0,.35);color:var(--dsw-alias-label-primary,#e8e8e8);max-width:calc(100vw - 16px)}
			.mm-toast-error{border-color:var(--dsw-alias-interactive-danger,#e5534b);color:var(--dsw-alias-interactive-danger,#e5534b)}
			.mm-form{display:flex;flex-direction:column;gap:8px}
			.mm-form-section{font-size:10.5px;font-weight:600;color:var(--dsw-alias-label-tertiary,#8a8a8a);text-transform:uppercase;letter-spacing:.4px;margin-top:6px}
			.mm-form-row{display:flex;flex-direction:column;gap:3px}
			.mm-form-row-check{flex-direction:row;align-items:center;gap:8px}
			.mm-form-label{font-size:12px;color:var(--dsw-alias-label-secondary,#a8a8a8)}
			.mm-check{display:inline-flex;align-items:center;gap:8px;font-size:12.5px;color:var(--dsw-alias-label-primary,#e8e8e8);cursor:pointer}
			.mm-input{width:100%;box-sizing:border-box;padding:5px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.3));background:transparent;color:var(--dsw-alias-label-primary,#e8e8e8);font-size:12.5px;font-family:var(--dsw-alias-font-mono,ui-monospace,monospace)}
			.mm-input:focus{outline:none;border-color:var(--dsw-alias-interactive-focus,#4c8dff);box-shadow:0 0 0 1px var(--dsw-alias-interactive-focus,#4c8dff)}
			.mm-textarea{resize:vertical;min-height:44px}
			.mm-form-hint{font-size:10.5px;color:var(--dsw-alias-label-tertiary,#8a8a8a)}
			.mm-form-actions{display:flex;justify-content:flex-end;margin-top:6px}
			.mm-monitor{display:flex;flex-direction:column;gap:12px;padding:4px 2px;container-type:inline-size}
			.mm-monitor-header{display:flex;align-items:center;gap:10px}
			.mm-monitor-model{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;font-family:var(--dsw-alias-font-mono,ui-monospace,monospace);color:var(--dsw-alias-label-secondary,#a8a8a8)}
			.mm-monitor-spacer{flex:1}
			.mm-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:12px}
			.mm-card{border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.25));border-radius:12px;padding:12px;display:flex;flex-direction:column;gap:10px;background:var(--dsw-alias-bg-layer-base,rgba(255,255,255,.02))}
			.mm-card-title{font-size:11px;font-weight:600;color:var(--dsw-alias-label-tertiary,#8a8a8a);text-transform:uppercase;letter-spacing:.4px}
			.mm-card-wide{grid-column:1 / -1}
			@container (min-width:532px){.mm-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.mm-card-wide{grid-column:span 2}}
			.mm-stats{display:flex;gap:14px;flex-wrap:wrap}
			.mm-stat{display:flex;flex-direction:column;gap:2px}
			.mm-stat-value{font-size:19px;font-weight:650;font-family:var(--dsw-alias-font-mono,ui-monospace,monospace);line-height:1.1}
			.mm-stat-label{font-size:10.5px;color:var(--dsw-alias-label-tertiary,#8a8a8a)}
			.mm-spark{width:100%;display:block}
			.mm-spark-empty{display:flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-tertiary,#8a8a8a);font-size:12px}
			.mm-row{display:flex;justify-content:space-between;gap:8px;font-size:12px}
			.mm-row-label{color:var(--dsw-alias-label-secondary,#a8a8a8)}
			.mm-row-value{font-family:var(--dsw-alias-font-mono,ui-monospace,monospace);color:var(--dsw-alias-label-primary,#e8e8e8)}
			.mm-bar{height:6px;border-radius:4px;background:var(--dsw-alias-border-subtle,rgba(127,127,127,.22));overflow:hidden}
			.mm-bar-fill{display:block;height:100%;border-radius:4px;transition:width .4s ease}
			@media (prefers-reduced-motion:reduce){.mm-spinner{animation-duration:1.6s}.mm-bar-fill{transition:none}.mm-dot-asleep{animation:none}}
			.mm-meta{display:flex;flex-wrap:wrap;gap:4px 12px;font-size:10.5px;color:var(--dsw-alias-label-tertiary,#8a8a8a)}
			.mm-meta-gpu-name{width:100%}
			.mm-speed{display:flex;gap:12px;flex-wrap:wrap}
			.mm-speed-col{display:flex;flex-direction:row;gap:8px;min-width:0;flex:1 1 96px;align-items:stretch}
			.mm-speed-vlabel{writing-mode:vertical-rl;transform:rotate(180deg);flex:none;display:flex;align-items:center;justify-content:center;font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary,#a8a8a8);text-transform:uppercase;letter-spacing:1.2px}
			.mm-speed-main{flex:1;display:flex;flex-direction:column;gap:4px;min-width:0}
			.mm-speed-value{display:flex;align-items:baseline;gap:4px;min-width:0}
			.mm-speed-num{font-size:17px;font-weight:650;font-family:var(--dsw-alias-font-mono,ui-monospace,monospace);line-height:1.1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:none}
			.mm-speed-unit{font-size:10.5px;color:var(--dsw-alias-label-tertiary,#8a8a8a);white-space:nowrap;min-width:0;overflow:hidden;text-overflow:ellipsis}
			.mm-speed-spark{flex:1;width:100%;min-height:52px}
			.mm-spark-fluid{height:100%}
			.mm-speed-sub{font-size:9.5px;line-height:1.3;color:var(--dsw-alias-label-tertiary,#8a8a8a);margin-top:5px;word-break:break-word}
			.mm-experts{position:relative;width:100%}
			.mm-hexmap{display:block;width:100%;height:auto}
			.mm-hexmap polygon{transition:fill 1.1s ease-in-out}
			@media (prefers-reduced-motion:reduce){.mm-hexmap polygon{transition:none}}
			.mm-hexfx{position:absolute;inset:0;width:100%;height:100%;pointer-events:none}
			.mm-experts-legend{font-size:10px;color:var(--dsw-alias-label-tertiary,#8a8a8a);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
			.mm-empty{font-size:12px;color:var(--dsw-alias-label-secondary,#a8a8a8);padding:6px 0}
			.mm-empty-hint{font-size:11px;color:var(--dsw-alias-label-tertiary,#8a8a8a);margin-top:3px}
			.mm-banner{display:flex;align-items:center;justify-content:space-between;gap:10px;border:1px solid var(--dsw-alias-interactive-danger,#e5534b);border-radius:8px;padding:6px 10px;color:var(--dsw-alias-interactive-danger,#e5534b);font-size:12px}
			.mm-banner-warn{border-color:var(--dsw-alias-interactive-warning,#c98a00);color:var(--dsw-alias-interactive-warning,#c98a00)}
			.mm-tab{padding:10px 12px}
			.mm-settings-section{padding:4px 0;max-width:560px}
			.mm-fallback{position:fixed;z-index:999;right:16px;top:64px;bottom:16px;width:430px;max-width:calc(100vw - 32px);display:flex;flex-direction:column;background:var(--dsw-alias-bg-layer-base,#1b1b22);border:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.35));border-radius:14px;box-shadow:0 12px 40px rgba(0,0,0,.45)}
			.mm-fallback-head{display:flex;align-items:center;justify-content:space-between;padding:10px 14px;border-bottom:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.25));font-size:13px;font-weight:600}
			.mm-fallback-body{overflow:auto;padding:10px 12px;flex:1}
		`;

		function ensureStyles(ctx) {
			ctx.effect(() => {
				const style = document.createElement("style");
				style.setAttribute("data-plugin-css", "@local/model-monitor");
				style.textContent = CSS;
				document.head.appendChild(style);
				return () => style.remove();
			}, "model-monitor: styles");
		}

		// ---------------- plugin entry ----------------

		function apply(ctx) {
			try {
				applyInner(ctx);
			} catch (error) {
				// A plugin fault must never take the whole web boot down.
				console.error("[model-monitor] activation failed:", error);
			}
		}

		function applyInner(ctx) {
			ensureStyles(ctx);

			// Locale registration; `t()` binds to the locale service when available.
			// The service expects a locale-id -> dictionary map ({ en: {...} }) and
			// validates keys as BCP 47 tags; dictionary keys themselves are matched
			// exactly (no dot traversal), so the flat dotted keys below are fine.
			if (ctx.locale) {
				try {
					ctx.effect(() => ctx.locale.register(NS, { en }), "model-monitor: locale");
				} catch (error) {
					console.error("[model-monitor] locale registration failed:", error);
				}
				if (typeof ctx.locale.bind === "function") {
					const bound = ctx.locale.bind(NS);
					t = (key) => {
						const value = bound(key);
						return typeof value === "string" ? value : (en[key] ?? key);
					};
				}
			}

			bindConfig();

			// Polling: status + metrics on the configured interval (gear icon,
			// pollSeconds); both pause while the page is hidden. The interval is
			// re-read every cycle so settings changes apply without a reload.
			ctx.effect(() => {
				void pollStatus();
				void pollMetrics();
				let stopped = false;
				let timer = 0;
				const loop = () => {
					if (stopped) return;
					if (!document.hidden) {
						void pollStatus();
						void pollMetrics();
					}
					const seconds = Math.min(60, Math.max(1, Number(configValue("pollSeconds", 3)) || 3));
					timer = setTimeout(loop, seconds * 1000);
				};
				timer = setTimeout(loop, Math.min(60, Math.max(1, Number(configValue("pollSeconds", 3)) || 3)) * 1000);
				return () => {
					stopped = true;
					clearTimeout(timer);
				};
			}, "model-monitor: polling");

			// Right sidebar services: wait for them via service injection when the
			// client context supports it; profiles without the right sidebar simply
			// keep the floating-panel fallback.
			const sidebar = { right: null, tabs: null };
			const registerSidebarTab = () => {
				ctx.effect(() => {
					try {
						return sidebar.tabs.register({
							id: "model-monitor",
							kind: TAB_KIND,
							title: () => t("monitor.title"),
							keepMounted: true,
						});
					} catch (error) {
						// A duplicate id/kind must not take the whole web boot down.
						console.error("[model-monitor] sidebar tab registration failed:", error);
						return undefined;
					}
				}, "model-monitor: sidebar tab");
				ctx.slots.inject("sidebar.right.pane.tab", () =>
					ctx.slots.register(
						{ name: "sidebar.right.pane.tab", key: "model-monitor", locale: NS },
						MonitorTabBody,
					),
				);
			};
			if (typeof ctx.inject === "function") {
				try {
					ctx.inject(["sidebarRightTabs", "sidebarRight"], (scope) => {
						sidebar.tabs = scope.sidebarRightTabs ?? null;
						sidebar.right = scope.sidebarRight ?? null;
						registerSidebarTab();
					});
				} catch (error) {
					console.error("[model-monitor] sidebar service injection failed:", error);
				}
			} else {
				sidebar.right = ctx.sidebarRight ?? null;
				sidebar.tabs = ctx.sidebarRightTabs ?? null;
				if (sidebar.tabs !== null && typeof sidebar.tabs.register === "function") registerSidebarTab();
			}

			const openMonitor = () => {
				if (sidebar.tabs !== null && sidebar.right !== null && typeof sidebar.right.openTab === "function") {
					try {
						sidebar.right.openTab(TAB_KIND);
						return;
					} catch {
						/* fall through to the floating panel */
					}
				}
				store.fallbackOpen = !store.fallbackOpen;
				emit();
			};

			// Dock group beside the built-in activity/usage stats.
			ctx.slots.inject(DOCK_SLOT, () =>
				ctx.slots.register(
					{ name: DOCK_SLOT, id: "model-monitor", order: 2, locale: NS },
					() => h(DockGroup, { onOpenMonitor: openMonitor }),
				),
			);

			// Floating pill for the new-chat (hero) view, where the session-scoped
			// composer dock is not mounted. shell.overlay is a root-scope additive
			// list slot; hero detection is DOM-based (root entries get no sessionId).
			ctx.slots.inject(OVERLAY_SLOT, () =>
				ctx.slots.register(
					{ name: OVERLAY_SLOT, id: "model-monitor-hero", locale: NS },
					() => h(HeroPill, null),
				),
			);

			// Settings page section (declaration-aware; appears whenever the
			// settings shell declares the slot).
			ctx.slots.inject("settings.section", () =>
				ctx.slots.register(
					{ name: "settings.section", id: "model-monitor", order: 25, label: () => t("nav"), locale: NS },
					SettingsSection,
				),
			);
			ctx.slots.inject("settings.section.icon", () =>
				ctx.slots.register(
					{ name: "settings.section.icon", key: "model-monitor", locale: NS },
					SettingsIcon,
				),
			);
		}

		return {
			inject: ["slots", "locale"],
			apply,
		};
	},
});