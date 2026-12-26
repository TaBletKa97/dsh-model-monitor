/**
 * Host half of the Model Monitor bundle.
 *
 * Everything that touches the machine lives here:
 *  - a status state machine (off / loading / online / error) driven by an
 *    optional health URL, an optional detection port, and the launch
 *    process this plugin itself spawned,
 *  - metric collection: GPU via `nvidia-smi`, CPU/RAM via the Node `os`
 *    module, per-process stats via a single batched PowerShell call, and
 *    model/context details from an OpenAI-compatible server when present,
 *  - same-origin HTTP routes under `/model-monitor/*` for the browser half,
 *  - start/stop actions for a fully configurable launch command (exe,
 *    script, or wrapper — the plugin knows nothing about any specific
 *    model server). Stopping is always a deliberate user action; closing
 *    DSH never touches the model.
 *
 * Portability: no machine-specific values and no third-party dependencies.
 * Configuration (launch command, arguments, health URL, detection port,
 * stop process names, stop command, poll interval, and GPU metrics)
 * is a plain object persisted as JSON under the DSH home
 * (`$DSH_HOME` or `~/.dsh`, directory `model-monitor/config.json`). The
 * browser half reads and writes it through the `/model-monitor/config`
 * route, so the settings UI works without any host settings service.
 *
 * @module @local/model-monitor
 */
import { spawn, execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import net from "node:net";

const MAX_PROGRESS_LINES = 200;
const HISTORY_POINTS = 120;
const PROGRESS_TAIL = 12;
const HEALTH_TIMEOUT_MS = 2500;
const PORT_TIMEOUT_MS = 1000;
const SLOW_INTERVAL_MS = 30000;
const NVIDIASMI_TIMEOUT_MS = 8000;
const POWERSHELL_TIMEOUT_MS = 15000;
const CONFIG_DIR_NAME = "model-monitor";
const CONFIG_FILE_NAME = "config.json";

/** Defaults for every configuration field. */
const DEFAULT_CONFIG = {
	launchCommand: "",
	launchArgs: "",
	launchWorkingDir: "",
	healthUrl: "",
	detectPort: 0,
	stopProcessNames: "",
	stopCommand: "",
	pollSeconds: 3,
	gpuMetrics: true,
};

/** Numeric parse tolerating nvidia-smi's `N/A` and empty fields. */
function num(value) {
	const n = Number(String(value ?? "").trim());
	return Number.isFinite(n) ? n : null;
}

/**
 * Resolve the DSH home the same way the harness does: an explicit
 * `$DSH_HOME` (when non-blank) wins, otherwise `~/.dsh`. Inlined here so the
 * plugin stays dependency-free and portable.
 */
function resolveDshHome() {
	const env = process.env.DSH_HOME;
	if (typeof env === "string" && env.trim() !== "") return env.trim();
	return join(os.homedir(), ".dsh");
}

function configFilePath() {
	return join(resolveDshHome(), CONFIG_DIR_NAME, CONFIG_FILE_NAME);
}

/**
 * Coerce an untrusted value to a finite number. Rejects null, "", and
 * non-numeric strings instead of letting Number() turn them into 0.
 */
function toFiniteNumber(value) {
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value === "string" && value.trim() !== "") {
		const n = Number(value);
		return Number.isFinite(n) ? n : null;
	}
	return null;
}

/** Detection port as a sane integer; anything outside 1–65535 means "off" (0). */
function normalizePort(value) {
	const n = Math.trunc(value);
	return n >= 1 && n <= 65535 ? n : 0;
}

/** Coerce an untrusted object into the known config shape, dropping extras. */
function sanitizeConfig(input) {
	const out = {};
	for (const key of Object.keys(DEFAULT_CONFIG)) {
		const value = input?.[key];
		const fallback = DEFAULT_CONFIG[key];
		if (typeof fallback === "number") {
			const n = toFiniteNumber(value);
			out[key] = n === null ? fallback : (key === "detectPort" ? normalizePort(n) : n);
		} else if (typeof fallback === "boolean") {
			out[key] = typeof value === "boolean" ? value : fallback;
		} else {
			out[key] = typeof value === "string" ? value : fallback;
		}
	}
	return out;
}

/**
 * Coerce only the keys present in a patch, so a partial update never resets
 * the fields it does not mention. Values of the wrong type are skipped.
 */
function sanitizePatch(input) {
	const out = {};
	if (input === null || typeof input !== "object") return out;
	for (const key of Object.keys(DEFAULT_CONFIG)) {
		if (!(key in input)) continue;
		const value = input[key];
		const fallback = DEFAULT_CONFIG[key];
		if (typeof fallback === "number") {
			const n = toFiniteNumber(value);
			if (n !== null) out[key] = key === "detectPort" ? normalizePort(n) : n;
		} else if (typeof fallback === "boolean") {
			if (typeof value === "boolean") out[key] = value;
		} else if (typeof value === "string") {
			out[key] = value;
		}
	}
	return out;
}

// ---------------- configuration store ----------------

/** In-memory configuration; lazily loaded from disk on first access. */
let configState = { ...DEFAULT_CONFIG };
let configLoaded = false;
/** Optional seed from the Cordis row config (lowest priority). */
let cordisSeed = null;

function loadConfig() {
	if (configLoaded) return;
	configLoaded = true;
	let merged = { ...DEFAULT_CONFIG };
	if (cordisSeed !== null) merged = { ...merged, ...sanitizeConfig(cordisSeed) };
	try {
		const path = configFilePath();
		if (existsSync(path)) {
			const parsed = JSON.parse(readFileSync(path, "utf8"));
			if (parsed !== null && typeof parsed === "object") {
				merged = { ...merged, ...sanitizeConfig(parsed) };
			}
		}
	} catch {
		/* unreadable or corrupt file — keep the merged defaults */
	}
	configState = merged;
}

function persistConfig() {
	try {
		const path = configFilePath();
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify(configState, null, 2), "utf8");
		return true;
	} catch {
		return false;
	}
}

/** A defensive copy of the current configuration. */
function getConfig() {
	loadConfig();
	return { ...configState };
}

/** Merge a patch into the configuration and persist it. */
function setConfig(patch) {
	loadConfig();
	configState = { ...configState, ...sanitizePatch(patch) };
	const ok = persistConfig();
	return { config: { ...configState }, ok };
}

/** Split a newline-separated argument blob into trimmed tokens. */
function splitArgs(blob) {
	return blob.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "");
}

/** Split a comma-separated process-name blob into safe tokens. */
function splitNames(blob) {
	return blob.split(",").map((name) => name.trim()).filter((name) => name !== "");
}

/** Quote a token for safe interpolation into a PowerShell single-quoted string. */
function psQuote(value) {
	return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * @param ctx Plugin context.
 * @param config Raw Cordis row config; used only as a seed when the JSON
 *   file does not exist yet (the file becomes the source of truth).
 */
export function apply(ctx, config) {
	cordisSeed = config !== null && typeof config === "object" ? config : null;
	/** Current configuration snapshot. */
	const cfg = () => getConfig();

	// ---------------- shared state ----------------

	/** The launch process spawned by this plugin, if any. */
	let tracked = null; // { pid, proc }
	let prevCpuSnapshot = null;
	let lastGpuErrorAt = 0;

	const state = {
		phase: "off", // off | loading | online | error
		starting: false,
		asleep: false,
		error: null,
		progress: [],
		modelId: null,
		gpu: null,
		gpuUnavailable: false,
		cpu: null,
		ram: null,
		model: null, // { id, nCtx, kvUsed, lastKvUsed, kvCapacity, tokS, livePrefill, prefillTokS, lastTokS, lastPromptTokens, lastOutputTokens, lastPromptMs, lastCachedPct, liveState, queueActive, queueDepth }
		tokHistory: [], // history.tok_s, capped at 60 points (nulls dropped)
		prefillHistory: [], // history.prefill_tok_s_mean, capped at 60 points
		expertsMap: null, // { total, tier, recent } — Basalt-style expert placement map
		history: [],
		updatedAt: 0,
	};

	function pushProgress(chunk) {
		for (const line of String(chunk).split(/\r?\n/)) {
			if (line.trim() === "") continue;
			state.progress.push(line);
		}
		if (state.progress.length > MAX_PROGRESS_LINES) {
			state.progress.splice(0, state.progress.length - MAX_PROGRESS_LINES);
		}
	}

	function childAlive() {
		return Boolean(tracked && tracked.proc.exitCode === null && tracked.proc.signalCode === null);
	}

	// ---------------- probes ----------------

	/** Fetch the health URL; returns null when unreachable. */
	async function probeHealth(url) {
		try {
			const response = await fetch(url, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
			let body = null;
			try {
				body = await response.json();
			} catch {
				body = null;
			}
			return { ok: response.ok, status: response.status, body };
		} catch {
			return null;
		}
	}

	/** True when something listens on the loopback port. */
	function probePort(port) {
		return new Promise((resolve) => {
			if (!port || port <= 0) {
				resolve(false);
				return;
			}
			const socket = net.connect({ host: "127.0.0.1", port });
			const settle = (value) => {
				socket.destroy();
				resolve(value);
			};
			socket.setTimeout(PORT_TIMEOUT_MS);
			socket.once("connect", () => settle(true));
			socket.once("timeout", () => settle(false));
			socket.once("error", () => settle(false));
		});
	}

	/**
	 * Status state machine:
	 *  - a health body with explicit loaded/loading fields wins (Basalt-style),
	 *  - a non-200 health answer means "server up, not ready yet" (loading),
	 *  - without a health URL, a listening port counts as online,
	 *  - our own launch process counts as loading until the above say otherwise.
	 */
	async function pollStatus() {
		const current = cfg();
		state.starting = childAlive();
		let phase = "off";
		if (current.healthUrl !== "") {
			const health = await probeHealth(current.healthUrl);
			if (health && health.ok) {
				const body = health.body ?? {};
				if (body.loading === true || body.loaded === false) phase = "loading";
				else phase = "online";
			} else if (health) {
				phase = "loading"; // server answers, but not ready
			}
		}
		if (phase === "off") {
			const portUp = await probePort(current.detectPort);
			if (portUp) phase = current.healthUrl !== "" ? "loading" : "online";
			else if (childAlive()) phase = "loading";
		}
		if (phase === "off" && state.error !== null) phase = "error";
		state.phase = phase;
		state.updatedAt = Date.now();
	}

	/** GPU sample via nvidia-smi (first GPU); null when unavailable. */
	function sampleGpu() {
		return new Promise((resolve) => {
			execFile(
				"nvidia-smi",
				[
					"--query-gpu=name,utilization.gpu,utilization.memory,temperature.gpu,memory.used,memory.total,power.draw,power.limit,fan.speed,pstate,clocks.current.graphics",
					"--format=csv,noheader,nounits",
				],
				{ windowsHide: true, timeout: NVIDIASMI_TIMEOUT_MS },
				(error, stdout) => {
					if (error || typeof stdout !== "string" || stdout.trim() === "") {
						resolve(null);
						return;
					}
					const first = stdout.trim().split(/\r?\n/)[0];
					const [name, util, memUtil, temp, memUsed, memTotal, powerDraw, powerLimit, fan, pstate, clock] = first.split(",").map((field) => field.trim());
					resolve({
						name: name || null,
						util: num(util),
						memUtil: num(memUtil),
						temp: num(temp),
						vramUsed: num(memUsed),
						vramTotal: num(memTotal),
						powerDraw: num(powerDraw),
						powerLimit: num(powerLimit),
						fan: num(fan),
						pstate: pstate || null,
						clock: num(clock),
					});
				},
			);
		});
	}

	/** CPU utilization percent from an os.cpus() idle-time delta. */
	function sampleCpu() {
		const cpus = os.cpus();
		let idle = 0;
		let total = 0;
		for (const cpu of cpus) {
			for (const key of Object.keys(cpu.times)) total += cpu.times[key];
			idle += cpu.times.idle;
		}
		const snapshot = { idle, total };
		const previous = prevCpuSnapshot;
		prevCpuSnapshot = snapshot;
		if (!previous) return null;
		const deltaTotal = snapshot.total - previous.total;
		if (deltaTotal <= 0) return null;
		const deltaIdle = snapshot.idle - previous.idle;
		return Math.round((1 - deltaIdle / deltaTotal) * 1000) / 10;
	}

	function sampleRam() {
		const total = os.totalmem();
		return { used: total - os.freemem(), total };
	}

	/** Base URL for optional model-info probes derived from the health URL. */
	function modelInfoBase(current) {
		if (current.healthUrl !== "") {
			try {
				return new URL(current.healthUrl).origin;
			} catch {
				return null;
			}
		}
		if (current.detectPort > 0) return `http://127.0.0.1:${current.detectPort}`;
		return null;
	}

	/** Keep finite numbers from a server series; drop junk, cap the tail length. */
	function sanitizeSeries(values, cap = 60) {
		if (!Array.isArray(values)) return [];
		const out = [];
		for (const value of values) {
			const parsed = num(value);
			if (parsed !== null && Number.isFinite(parsed)) out.push(parsed);
		}
		return out.length > cap ? out.slice(out.length - cap) : out;
	}

	/**
	 * Expert placement map: { total, tier, recent } with routed dropped (not
	 * needed by the UI and bulky). Returns null when the payload is missing or
	 * shape-invalid so the client can hide the column gracefully.
	 */
	function sanitizeExpertsMap(raw) {
		if (typeof raw !== "object" || raw === null) return null;
		if (!Array.isArray(raw.tier) || raw.tier.length === 0) return null;
		if (!Array.isArray(raw.recent) || raw.recent.length !== raw.tier.length) return null;
		const tier = raw.tier.map((value) => {
			const parsed = num(value);
			return parsed !== null && Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 2;
		});
		const recent = raw.recent.map((value) => {
			const parsed = num(value);
			return parsed !== null && Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
		});
		const total = num(raw.total);
		return { total: total !== null ? total : tier.length, tier, recent };
	}

	/**
	 * Model identity (changes rarely): /v1/models → id, asleep, n_ctx
	 * (OpenAI-compatible convention). Slow tick.
	 */
	async function pollModelIdentity(current) {
		const base = modelInfoBase(current);
		if (base === null) {
			state.modelId = null;
			state.model = null;
			state.tokHistory = [];
			state.prefillHistory = [];
			state.expertsMap = null;
			return;
		}
		try {
			const response = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
			if (response.ok) {
				const payload = await response.json();
				const entry = Array.isArray(payload?.data) ? payload.data[0] : null;
				if (entry) {
					state.modelId = typeof entry.id === "string" ? entry.id : state.modelId;
					state.asleep = entry.asleep === true;
					const nCtx = entry.meta?.n_ctx;
					const model = state.model ?? {};
					if (num(nCtx) !== null) model.nCtx = num(nCtx);
					state.model = model;
				}
			}
		} catch {
			/* endpoint absent — degrade silently */
		}
	}

	/**
	 * Live model state (changes while generating): /metrics → KV usage,
	 * instantaneous throughput, live state, slot queue (Basalt-style), plus
	 * the most recent finished request, tok_s / prefill history series and
	 * the expert placement map. Servers only report tok_s while a
	 * generation runs and release KV when idle, so the last-request numbers
	 * give the UI something meaningful to show in between. Metrics tick.
	 */
	async function pollLiveMetrics(current) {
		const base = modelInfoBase(current);
		if (base === null) return;
		try {
			const response = await fetch(`${base}/metrics`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
			if (response.ok) {
				const payload = await response.json();
				const live = payload?.live ?? {};
				const kv = live.kv ?? {};
				const slots = live.slots ?? {};
				const model = state.model ?? {};
				if (num(kv.used_tokens) !== null) {
					model.kvUsed = num(kv.used_tokens);
					// Basalt resets kv.used_tokens to 0 when idle; remember the
					// last non-zero value so the UI can keep showing the context.
					if (model.kvUsed > 0) model.lastKvUsed = model.kvUsed;
				}
				if (num(kv.capacity_tokens) !== null) model.kvCapacity = num(kv.capacity_tokens);
				// null while not generating — the UI falls back to lastTokS.
				model.tokS = num(live.tok_s);
				// live prefill mean; the UI falls back to the last request's rate.
				model.livePrefill = num(live.prefill_tok_s_mean);
				if (typeof live.state === "string") model.liveState = live.state;
				if (num(slots.active) !== null) model.queueActive = num(slots.active);
				if (num(slots.queue_depth) !== null) model.queueDepth = num(slots.queue_depth);
				state.tokHistory = sanitizeSeries(payload?.history?.tok_s);
				state.prefillHistory = sanitizeSeries(payload?.history?.prefill_tok_s_mean);
				state.expertsMap = sanitizeExpertsMap(payload?.experts_map);
				const requests = Array.isArray(payload?.requests) ? payload.requests : [];
				const last = requests.find((entry) => typeof entry === "object" && entry !== null) ?? null;
				if (last !== null) {
					if (num(last.decode_tok_s) !== null) model.lastTokS = num(last.decode_tok_s);
					if (num(last.prompt_tokens) !== null) model.lastPromptTokens = num(last.prompt_tokens);
					if (num(last.output_tokens) !== null) model.lastOutputTokens = num(last.output_tokens);
					if (num(last.prompt_ms) !== null) model.lastPromptMs = num(last.prompt_ms);
					// Basalt-style cache share of the newest prompt: reused / prompt_tokens.
					const reused = num(last.reused);
					model.lastCachedPct = (num(last.prompt_tokens) > 0 && reused !== null && reused > 0)
						? Math.round((reused / last.prompt_tokens) * 100)
						: null;
				}
				// Basalt "read rate": the tokens actually read from the prompt (those not
				// served from cache) over the read time. Pick the newest request that read
				// anything (readOf > 0) so the figure stays tied to the request the detail
				// line names. (Basalt uses a >=512-token MIN_READ; we relax it to >0 here.)
				const readOf = (entry) => (num(entry.prompt_tokens) || 0) - (num(entry.reused) || 0);
				const prefillReq = requests.find((entry) => typeof entry === "object" && entry !== null
					&& num(entry.prompt_ms) !== null && num(entry.prompt_ms) > 0
					&& readOf(entry) > 0);
				if (prefillReq !== undefined) {
					model.prefillTokS = readOf(prefillReq) / (num(prefillReq.prompt_ms) / 1000);
				}
				state.model = model;
			}
		} catch {
			/* endpoint absent — degrade silently */
		}
	}

	// ---------------- poll loops ----------------

	let statusInFlight = false;
	let metricsInFlight = false;
	let slowInFlight = false;

	async function statusTick() {
		if (statusInFlight) return;
		statusInFlight = true;
		try {
			await pollStatus();
		} catch {
			/* a failed probe keeps the previous phase */
		} finally {
			statusInFlight = false;
		}
	}

	async function metricsTick() {
		if (metricsInFlight) return;
		metricsInFlight = true;
		try {
			const current = cfg();
			state.cpu = sampleCpu();
			state.ram = sampleRam();
			if (current.gpuMetrics) {
				const now = Date.now();
				if (state.gpuUnavailable && now - lastGpuErrorAt < 60000) {
					/* back off after a failure; retry once a minute */
				} else {
					const gpu = await sampleGpu();
					if (gpu === null) {
						state.gpuUnavailable = true;
						lastGpuErrorAt = now;
					} else {
						state.gpuUnavailable = false;
						state.gpu = gpu;
					}
				}
			}
			await pollLiveMetrics(current);
			state.history.push({
				t: Date.now(),
				gpuUtil: state.gpu?.util ?? null,
				gpuTemp: state.gpu?.temp ?? null,
				vramUsed: state.gpu?.vramUsed ?? null,
				cpu: state.cpu,
			});
			if (state.history.length > HISTORY_POINTS) state.history.splice(0, state.history.length - HISTORY_POINTS);
			state.updatedAt = Date.now();
		} finally {
			metricsInFlight = false;
		}
	}

	async function slowTick() {
		if (slowInFlight) return;
		slowInFlight = true;
		try {
			const current = cfg();
			await pollModelIdentity(current);
		} finally {
			slowInFlight = false;
		}
	}

	// ---------------- start / stop ----------------

	/**
	 * Launch the configured command. PowerShell scripts get the standard
	 * `-NoProfile -ExecutionPolicy Bypass -File` preamble; anything else is
	 * spawned directly with the user's arguments. No shell interpolation.
	 */
	function startModel() {
		const current = cfg();
		if (current.launchCommand === "") {
			return { ok: false, message: "No launch command is configured." };
		}
		if (childAlive()) {
			return { ok: false, message: "The model is already starting or running." };
		}
		if (state.phase === "online" || state.phase === "loading") {
			return { ok: false, message: "The model is already running." };
		}
		state.error = null;
		state.progress = [];
		const command = current.launchCommand;
		const userArgs = splitArgs(current.launchArgs);
		let executable = command;
		let args = userArgs;
		if (/\.ps1$/i.test(command)) {
			executable = "powershell";
			args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", command, ...userArgs];
		} else if (!/^[^/\\]*$/.test(command) && !existsSync(command)) {
			return { ok: false, message: `Launch command not found: ${command}` };
		}
		let child;
		try {
			child = spawn(executable, args, {
				cwd: current.launchWorkingDir !== "" ? current.launchWorkingDir : undefined,
				// NOTE: no `detached` here. On Windows a detached Node child
				// silently never runs the script (powershell exits 0 without
				// executing -File). The model is only ever stopped by a
				// deliberate user action, never by the DSH host exiting.
				windowsHide: true,
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (error) {
			return { ok: false, message: `Launch failed: ${error.message}` };
		}
		const ref = { pid: child.pid, proc: child };
		tracked = ref;
		child.stdout?.on("data", (chunk) => pushProgress(chunk));
		child.stderr?.on("data", (chunk) => pushProgress(chunk));
		child.on("error", (error) => {
			if (tracked !== ref) return;
			state.error = `Launch failed: ${error.message}`;
		});
		child.on("exit", (code) => {
			// A stop we requested ourselves is not a launch failure.
			if (tracked !== ref) return;
			if (code !== 0 && code !== null) state.error = `Launch process exited with code ${code}.`;
		});
		return { ok: true, message: "Model start requested." };
	}

	/** PowerShell script covering process names, port owner, and extra command. */
	function buildStopScript(current) {
		const lines = ["$ErrorActionPreference='SilentlyContinue';"];
		const names = splitNames(current.stopProcessNames);
		if (names.length > 0) {
			lines.push(`Get-Process -Name ${names.map(psQuote).join(",")} | Stop-Process -Force;`);
		}
		if (current.detectPort > 0) {
			lines.push(
				`Get-NetTCPConnection -LocalPort ${current.detectPort} -State Listen | Select-Object -ExpandProperty OwningProcess -Unique | ForEach-Object { Stop-Process -Id $_ -Force };`,
			);
		}
		if (current.stopCommand !== "") lines.push(current.stopCommand, ";");
		return lines.join(" ");
	}

	/**
	 * Stop sequence: first our own launch process tree (a watcher script
	 * could otherwise relaunch the stack), then configured process names,
	 * then whatever owns the detection port, then the extra stop command.
	 */
	function stopModel() {
		const current = cfg();
		const hadTracked = childAlive();
		if (hadTracked) {
			const victim = tracked;
			// Untrack immediately: the stop is deliberate, so the child's exit
			// must not be recorded as a launch failure (which would flip the
			// pill to Error), and an immediate Start must not be refused by a
			// stale childAlive() window.
			tracked = null;
			state.error = null;
			if (process.platform === "win32") {
				spawn("taskkill", ["/F", "/T", "/PID", String(victim.pid)], { stdio: "ignore", windowsHide: true });
			} else {
				victim.proc.kill("SIGTERM");
			}
		}
		const script = buildStopScript(current);
		const trivial = script === "$ErrorActionPreference='SilentlyContinue';";
		if (!hadTracked && trivial) {
			return Promise.resolve({ ok: true, message: "Nothing to stop." });
		}
		if (trivial) {
			// Only our own launch tree: taskkill /T (or proc.kill) already
			// removes it together with all descendants, so no PowerShell step
			// is needed and none is spawned.
			return Promise.resolve({ ok: true, message: "Model stop requested." });
		}
		return new Promise((resolve) => {
			execFile(
				"powershell",
				["-NoProfile", "-Command", script],
				{ windowsHide: true, timeout: POWERSHELL_TIMEOUT_MS },
				(error) => {
					resolve({
						ok: true,
						message: error ? "Stop requested; some steps reported warnings." : "Model stop requested.",
					});
				},
			);
		});
	}

	// ---------------- HTTP routes ----------------

	function sendJson(res, payload, status = 200) {
		const body = JSON.stringify(payload);
		res.writeHead(status, {
			"content-type": "application/json; charset=utf-8",
			"content-length": Buffer.byteLength(body),
			"cache-control": "no-store",
		});
		res.end(body);
	}

	/**
	 * Origin guard for mutating routes; non-browser clients (no Origin) pass.
	 * The DSH desktop GUI runs under the private `dsh-app://` scheme, whose
	 * host never matches the loopback HTTP host header; that scheme (and any
	 * other app-private scheme) is trusted because external web pages cannot
	 * forge it. Plain http(s) origins must still match the Host header.
	 */
	const APP_ORIGIN_SCHEMES = new Set(["dsh-app:", "dsh:"]);
	function isSameOrigin(req) {
		const origin = req.headers.origin;
		if (origin === undefined) return true;
		try {
			const url = new URL(origin);
			if (APP_ORIGIN_SCHEMES.has(url.protocol)) return true;
			return url.host === req.headers.host;
		} catch {
			return false;
		}
	}

	function readBody(req, limit = 16 * 1024) {
		return new Promise((resolve, reject) => {
			let size = 0;
			const chunks = [];
			req.on("data", (chunk) => {
				size += chunk.length;
				if (size > limit) {
					reject(new Error("request body too large"));
					req.destroy();
					return;
				}
				chunks.push(chunk);
			});
			req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
			req.on("error", reject);
		});
	}

	ctx.inject(["webServer"], (child) => {
		child.effect(() => {
			const disposers = [];
			const register = (path, handler) => {
				disposers.push(child.webServer.register({ kind: "exact", path, handler }));
			};
			register("/model-monitor/status", (req, res) => {
				const current = cfg();
				sendJson(res, {
					phase: state.phase,
					starting: state.starting,
					asleep: state.asleep,
					error: state.error,
					modelId: state.modelId,
					progress: state.progress.slice(-PROGRESS_TAIL),
					configured: {
						launch: current.launchCommand !== "",
						health: current.healthUrl !== "",
						port: current.detectPort > 0,
					},
					baseUrl: modelInfoBase(current),
					updatedAt: state.updatedAt,
				});
			});
			register("/model-monitor/metrics", (req, res) => {
				const current = cfg();
				sendJson(res, {
					updatedAt: state.updatedAt,
					gpu: current.gpuMetrics ? state.gpu : null,
					gpuEnabled: current.gpuMetrics,
					gpuUnavailable: state.gpuUnavailable,
					cpu: state.cpu,
					ram: state.ram,
					model: state.model,
					tokHistory: state.tokHistory,
					prefillHistory: state.prefillHistory,
					expertsMap: state.expertsMap,
				});
			});
			register("/model-monitor/history", (req, res) => {
				sendJson(res, { points: state.history });
			});
			register("/model-monitor/config", (req, res) => {
				if (req.method === "GET") {
					sendJson(res, { config: getConfig() });
					return;
				}
				if (req.method !== "POST") {
					sendJson(res, { ok: false, message: "Method not allowed." }, 405);
					return;
				}
				if (!isSameOrigin(req)) {
					sendJson(res, { ok: false, message: "Cross-origin request rejected." }, 403);
					return;
				}
				readBody(req)
					.then((body) => {
						let patch;
						try {
							patch = JSON.parse(body).config;
						} catch {
							patch = null;
						}
						if (patch === null || typeof patch !== "object") {
							sendJson(res, { ok: false, message: "Invalid request body." }, 400);
							return;
						}
						const result = setConfig(patch);
						sendJson(res, { ok: result.ok, config: result.config, message: result.ok ? "Settings saved." : "Settings could not be persisted." }, result.ok ? 200 : 500);
					})
					.catch(() => sendJson(res, { ok: false, message: "Invalid request body." }, 400));
			});
			register("/model-monitor/action", async (req, res) => {
				if (req.method !== "POST") {
					sendJson(res, { ok: false, message: "Method not allowed." }, 405);
					return;
				}
				if (!isSameOrigin(req)) {
					sendJson(res, { ok: false, message: "Cross-origin request rejected." }, 403);
					return;
				}
				let action = "";
				try {
					const body = await readBody(req);
					action = String(JSON.parse(body).action ?? "");
				} catch {
					sendJson(res, { ok: false, message: "Invalid request body." }, 400);
					return;
				}
				if (action === "start") {
					const result = startModel();
					sendJson(res, result, result.ok ? 200 : 400);
					return;
				}
				if (action === "stop") {
					const result = await stopModel();
					// Refresh the phase right away so the UI snaps to Off.
					void pollStatus();
					sendJson(res, result);
					return;
				}
				sendJson(res, { ok: false, message: `Unknown action: ${action}` }, 400);
			});
			return () => {
				for (const dispose of disposers) dispose();
			};
		}, "model-monitor: http routes");
	});

	// ---------------- session commands ----------------

	ctx.inject(["commands"], (child) => {
		child.effect(() => {
			child.commands.register({
				name: "model-status",
				description: "Show model monitor status.",
				handler: async () => {
					await pollStatus();
					const lines = [`Model: ${state.phase}${state.starting ? " (starting)" : ""}${state.asleep ? ", asleep" : ""}`];
					if (state.modelId !== null) lines.push(`Model id: ${state.modelId}`);
					if (state.error !== null) lines.push(`Error: ${state.error}`);
					const tail = state.progress.slice(-3);
					for (const line of tail) lines.push(line);
					return { kind: "success", text: lines.join("\n") };
				},
			});
			child.commands.register({
				name: "model-start",
				description: "Start the model.",
				handler: async () => {
					const result = startModel();
					return { kind: result.ok ? "success" : "error", text: result.message };
				},
			});
			child.commands.register({
				name: "model-stop",
				description: "Stop the model.",
				handler: async () => {
					const result = await stopModel();
					void pollStatus();
					return { kind: result.ok ? "success" : "error", text: result.message };
				},
			});
		}, "model-monitor: session commands");
	});

	// ---------------- lifecycle ----------------

	ctx.effect(() => {
		let lastStatus = 0;
		let lastMetrics = 0;
		let lastSlow = 0;
		const timer = setInterval(() => {
			const now = Date.now();
			// Clamp defensively: the config file is hand-editable.
			const pollMs = Math.min(60, Math.max(1, Number(cfg().pollSeconds) || 3)) * 1000;
			if (now - lastStatus >= pollMs) {
				lastStatus = now;
				void statusTick();
			}
			if (now - lastMetrics >= pollMs) {
				lastMetrics = now;
				void metricsTick();
			}
			if (now - lastSlow >= SLOW_INTERVAL_MS) {
				lastSlow = now;
				void slowTick();
			}
		}, 1000);
		return () => {
			clearInterval(timer);
		};
	}, "model-monitor: lifecycle");
}