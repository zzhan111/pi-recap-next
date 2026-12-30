import assert from "node:assert/strict";
import { test, mock, after } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { readFile } from "node:fs/promises";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import {
	createAgentSession, createEventBus, createExtensionRuntime, ExtensionRunner, ModelRegistry, ModelRuntime, SessionManager, SettingsManager, getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { AssistantMessageEventStream, InMemoryCredentialStore, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { getKeybindings, setKeybindings, Key, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import activate from "../extensions/recap/index.ts";
import { approxTokens, formatRecap, makeContext, parseRecap, selectExcerpts, terminalText } from "../extensions/recap/core.ts";

const { loadExtensionFromFactory } = await import(new URL("./core/extensions/loader.js",
	import.meta.resolve("@earendil-works/pi-coding-agent")));
const { KeybindingsManager: NativeKeybindings } = await import(new URL("./core/keybindings.js",
	import.meta.resolve("@earendil-works/pi-coding-agent")));
const { InteractiveMode } = await import(new URL("./modes/interactive/interactive-mode.js",
	import.meta.resolve("@earendil-works/pi-coding-agent")));
const answer = () => fauxAssistantMessage('{"stop":"测试已完成","next":"检查差异"}');
const flush = async () => { await turn(); };

const agentDir = join(tmpdir(), "virtual-recap-agent");
const configPath = join(agentDir, "keybindings.json");
const recapPath = join(agentDir, "recap.json");
let recapText;
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
let configText;
const reads = [];
const originalRead = fs.readFileSync;
const originalExists = fs.existsSync;
mock.method(fs, "readFileSync", (path, ...args) => {
	if (path === recapPath) {
		if (recapText === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" });
		return recapText;
	}
	if (path !== configPath) return originalRead(path, ...args);
	reads.push(path);
	if (configText instanceof Error) throw configText;
	if (configText === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" });
	return configText;
});
mock.method(fs, "existsSync", (path) => path === configPath ? configText !== undefined : originalExists(path));
for (const method of ["writeFileSync", "appendFileSync", "renameSync", "mkdirSync", "unlinkSync"]) {
	const original = fs[method];
	mock.method(fs, method, (path, ...args) => {
		assert.ok(!String(path).startsWith(agentDir), `unexpected ${method} at ${path}`);
		return original(path, ...args);
	});
}
syncBuiltinESMExports();
after(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	mock.restoreAll();
	syncBuiltinESMExports();
});

async function host({ empty = false, missing = false, real = false, config = undefined, recap = undefined, current = false, provider = "deepseek" } = {}) {
	configText = config;
	recapText = recap;
	const sm = SessionManager.inMemory("/recap-test");
	if (!empty) sm.appendMessage({ role: "user", content: "完成测试后检查差异", timestamp: 0 });
	const faux = fauxProvider({ provider, models: missing ? [{ id: "other" }] : [{ id: "deepseek-flash" }, { id: "other" }] });
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	const registry = new ModelRegistry(modelRuntime);
	const calls = [];
	if (!real) registry.streamSimple = (model, context, options) => {
		const stream = new AssistantMessageEventStream();
		calls.push({ model, context, options, stream });
		return stream;
	};
	const runtime = createExtensionRuntime();
	const extension = await loadExtensionFromFactory(activate, "/recap-test", createEventBus(), runtime);
	const runner = new ExtensionRunner([extension], runtime, "/recap-test", sm, registry);
	let idle = true;
	let pending = false;
	let widget;
	let color = "";
	const warnings = [];
	const draws = [];
	const placements = [];
	const forbidden = () => { throw new Error("Main session action forbidden"); };
	runner.bindCore(runtime, {
		getModel: current ? () => registry.find(provider, "other") : forbidden, getScopedModels: () => [], isIdle: () => idle,
		isProjectTrusted: () => false, getSignal: forbidden, abort: forbidden,
		hasPendingMessages: () => pending, shutdown: forbidden, getContextUsage: forbidden,
		compact: forbidden, getSystemPrompt: forbidden,
	});
	runner.setUIContext({
		...runner.getUIContext(),
		setWidget(key, factory, options) {
			assert.equal(key, "recap");
			if (factory) {
				assert.equal(typeof factory, "function");
				placements.push(options.placement);
				widget = factory({}, { fg: (_name, text) => color ? `\x1b[${color}m${text}\x1b[0m` : text });
			} else widget = undefined;
			draws.push(widget?.render(80));
		},
		notify(text) { warnings.push(text); },
	}, "tui");
	const errors = [];
	runner.onError((error) => errors.push(error));
	return {
		sm, registry, modelRuntime, runtime, faux, calls, runner, extension, warnings, draws, errors, placements,
		press: (key = "alt+r") => extension.shortcuts.get(key)?.handler(runner.createContext()),
		emit: (type, extra = {}) => runner.emit({ type, ...extra }),
		beforeStart: () => extension.handlers.get("before_agent_start")[0]({}, runner.createContext()),
		line: (width = 80) => widget?.render(width),
		settle: async (response = answer(), index = calls.length - 1) => { calls[index].stream.end(response); await flush(); },
		busy: (value) => { idle = !value; },
		pending: (value) => { pending = value; },
		color: (value) => { color = value; widget?.invalidate(); },
	};
}

test("default shortcut is explicit, shows marked content, retracts, then requests fresh data", async () => {
	const h = await host();
	assert.equal(h.line(), undefined);
	assert.deepEqual([...h.extension.commands.keys()], []);
	assert.deepEqual([...h.extension.flags.keys()], []);
	assert.deepEqual([...h.extension.shortcuts.keys()], ["alt+r"]);
	await h.emit("session_start", { reason: "startup" });
	await h.emit("agent_settled");
	await flush();
	assert.equal(h.calls.length, 0);
	h.press();
	assert.deepEqual(h.line(), ["↳ recap 正在回顾…"]);
	assert.equal(h.calls.length, 1);
	await h.settle();
	assert.deepEqual(h.line(), ["↳ recap 停在 测试已完成 · 下一步 检查差异"]);
	h.color("31");
	assert.match(h.line()[0], /^\x1b\[31m/);
	h.color("32");
	assert.match(h.line()[0], /^\x1b\[32m/);
	h.press();
	assert.equal(h.line(), undefined);
	assert.equal(h.calls.length, 1);
	h.press();
	assert.equal(h.calls.length, 2);
	await h.settle();
	await h.emit("session_shutdown", { reason: "quit" });
	assert.equal(h.line(), undefined);
	assert.deepEqual(h.errors, []);
});

test("repeated keys cancel but retain ownership until the stale request drains", async () => {
	const h = await host();
	h.press();
	assert.deepEqual(h.line(), ["↳ recap 正在回顾…"]);
	h.press();
	assert.equal(h.calls[0].options.signal.aborted, true);
	assert.equal(h.line(), undefined);
	for (let i = 0; i < 20; i++) h.press();
	assert.equal(h.calls.length, 1);
	const draws = h.draws.length;
	await h.settle();
	assert.equal(h.draws.length, draws);
	assert.equal(h.line(), undefined);
	h.press();
	assert.equal(h.calls.length, 2);
	await h.settle();
	assert.deepEqual(h.line(), ["↳ recap 停在 测试已完成 · 下一步 检查差异"]);
	h.press();
});

for (const event of ["agent_start", "session_before_switch", "session_before_fork", "session_before_tree",
	"session_tree", "session_before_compact", "session_compact", "session_start", "before_agent_start"]) {
	test(`${event} clears visible and loading recaps without a late redraw`, async () => {
		const h = await host();
		const emit = () => event === "before_agent_start" ? h.beforeStart() : h.emit(event);
		h.press();
		await h.settle();
		assert.deepEqual(h.line(), ["↳ recap 停在 测试已完成 · 下一步 检查差异"]);
		await emit();
		assert.equal(h.line(), undefined);
		h.press();
		assert.deepEqual(h.line(), ["↳ recap 正在回顾…"]);
		await emit();
		assert.equal(h.line(), undefined);
		assert.equal(h.calls[1].options.signal.aborted, true);
		const draws = h.draws.length;
		await h.settle();
		assert.equal(h.draws.length, draws);
		assert.equal(h.line(), undefined);
		assert.deepEqual(h.errors, []);
	});
}

for (const reason of ["quit", "reload", "new", "resume", "fork"]) {
	test(`shutdown ${reason} waits for cancellation drainage and tolerates stale context`, async () => {
		const h = await host();
		h.press();
		assert.deepEqual(h.line(), ["↳ recap 正在回顾…"]);
		let ended = false;
		const shutdown = h.emit("session_shutdown", { reason }).then(() => { ended = true; });
		assert.equal(h.line(), undefined);
		assert.equal(h.calls[0].options.signal.aborted, true);
		h.runner.invalidate("old context");
		h.sm.getSessionId = () => { throw new Error("Old manager accessed"); };
		await flush();
		assert.equal(ended, false);
		const draws = h.draws.length;
		await h.settle();
		await shutdown;
		assert.equal(ended, true);
		assert.equal(h.draws.length, draws);
		assert.deepEqual(h.errors, []);
	});
}

test("leaf and session changes without an event still reject stale answers", async () => {
	for (const change of ["leaf", "session"]) {
		const h = await host();
		h.press();
		assert.deepEqual(h.line(), ["↳ recap 正在回顾…"]);
		if (change === "leaf") h.sm.appendMessage({ role: "user", content: "changed", timestamp: 0 });
		else h.sm.getSessionId = () => "different-session";
		await h.settle();
		assert.equal(h.line(), undefined);
		h.press();
		await h.settle();
		assert.deepEqual(h.line(), ["↳ recap 停在 测试已完成 · 下一步 检查差异"]);
		h.press();
	}
});

test("empty, unavailable, busy, and pending sessions do not request, and remain retryable", async () => {
	for (const option of ["empty", "missing", "busy", "pending"]) {
		const h = await host({ empty: option === "empty", missing: option === "missing" });
		if (option === "busy") h.busy(true);
		if (option === "pending") h.pending(true);
		h.press();
		assert.equal(h.calls.length, 0);
		assert.equal(h.line(), undefined);
		if (option === "missing") {
			assert.match(h.warnings[0], /deepseek\/deepseek-flash/);
			continue;
		}
		// A key press that does nothing must say why.
		assert.match(h.warnings[0] ?? "", option === "empty" ? /还没有可回顾的对话/ : /空闲时使用/, option);
		h.busy(false);
		h.pending(false);
		if (option === "empty") h.sm.appendMessage({ role: "user", content: "next", timestamp: 0 });
		h.press();
		await h.settle();
		assert.deepEqual(h.line(), ["↳ recap 停在 测试已完成 · 下一步 检查差异"]);
		h.press();
	}
});

test("all unsuccessful stop reasons and malformed responses clear loading and allow retry", async () => {
	const responses = [
		...["pending", "length", "toolUse", "error", "aborted", "deferred"].map((stopReason) => ({ ...answer(), stopReason })),
		fauxAssistantMessage(""), fauxAssistantMessage("prefix {}"),
		...[null, [], { stop: 1, next: "x" }, { stop: "x", next: false }, { stop: "x" },
			{ stop: "\x1b[2J\u202e", next: "x" }].map((value) => fauxAssistantMessage(JSON.stringify(value))),
		fauxAssistantMessage('{"stop":" ","next":"x"}'),
		fauxAssistantMessage('{"stop":"x","next":"y","extra":"z"}'),
		fauxAssistantMessage('{"stop":"' + "x".repeat(4096) + '","next":"y"}'),
		{ ...answer(), content: [...answer().content, { type: "toolCall", id: "a", name: "write", arguments: {} }] },
	];
	const h = await host();
	for (const response of responses) {
		h.press();
		assert.deepEqual(h.line(), ["↳ recap 正在回顾…"]);
		await h.settle(response);
		assert.equal(h.line(), undefined);
	}
	assert.equal(h.warnings.length, responses.length);
	h.press();
	await h.settle();
	assert.deepEqual(h.line(), ["↳ recap 停在 测试已完成 · 下一步 检查差异"]);
	h.press();
});

test("synchronous setup and asynchronous request failures both release ownership", async () => {
	const h = await host();
	const streamSimple = h.registry.streamSimple;
	h.registry.streamSimple = () => { throw new Error("secret provider detail"); };
	h.press();
	await flush();
	assert.equal(h.line(), undefined);
	assert.deepEqual(h.warnings, ["回顾失败，可再次使用回顾快捷键重试"]);
	h.registry.streamSimple = () => ({ result: () => Promise.reject(new Error("network failure")) });
	h.press();
	await flush();
	assert.equal(h.line(), undefined);
	assert.equal(h.warnings.length, 2);
	h.registry.streamSimple = streamSimple;
	h.press();
	await h.settle();
	assert.deepEqual(h.line(), ["↳ recap 停在 测试已完成 · 下一步 检查差异"]);
	h.press();
});

test("local deadline clears immediately, aborts, and does not free an unresolved request", async () => {
	const h = await host();
	mock.timers.enable({ apis: ["setTimeout"] });
	try {
		h.press();
		assert.deepEqual(h.line(), ["↳ recap 正在回顾…"]);
		mock.timers.tick(20_000);
		assert.equal(h.line(), undefined);
		assert.equal(h.calls[0].options.signal.aborted, true);
		h.press();
		assert.equal(h.calls.length, 1);
		await h.settle();
		h.press();
		await h.settle();
		mock.timers.tick(40_000);
		assert.deepEqual(h.line(), ["↳ recap 停在 测试已完成 · 下一步 检查差异"]);
		h.press();
	} finally { mock.timers.reset(); }
});

test("actual current-branch projection honors edits and excludes all other channels", async () => {
	const h = await host({ empty: true });
	const root = h.sm.appendMessage({ role: "user", content: "ROOT", timestamp: 0 });
	h.sm.appendMessage({ role: "user", content: "ABANDONED", timestamp: 0 });
	h.sm.branch(root);
	h.sm.appendMessage({ role: "system", content: "SYSTEM", timestamp: 0 });
	const replaced = h.sm.appendMessage({ role: "user", content: "PRIVATE", timestamp: 0 });
	h.sm.appendContextEdit(replaced, { content: "REDACTED" });
	const omitted = h.sm.appendMessage({ role: "user", content: "OMITTED", timestamp: 0 });
	h.sm.appendContextEdit(omitted, null);
	h.sm.appendMessage({ role: "toolResult", toolCallId: "call", toolName: "bash", isError: false,
		content: [{ type: "text", text: "TOOL" }], timestamp: 0 });
	h.sm.appendMessage({ role: "bashExecution", command: "echo BASH", output: "BASH", cancelled: false,
		truncated: false, exitCode: 0, timestamp: 0 });
	h.sm.appendCustomMessageEntry("custom", "CUSTOM", true);
	h.sm.appendMessage({ ...answer(), content: [
		{ type: "thinking", thinking: "THINKING", thinkingSignature: "SIGNATURE" },
		{ type: "toolCall", id: "b", name: "write", arguments: { secret: "ARGS" } },
		{ type: "text", text: "CURRENT" },
	] });
	h.sm.appendMessage({ role: "user", content: [{ type: "image", data: "IMAGE", mimeType: "image/png" }], timestamp: 0 });
	const before = h.sm.getEntries().length;
	h.press();
	assert.deepEqual(h.calls[0].context.messages, [{ role: "user", timestamp: 0,
		content: '[{"role":"user","text":"ROOT"},{"role":"user","text":"REDACTED"},{"role":"assistant","text":"CURRENT"}]' }]);
	assert.deepEqual(h.calls[0].context.tools, []);
	assert.deepEqual(h.calls[0].model.id, "deepseek-flash");
	assert.equal(h.calls[0].options.maxTokens, 256);
	assert.equal(h.calls[0].options.maxRetries, 0);
	assert.equal(h.calls[0].options.toolChoice, "none");
	assert.equal(h.calls[0].options.reasoning, undefined);
	await h.settle();
	assert.equal(h.sm.getEntries().length, before);
	assert.deepEqual(h.line(), ["↳ recap 停在 测试已完成 · 下一步 检查差异"]);
	h.press();
	const leaf = h.sm.getLeafId();
	h.sm.branchWithSummary(leaf, "BRANCH_SUMMARY");
	assert.deepEqual(selectExcerpts(h.sm.buildSessionProjection().entries, 2048).map((e) => e.text), ["ROOT", "REDACTED", "CURRENT"]);
	h.sm.appendCompaction("COMPACTION_SUMMARY", null, 5000);
	h.sm.appendMessage({ role: "user", content: "AFTER_COMPACTION", timestamp: 0 });
	assert.deepEqual(selectExcerpts(h.sm.buildSessionProjection().entries, 2048), [{ role: "user", text: "AFTER_COMPACTION" }]);
});

test("missing facts have no fixed English answer and excerpts keep their original language", () => {
	for (const text of ["下一步尚未确定", "No next step has been agreed.", "次の手順はまだ決まっていません。"]) {
		const excerpts = [{ role: "user" as const, text }];
		const context = makeContext(excerpts);
		assert.doesNotMatch(context.systemPrompt, /"Not established"/u);
		assert.deepEqual(context.messages, [{ role: "user", content: JSON.stringify(excerpts), timestamp: 0 }]);
		assert.deepEqual(context.tools, []);
	}
});

test("input budgets account for CJK and escaped input without clipping valid output", async () => {
	assert.equal(approxTokens("abcd中文"), 3);
	for (const text of ["中文😀".repeat(3000), "x".repeat(30_000), "\u0000\n\\\"".repeat(3000)]) {
		const sm = SessionManager.inMemory("/recap-test");
		for (let i = 0; i < 20; i++) sm.appendMessage({ role: "user", content: text + "RECENT", timestamp: 0 });
		const excerpts = selectExcerpts(sm.buildSessionProjection().entries, 2048);
		assert.ok(excerpts.length >= 1 && excerpts.length <= 8);
		assert.ok(excerpts.every((e) => e.text.endsWith("RECENT")));
		assert.ok(approxTokens(makeContext(excerpts).messages[0].content) <= 2048);
		assert.deepEqual(selectExcerpts(sm.buildSessionProjection().entries, 0), []);
	}
	const recap = parseRecap(fauxAssistantMessage(JSON.stringify({ stop: "中".repeat(100), next: "a".repeat(400) })));
	assert.equal(recap.stop, "中".repeat(100));
	assert.equal(recap.next, "a".repeat(400));
});

test("terminal sanitation and natural wrapping preserve CJK, emoji and combining characters", async () => {
	const dirty = "\x1b[31m中\x1b[0m\n文\t\r😀é\x1b]8;;https://example.test\x07链接\x1b]8;;\x07\x1b_Ghidden\x1b\\\u202e";
	const recap = parseRecap(fauxAssistantMessage(JSON.stringify({ stop: dirty, next: dirty })));
	assert.deepEqual(recap, { stop: "中 文 😀é链接", next: "中 文 😀é链接" });
	assert.equal(terminalText("\x00\x07\x1b[2J\u0085\u2028\u2029"), "");
	assert.equal(formatRecap(recap), "↳ recap 停在 中 文 😀é链接 · 下一步 中 文 😀é链接");
	const h = await host();
	h.press();
	for (const width of [0, 1, 2, 8, 20, 80]) {
		const rows = h.line(width);
		assert.ok(rows.every((row) => visibleWidth(row) <= width));
		if (width < 2) assert.deepEqual(rows, []);
		else assert.equal(rows.join("").replace(/ /g, ""), "↳recap正在回顾…");
	}
	await h.settle(fauxAssistantMessage(JSON.stringify(recap)));
	for (const width of [80, 8, 0, 1, 2, 20, 80]) {
		const rows = h.line(width).map(stripTerminalSequences);
		assert.ok(rows.every((row) => visibleWidth(row) <= width));
		assert.doesNotMatch(rows.join(""), /[\x00-\x1f\x7f-\x9f\u2028\u2029]/u);
		if (width < 2) assert.deepEqual(rows, []);
		else assert.equal(rows.join("").replace(/ /g, ""), "↳recap停在中文😀é链接·下一步中文😀é链接");
	}
	h.press();
});

test("real registry and provider path completes without transcript injection or network", async () => {
	const h = await host({ real: true });
	const captured = Promise.withResolvers();
	h.faux.setResponses([(context, options, _state, model) => {
		captured.resolve({ context, options, model });
		return answer();
	}]);
	const before = h.sm.getEntries().length;
	h.press();
	const request = await captured.promise;
	assert.equal(request.model.id, "deepseek-flash");
	assert.equal(request.options.maxTokens, 256);
	assert.deepEqual(request.context.messages.at(-1), { role: "user", timestamp: 0,
		content: '[{"role":"user","text":"完成测试后检查差异"}]' });
	await flush();
	assert.deepEqual(h.line(), ["↳ recap 停在 测试已完成 · 下一步 检查差异"]);
	assert.equal(h.sm.getEntries().length, before);
	assert.equal(h.faux.state.callCount, 1);
	h.press();
});

test("a resolved promise cannot publish after a synchronous lifecycle invalidation", async () => {
	const h = await host();
	h.press();
	assert.deepEqual(h.line(), ["↳ recap 正在回顾…"]);
	h.calls[0].stream.end(answer());
	const invalidated = h.emit("agent_start");
	await invalidated;
	await flush();
	assert.equal(h.line(), undefined);
	h.press();
	await h.settle();
	assert.deepEqual(h.line(), ["↳ recap 停在 测试已完成 · 下一步 检查差异"]);
	h.press();
});

test("text-free projections and setup failures stay idle without requesting", async () => {
	const h = await host({ empty: true });
	h.sm.appendMessage({ role: "user", content: [{ type: "image", data: "image", mimeType: "image/png" }], timestamp: 0 });
	h.press();
	assert.equal(h.calls.length, 0);
	assert.equal(h.line(), undefined);
	const project = h.sm.buildSessionProjection;
	h.sm.buildSessionProjection = () => { throw new Error("private setup detail"); };
	h.press();
	assert.equal(h.calls.length, 0);
	assert.deepEqual(h.warnings, ["还没有可回顾的对话", "回顾失败，可再次使用回顾快捷键重试"]);
	h.sm.buildSessionProjection = project;
	h.sm.appendMessage({ role: "user", content: "先运行测试，再检查差异", timestamp: 0 });
	h.press();
	await h.settle();
	assert.deepEqual(h.line(), ["↳ recap 停在 测试已完成 · 下一步 检查差异"]);
	h.press();
});

test("known small models bound input and output, and unusable context fails closed", async () => {
	const h = await host();
	const model = h.registry.find("deepseek", "deepseek-flash");
	h.registry.find = () => ({ ...model, contextWindow: 1200, maxTokens: 64 });
	h.sm.appendMessage({ role: "user", content: "中文".repeat(3000), timestamp: 0 });
	h.press();
	assert.equal(h.calls[0].options.maxTokens, 64);
	assert.ok(approxTokens(h.calls[0].context.messages[0].content) <= 176);
	assert.deepEqual(h.line(), ["↳ recap 正在回顾…"]);
	await h.settle();
	h.press();
	h.registry.find = () => ({ ...model, contextWindow: 1000 });
	h.press();
	assert.equal(h.calls.length, 1);
	assert.equal(h.line(), undefined);
	h.registry.find = () => ({ ...model, maxTokens: 0 });
	h.press();
	assert.equal(h.calls[1].options.maxTokens, 256);
	await h.settle();
	assert.deepEqual(h.line(), ["↳ recap 停在 测试已完成 · 下一步 检查差异"]);
	h.press();
});

test("production modules contain no persistence, subprocess, commands, or idle scheduling", async () => {
	const source = await Promise.all(["index.ts", "core.ts"].map((name) => readFile(new URL("../extensions/recap/" + name, import.meta.url), "utf8")));
	const imports = source[0].match(/from "node:[^"]+"/g);
	assert.deepEqual(imports, ['from "node:fs"', 'from "node:path"']);
	for (const text of source) assert.doesNotMatch(text,
		/writeFile|appendFile|renameSync|unlinkSync|mkdirSync|child_process|spawn|execSync|registerCommand|registerFlag|sendMessage|sendUserMessage|appendEntry|agent_settled|setInterval|globalThis|settings\.json|RECAP_DEBUG/);
});

const fullRecap = {
	stop: "检查主会话当前分支上的真实文本并保留完整信息，不混入放弃分支或工具输出，完成必要验证后保留字段末尾停点全文。",
	next: "继续检查真实终端中的回顾提示布局，让文本在窄屏和宽屏自然换行，不再按列裁剪，也不要隐藏末尾下一步全文。",
};

test("recap loading and completed widgets belong above the editor", async () => {
	const h = await host();
	h.press();
	await h.settle();
	assert.deepEqual(h.placements, ["aboveEditor", "aboveEditor"]);
	h.press();
});

test("shortcut widget preserves the reported suffix while wrapping and resizing", async () => {
	const h = await host();
	h.press();
	await h.settle(fauxAssistantMessage(JSON.stringify({ stop: "Not established",
		next: "在真实终端按 alt+r 检查提示是否只占一行，然后再次按下确认收起。" })));
	const wide = ["↳ recap 停在 Not established · 下一步 在真实终端按 alt+r 检查提示是否只占一行，然后再次按下确认收起。"];
	for (const [width, expected] of [
		[133, wide],
		[40, ["↳ recap 停在 Not established · 下一步 在", "真实终端按 alt+r 检查提示是否只占一行，", "然后再次按下确认收起。"]],
		[67, ["↳ recap 停在 Not established · 下一步 在真实终端按 alt+r 检查提示是", "否只占一行，然后再次按下确认收起。"]],
		[133, wide],
	]) {
		h.color("31");
		assert.ok(h.line(width).every((row) => row.startsWith("\x1b[31m")));
		h.color("32");
		assert.ok(h.line(width).every((row) => row.startsWith("\x1b[32m")));
		const rows = h.line(width).map(stripTerminalSequences);
		assert.deepEqual(rows, expected);
		assert.ok(rows.every((row) => visibleWidth(row) <= width));
		assert.equal(rows.join("").match(/↳ recap/g).length, 1);
	}
	h.press();
});

test("valid complete generated clauses survive parsing and widget display", async () => {
	assert.deepEqual(parseRecap(fauxAssistantMessage(JSON.stringify(fullRecap))), fullRecap);
	const h = await host();
	h.press();
	await h.settle(fauxAssistantMessage(JSON.stringify(fullRecap)));
	const body = h.line(67).map(stripTerminalSequences).join("");
	assert.ok(body.includes(fullRecap.stop));
	assert.ok(body.includes(fullRecap.next));
	h.press();
});

const action = "extensions.recap.toggle";

test("factory reads only the existing agent-dir keybindings entry and registers its physical keys", async () => {
	const previous = getKeybindings();
	setKeybindings(new NativeKeybindings());
	try {
		const before = reads.length;
		const h = await host({ config: JSON.stringify({ [action]: "alt+x", "app.model.select": "ctrl+l", $schema: "ignored" }) });
		assert.equal(getAgentDir(), agentDir);
		assert.deepEqual(reads.slice(before), [configPath]);
		assert.deepEqual([...h.extension.shortcuts.keys()], ["alt+x"]);
		assert.equal(getKeybindings().getUserBindings()[action], undefined);
		h.press();
		assert.equal(h.calls.length, 0);
		h.press("alt+x");
		assert.equal(h.calls.length, 1);
		await h.settle();
		assert.deepEqual(h.line(), ["↳ recap 停在 测试已完成 · 下一步 检查差异"]);
		h.press("alt+x");
		assert.equal(h.line(), undefined);
	} finally { setKeybindings(previous); }
});

test("file boundary handles BOM, invalid values, missing data, duplicates and disabling without writes or requests", async () => {
	for (const [config, expected] of [
		[undefined, ["alt+r"]], [new Error("EACCES"), ["alt+r"]], ["{", ["alt+r"]],
		["null", ["alt+r"]], ["[]", ["alt+r"]], ['"alt+x"', ["alt+r"]],
		['{"unrelated":"alt+x"}', ["alt+r"]],
		['\uFEFF{"extensions.recap.toggle":"alt+x"}', ["alt+x"]],
		[JSON.stringify({ [action]: ["alt+x", "alt+x", "ctrl+shift+r"] }), ["alt+x", "ctrl+shift+r"]],
		[JSON.stringify({ [action]: ["+", "ctrl++", "pageUp"] }), ["+", "ctrl++", "pageUp"]],
		[JSON.stringify({ [action]: [] }), []],
		...[null, 4, {}, "Alt+x", "ctrl+ctrl+x", "alt+", " alt+x", "pageup", ["alt+x", "bad"]]
			.map((value) => [JSON.stringify({ [action]: value }), ["alt+r"]]),
	]) {
		const h = await host({ config });
		assert.deepEqual([...h.extension.shortcuts.keys()], expected, String(config));
		await h.emit("session_start", { reason: "startup" });
		await h.emit("agent_settled");
		assert.equal(h.calls.length, 0);
		assert.equal(h.line(), undefined);
	}
	const h = await host({ config: JSON.stringify({ [action]: "alt+x" }) });
	h.press("alt+x");
	await h.settle(fauxAssistantMessage("invalid"));
	assert.deepEqual(h.warnings, ["回顾失败，可再次使用回顾快捷键重试"]);
	h.press("alt+x");
	await h.settle();
	assert.deepEqual(h.line(), ["↳ recap 停在 测试已完成 · 下一步 检查差异"]);
	h.press("alt+x");
});

test("factory key grammar agrees with the installed host loader", async () => {
	const permutations = (prefix = []) => [prefix, ...["ctrl", "shift", "alt", "super"]
		.filter((modifier) => !prefix.includes(modifier)).flatMap((modifier) => permutations([...prefix, modifier]))];
	const bases = [...new Set([...Object.values(Key).filter((key) => typeof key === "string"), ..."abcdefghijklmnopqrstuvwxyz0123456789"])];
	const samples = permutations().flatMap((modifiers) => bases.map((base) => [...modifiers, base].join("+")));
	samples.push(null, {}, 1, "", "CTRL+x", "ctrl+ctrl+x", "super+alt+super+x", "alt+unknown", ["alt+x", null], []);
	for (const value of samples) {
		configText = JSON.stringify({ [action]: value });
		const native = NativeKeybindings.create(agentDir).getUserBindings()[action];
		const expected = native === undefined ? ["alt+r"] : [...new Set(Array.isArray(native) ? native : [native])];
		const runtime = createExtensionRuntime();
		const extension = await loadExtensionFromFactory(activate, "/recap-test", createEventBus(), runtime);
		assert.deepEqual([...extension.shortcuts.keys()], expected, JSON.stringify(value));
	}
	console.log(`Compared ${samples.length} keybinding values with the native loader`);
});

test("native runner owns reserved, nonreserved and extension shortcut conflicts", async () => {
	for (const [key, builtin, accepted] of [
		["ctrl+c", "app.clear", false], ["alt+x", "tui.editor.cursorWordLeft", true],
	]) {
		const h = await host({ config: JSON.stringify({ [action]: key }) });
		const shortcuts = h.runner.getShortcuts({ [builtin]: [key] });
		assert.equal(shortcuts.has(key), accepted);
		assert.equal(h.runner.getShortcutDiagnostics().length, 1);
		assert.match(h.runner.getShortcutDiagnostics()[0].message, accepted ? /Using/ : /Skipping/);
		shortcuts.get(key)?.handler(h.runner.createContext());
		if (accepted) {
			await h.settle();
			assert.deepEqual(h.line(), ["↳ recap 停在 测试已完成 · 下一步 检查差异"]);
			h.press(key);
		} else assert.equal(h.calls.length, 0);
	}
	const h = await host({ config: JSON.stringify({ [action]: "alt+x" }) });
	let winner = "none";
	const later = await loadExtensionFromFactory((pi) => pi.registerShortcut("alt+x", {
		handler: () => { winner = "later"; },
	}), "/later-extension", createEventBus(), h.runtime);
	const runner = new ExtensionRunner([h.extension, later], h.runtime, "/recap-test", h.sm, h.registry);
	runner.setUIContext(h.runner.getUIContext(), "tui");
	runner.getShortcuts({}).get("alt+x").handler(h.runner.createContext());
	assert.equal(winner, "later");
	assert.equal(h.calls.length, 0);
	assert.equal(runner.getShortcutDiagnostics().length, 1);
	assert.match(runner.getShortcutDiagnostics()[0].message, /registered by both .* Using <inline>/);
});

test("one native reload replaces keys, disables dispatch, re-enables, and restores the default", async () => {
	const previous = getKeybindings();
	setKeybindings(new NativeKeybindings());
	const h = await host({ real: true, config: JSON.stringify({ [action]: "alt+x" }) });
	h.faux.setResponses(Array.from({ length: 12 }, answer));
	const observed = [];
	let extensionsResult;
	const loader = {
		getExtensions: () => extensionsResult,
		getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () => undefined,
		getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => [],
		getAppendSystemPromptSources: () => [],
		extendResources() {},
		async reload() {
			const runtime = createExtensionRuntime();
			const extension = await loadExtensionFromFactory((pi) => {
				observed.push(["factory", getKeybindings().getUserBindings()[action]]);
				activate(pi);
				pi.on("session_start", () => { observed.push(["event", getKeybindings().getUserBindings()[action]]); });
			}, "/recap-test", createEventBus(), runtime);
			extensionsResult = { extensions: [extension], runtime, errors: [] };
		},
	};
	let session;
	try {
		await loader.reload();
		({ session } = await createAgentSession({ cwd: "/recap-test", agentDir, resourceLoader: loader,
			modelRuntime: h.modelRuntime, sessionManager: h.sm, settingsManager: SettingsManager.inMemory(),
			model: h.registry.find("deepseek", "deepseek-flash"), tools: [] }));
		const native = NativeKeybindings.create(agentDir);
		setKeybindings(native);
		await session.bindExtensions({ uiContext: h.runner.getUIContext(), mode: "tui", onError: (error) => h.errors.push(error) });
		const mode = Object.create(InteractiveMode.prototype);
		const noop = () => {};
		const failures = [];
		Object.assign(mode, {
			runtimeHost: { session }, keybindings: native, defaultEditor: {}, editor: {}, extensionDialogs: [],
			editorContainer: { clear: noop, addChild: noop },
			ui: { hideOverlay: noop, setFocus: noop, requestRender: noop },
			footerDataProvider: { clearExtensionStatuses: noop }, footer: { invalidate: noop },
			themeController: { applyFromSettings: noop },
			createExtensionUIContext: () => h.runner.getUIContext(),
			showError: (error) => failures.push(error), showWarning: (warning) => failures.push(warning),
			maybeSaveImplicitProjectTrustAfterReload: () => false,
		});
		for (const name of ["clearExtensionTerminalInputListeners", "setExtensionFooter", "setExtensionHeader",
			"setCustomEditorComponent", "setupAutocompleteProvider", "updateTerminalTitle", "setWorkingIndicator",
			"setHiddenThinkingLabel", "rebuildChatFromMessages", "applyRuntimeSettings", "showLoadedResources", "showStatus"]) mode[name] = noop;
		mode.clearExtensionWidgets = () => h.runner.getUIContext().setWidget("recap", undefined);
		mode.setupExtensionShortcuts(session.extensionRunner);
		const press = async (key) => {
			const handled = mode.defaultEditor.onExtensionShortcut?.(`\x1b${key}`) ?? false;
			await flush();
			return handled;
		};
		assert.deepEqual(observed, [["factory", undefined], ["event", "alt+x"]]);
		assert.equal(h.faux.state.callCount, 0);
		assert.equal(await press("r"), false);
		assert.equal(await press("x"), true);
		assert.deepEqual(h.line(), ["↳ recap 停在 测试已完成 · 下一步 检查差异"]);
		assert.equal(await press("x"), true);
		for (const [value, oldKeys, newKeys] of [
			[["alt+y", "alt+z"], ["x", "r"], ["y", "z"]],
			[[], ["y", "z", "r"], []],
			["alt+x", ["y", "z", "r"], ["x"]],
			[undefined, ["x", "y", "z"], ["r"]],
		]) {
			const oldValue = native.getUserBindings()[action];
			configText = JSON.stringify(value === undefined ? {} : { [action]: value });
			const calls = h.faux.state.callCount;
			await mode.handleReloadCommand();
			assert.deepEqual(failures, []);
			assert.equal(h.faux.state.callCount, calls);
			assert.deepEqual(observed.slice(-2), [["factory", oldValue], ["event", oldValue]]);
			assert.equal(h.line(), undefined);
			for (const key of oldKeys) assert.equal(await press(key), false, key);
			assert.equal(h.faux.state.callCount, calls);
			for (const key of newKeys) {
				assert.equal(await press(key), true, key);
				assert.deepEqual(h.line(), ["↳ recap 停在 测试已完成 · 下一步 检查差异"]);
				assert.equal(await press(key), true, key);
				assert.equal(h.line(), undefined);
			}
			assert.equal(h.faux.state.callCount, calls + newKeys.length);
		}
		assert.deepEqual(h.errors, []);
	} finally {
		session?.dispose();
		setKeybindings(previous);
	}
});

test("the local deadline says why the recap disappeared, exactly once", async () => {
	const h = await host();
	mock.timers.enable({ apis: ["setTimeout"] });
	try {
		h.press();
		mock.timers.tick(20_000);
		assert.equal(h.line(), undefined);
		assert.deepEqual(h.warnings, ["回顾超时，可再次使用回顾快捷键重试"]);
		h.calls[0].stream.end(fauxAssistantMessage("", { stopReason: "aborted" }));
		await flush();
		assert.equal(h.warnings.length, 1, "the aborted request adds no second notice");
	} finally { mock.timers.reset(); }
});

test("recap.json chooses the model; a missing choice warns instead of falling back", async () => {
	const h = await host({ recap: JSON.stringify({ model: "deepseek/other" }) });
	h.press();
	assert.equal(h.calls.length, 1);
	assert.equal(h.calls[0].model.id, "other");
	await h.settle();
	const gone = await host({ recap: JSON.stringify({ model: "nowhere/none" }) });
	gone.press();
	assert.equal(gone.calls.length, 0);
	assert.match(gone.warnings[0], /nowhere\/none/);
});

test("without deepseek-flash or recap.json, recap uses the session's current model", async () => {
	const h = await host({ missing: true, current: true });
	h.press();
	assert.equal(h.calls.length, 1);
	assert.equal(h.calls[0].model.id, "other");
	await h.settle();
});

test("a built-in DeepSeek model without credentials falls back only when not explicitly selected", async () => {
	// Register the authenticated faux provider separately, leaving the built-in DeepSeek catalog intact.
	const options = { provider: "recap-test", current: true };
	const h = await host(options);
	const preferred = h.registry.find("deepseek", "deepseek-flash");
	assert.ok(preferred);
	assert.equal(h.registry.hasConfiguredAuth(preferred), false);
	h.press();
	assert.equal(h.calls.length, 1);
	assert.equal(h.calls[0].model.provider, "recap-test");
	assert.equal(h.calls[0].model.id, "other");
	await h.settle();

	const explicit = await host({ ...options, recap: JSON.stringify({ model: "deepseek/deepseek-flash" }) });
	explicit.press();
	assert.equal(explicit.calls.length, 0);
	assert.equal(explicit.line(), undefined);
	assert.match(explicit.warnings[0], /deepseek\/deepseek-flash.*凭据/);
});

test("malformed recap.json is ignored and the default model is used", async () => {
	for (const recap of ["{", JSON.stringify({ model: "no-slash" }), JSON.stringify({ model: 3 }), JSON.stringify([])]) {
		const h = await host({ recap });
		h.press();
		assert.equal(h.calls[0].model.id, "deepseek-flash", recap);
		await h.settle();
	}
});
