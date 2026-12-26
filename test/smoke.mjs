// Smoke test for @local/model-monitor (host half, index.js).
// Runs the plugin against a mock cordis context and a fake health server;
// verifies config persistence, the status state machine, routes, and
// commands. Uses an isolated temp DSH_HOME, so it never touches real data.
// Run with: npm test
import { apply } from "../index.js";
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";

const TMP_HOME = join(tmpdir(), `mm-host-test-${Date.now()}`);
process.env.DSH_HOME = TMP_HOME;
mkdirSync(TMP_HOME, { recursive: true });

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
	if (cond) { passed++; console.log(`  ok  - ${name}`); }
	else { failed++; console.log(`  FAIL- ${name}${extra ? ` :: ${extra}` : ""}`); }
}

// ---- mock cordis context ----
const routes = new Map();
const commands = new Map();
const effectCleanups = [];
function makeChild(services) {
	return {
		webServer: {
			register(route) {
				routes.set(route.path, route);
				return () => routes.delete(route.path);
			},
		},
		commands: {
			register(cmd) {
				commands.set(cmd.name, cmd);
				return () => commands.delete(cmd.name);
			},
		},
		settings: { configure() {} },
		effect(fn) {
			const disposer = fn();
			if (typeof disposer === "function") effectCleanups.push(disposer);
			return disposer;
		},
	};
}
const ctx = {
	config: {},
	fiber: {},
	inject(_services, cb) {
		cb(makeChild());
	},
	effect(fn) {
		const disposer = fn();
		if (typeof disposer === "function") effectCleanups.push(disposer);
		return disposer;
	},
	on() {},
	off() {},
	emit() {},
};

// ---- fake health server ----
let healthMode = "online"; // online | loading | down
const healthServer = http.createServer((req, res) => {
	if (healthMode === "down") {
		res.destroy();
		return;
	}
	if (healthMode === "loading") {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ status: "ok", loaded: false, loading: true, percent: 40 }));
		return;
	}
	res.writeHead(200, { "content-type": "application/json" });
	res.end(JSON.stringify({ status: "ok", loaded: true, loading: false, model: "qwen4", max_context: 262144 }));
});
await new Promise((resolve) => healthServer.listen(0, "127.0.0.1", resolve));
const healthPort = healthServer.address().port;
const healthUrl = `http://127.0.0.1:${healthPort}/health`;

// ---- helpers to call routes ----
function callRoute(path, method = "GET", body, origin = "http://localhost") {
	return new Promise((resolve, reject) => {
		const route = routes.get(path);
		if (!route) { reject(new Error(`route not registered: ${path}`)); return; }
		const chunks = [];
		const req = { method, headers: {}, on(ev, cb) { if (ev === "data") { if (body) this._body = body; } } };
		// Simple req stub: feed body synchronously.
		const reqStub = {
			method,
			headers: method === "POST" ? { origin, host: "localhost" } : {},
			on(event, handler) {
				if (event === "data" && body !== undefined) {
					setImmediate(() => handler(Buffer.from(body)));
				}
				if (event === "end") setImmediate(() => handler());
				return reqStub;
			},
			destroy() {},
		};
		const res = {
			statusCode: 0,
			headers: null,
			writeHead(code, hdrs) { this.statusCode = code; this.headers = hdrs; },
			end(payload) {
				resolve({ status: this.statusCode, headers: this.headers, body: payload ? JSON.parse(payload) : null });
			},
		};
		try {
			const result = route.handler(reqStub, res);
			if (result && typeof result.then === "function") result.catch(reject);
		} catch (err) { reject(err); }
	});
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
	console.log("== apply() ==");
	apply(ctx, {});
	check("registers 5 routes", routes.size === 5, `got ${routes.size}: ${[...routes.keys()].join(", ")}`);
	check("registers 3 commands", commands.size === 3, `got ${commands.size}: ${[...commands.keys()].join(", ")}`);
	check("all expected routes present",
		["/model-monitor/status", "/model-monitor/metrics", "/model-monitor/history", "/model-monitor/config", "/model-monitor/action"].every((p) => routes.has(p)));

	console.log("== config defaults ==");
	let cfg = await callRoute("/model-monitor/config");
	check("config GET ok", cfg.status === 200, JSON.stringify(cfg));
	check("default launchCommand empty", cfg.body.config.launchCommand === "");
	check("default pollSeconds 3", cfg.body.config.pollSeconds === 3);
	check("default gpuMetrics true", cfg.body.config.gpuMetrics === true);
	check("stopOnExit removed from defaults", cfg.body.config.stopOnExit === undefined);
	check("config file not created before first save", !existsSync(join(TMP_HOME, "model-monitor", "config.json")));

	console.log("== config persist ==");
	const patch = { launchCommand: "C:\\Models\\run.ps1", healthUrl, detectPort: healthPort, stopProcessNames: "basalt", pollSeconds: 1 };
	cfg = await callRoute("/model-monitor/config", "POST", JSON.stringify({ config: patch }));
	check("config POST ok", cfg.status === 200 && cfg.body.ok === true, JSON.stringify(cfg));
	const file = join(TMP_HOME, "model-monitor", "config.json");
	check("config file written", existsSync(file));
	const onDisk = JSON.parse(readFileSync(file, "utf8"));
	check("file has launchCommand", onDisk.launchCommand === "C:\\Models\\run.ps1");
	check("file has detectPort", onDisk.detectPort === healthPort);
	cfg = await callRoute("/model-monitor/config");
	check("GET reflects saved launchCommand", cfg.body.config.launchCommand === "C:\\Models\\run.ps1");
	check("GET reflects saved pollSeconds", cfg.body.config.pollSeconds === 1);
	// unknown keys dropped
	cfg = await callRoute("/model-monitor/config", "POST", JSON.stringify({ config: { bogus: "x", launchWorkingDir: "C:\\w" } }));
	check("unknown key dropped, known key kept", cfg.body.config.bogus === undefined && cfg.body.config.launchWorkingDir === "C:\\w");
	// invalid numerics rejected, not coerced to 0
	await callRoute("/model-monitor/config", "POST", JSON.stringify({ config: { detectPort: "", pollSeconds: null } }));
	cfg = await callRoute("/model-monitor/config");
	check("invalid numeric patch dropped", cfg.body.config.detectPort === healthPort && cfg.body.config.pollSeconds === 1, JSON.stringify(cfg.body.config));
	// out-of-range port normalized to 0 (off)
	await callRoute("/model-monitor/config", "POST", JSON.stringify({ config: { detectPort: 99999 } }));
	cfg = await callRoute("/model-monitor/config");
	check("out-of-range detectPort normalized to 0", cfg.body.config.detectPort === 0, JSON.stringify(cfg.body.config));

	console.log("== status: online ==");
	healthMode = "online";
	await sleep(1600); // pollSeconds=1 → a status tick ran
	let st = await callRoute("/model-monitor/status");
	check("phase online with loaded health", st.body.phase === "online", `phase=${st.body.phase}`);
	check("configured.launch true", st.body.configured.launch === true);
	check("baseUrl derived from health URL", st.body.baseUrl === `http://127.0.0.1:${healthPort}`, `baseUrl=${st.body.baseUrl}`);

	console.log("== status: loading ==");
	healthMode = "loading";
	await sleep(1600);
	st = await callRoute("/model-monitor/status");
	check("phase loading with loading health", st.body.phase === "loading", `phase=${st.body.phase}`);

	console.log("== status: off (health down, no port match) ==");
	healthMode = "down";
	// point detection at a dead port so port probe fails too
	await callRoute("/model-monitor/config", "POST", JSON.stringify({ config: { detectPort: 1, healthUrl: "http://127.0.0.1:1/health" } }));
	await sleep(1600);
	st = await callRoute("/model-monitor/status");
	check("phase off when nothing listening", st.body.phase === "off", `phase=${st.body.phase}`);

	console.log("== start guard ==");
	await callRoute("/model-monitor/config", "POST", JSON.stringify({ config: { launchCommand: "" } }));
	let act = await callRoute("/model-monitor/action", "POST", JSON.stringify({ action: "start" }));
	check("start with empty command errors", act.status === 400 && act.body.ok === false, JSON.stringify(act));

	console.log("== stop with nothing configured ==");
	await callRoute("/model-monitor/config", "POST", JSON.stringify({ config: { stopProcessNames: "", detectPort: 0, stopCommand: "" } }));
	act = await callRoute("/model-monitor/action", "POST", JSON.stringify({ action: "stop" }));
	check("stop with nothing to stop is ok", act.status === 200 && act.body.ok === true, JSON.stringify(act));

	console.log("== origin guard ==");
	act = await callRoute("/model-monitor/action", "POST", JSON.stringify({ action: "probe" }), "http://evil.example");
	check("cross-origin POST rejected with 403", act.status === 403, `got ${act.status}`);
	act = await callRoute("/model-monitor/action", "POST", JSON.stringify({ action: "probe" }), "dsh-app://app");
	check("dsh-app GUI origin accepted", act.status !== 403, `got ${act.status}`);

	console.log("== commands ==");
	const statusCmd = await commands.get("model-status").handler({});
	check("model-status command returns success", statusCmd.kind === "success" && /Model:/.test(statusCmd.text), JSON.stringify(statusCmd));
} catch (err) {
	failed++;
	console.log("  ERROR- harness threw:", err && err.stack ? err.stack : err);
} finally {
	for (const cleanup of effectCleanups) {
		try { cleanup(); } catch { /* ignore */ }
	}
	healthServer.close();
	rmSync(TMP_HOME, { recursive: true, force: true });
}

console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);