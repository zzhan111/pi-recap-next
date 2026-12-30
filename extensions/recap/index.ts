import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi, type KeyId } from "@earendil-works/pi-tui";
import { isKeyId } from "../shared/keys.ts";
import { formatRecap, makeContext, parseRecap, selectExcerpts, type Recap } from "./core.ts";

type Scope = Readonly<{ sessionId: string; leafId: string | null }>;
type Loading = {
	kind: "loading";
	scope: Scope;
	controller: AbortController;
	done: Promise<void>;
};
type RecapState = { kind: "idle" } | Loading | { kind: "visible"; scope: Scope; recap: Recap };

function readRecapKeys(path: string): KeyId[] {
	try {
		const config: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
		if (typeof config === "object" && config !== null && !Array.isArray(config)
			&& "extensions.recap.toggle" in config) {
			const value = config["extensions.recap.toggle"];
			const keys = Array.isArray(value) ? value : [value];
			if (keys.every(isKeyId)) return [...new Set(keys)];
		}
	} catch {}
	return ["alt+r"];
}

type ModelRef = Readonly<{ provider: string; id: string }>;
// The default is cheap and fast; with no such model configured, recap falls back to the session's model.
const DEFAULT_MODEL: ModelRef = { provider: "deepseek", id: "deepseek-flash" };
const label = (ref: ModelRef): string => `${ref.provider}/${ref.id}`;

/** `<agent-dir>/recap.json`: `{ "model": "provider/id" }`. Missing or malformed means "not configured". */
export function readRecapModel(path: string): ModelRef | undefined {
	try {
		const config: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
		if (typeof config !== "object" || config === null || Array.isArray(config) || !("model" in config)) return undefined;
		const value = config.model;
		if (typeof value !== "string") return undefined;
		const slash = value.trim().indexOf("/");
		if (slash <= 0 || slash === value.trim().length - 1) return undefined;
		return { provider: value.trim().slice(0, slash), id: value.trim().slice(slash + 1) };
	} catch {}
	return undefined;
}

export default function (pi: ExtensionAPI): void {
	let state: RecapState = { kind: "idle" };
	// Read once per factory invocation, like the shortcut: edit recap.json, then /reload.
	const configured = readRecapModel(join(getAgentDir(), "recap.json"));

	function pickModel(ctx: ExtensionContext): { model?: ReturnType<ExtensionContext["modelRegistry"]["find"]>; missing: string } {
		const registry = ctx.modelRegistry;
		const target = configured ?? DEFAULT_MODEL;
		const preferred = registry.find(target.provider, target.id);
		if (preferred && registry.hasConfiguredAuth(preferred)) return { model: preferred, missing: label(target) };
		const missing = preferred ? `${label(target)} 未配置凭据` : `未找到 ${label(target)}`;
		if (configured) return { missing };
		let current: ReturnType<ExtensionContext["modelRegistry"]["find"]>;
		try { current = ctx.model; } catch {}
		return { model: current, missing: `${missing}，也没有当前模型` };
	}

	function clear(ui: ExtensionContext["ui"]): Promise<void> | undefined {
		const loading = state.kind === "loading" ? state : undefined;
		if (loading) loading.controller.abort();
		else state = { kind: "idle" };
		ui.setWidget("recap", undefined);
		return loading?.done;
	}

	function show(ui: ExtensionContext["ui"], recap?: Recap): void {
		ui.setWidget("recap", (_tui, theme) => ({
			render: (width) => width < 2 ? [] : wrapTextWithAnsi(recap ? formatRecap(recap) : "↳ recap 正在回顾…", width)
				.map((line) => theme.fg("muted", line)),
			invalidate() {},
		}), { placement: "aboveEditor" });
	}

	const toggle = (ctx: ExtensionContext): void => {
		const ui = ctx.ui;
		if (state.kind !== "idle") {
			clear(ui);
			return;
		}
		// A shortcut that does nothing reads as broken: say why, at info level (nothing went wrong).
		if (!ctx.isIdle() || ctx.hasPendingMessages()) {
			ui.notify("回顾需在 Agent 空闲时使用", "info");
			return;
		}
		try {
			const sm = ctx.sessionManager;
			const scope: Scope = { sessionId: sm.getSessionId(), leafId: sm.getLeafId() };
			const registry = ctx.modelRegistry;
			const { model, missing } = pickModel(ctx);
			if (!model) {
				ui.notify(`回顾不可用：${missing}（可在 recap.json 里设置 model）`, "warning");
				return;
			}
			const budget = Math.min(2048, model.contextWindow - 1024);
			const excerpts = selectExcerpts(sm.buildSessionProjection().entries, budget);
			if (excerpts.length === 0) {
				ui.notify("还没有可回顾的对话", "info");
				return;
			}
			const context = makeContext(excerpts);
			const controller = new AbortController();
			const finished = Promise.withResolvers<void>();
			const loading: Loading = { kind: "loading", scope, controller, done: finished.promise };
			state = loading;
			const owns = () => state === loading && !controller.signal.aborted;
			const fresh = () => sm.getSessionId() === scope.sessionId && sm.getLeafId() === scope.leafId;
			void (async () => {
				let deadline: ReturnType<typeof setTimeout> | undefined;
				const stopDeadline = () => clearTimeout(deadline);
				try {
					show(ui);
					deadline = setTimeout(() => {
						if (!owns()) return;
						// clear() aborts the request, so the catch below stays silent: say why here.
						clear(ui);
						ui.notify("回顾超时，可再次使用回顾快捷键重试", "warning");
					}, 20_000);
					controller.signal.addEventListener("abort", stopDeadline, { once: true });
					const response = await registry.streamSimple(model, context, {
						signal: controller.signal,
						maxTokens: model.maxTokens > 0 ? Math.min(256, model.maxTokens) : 256,
						toolChoice: "none",
						cacheRetention: "none",
						timeoutMs: 20_000,
						maxRetries: 0,
					}).result();
					if (!owns()) return;
					if (!fresh()) {
						clear(ui);
						return;
					}
					const recap = parseRecap(response);
					if (!recap) throw new Error("Invalid recap");
					show(ui, recap);
					state = { kind: "visible", scope, recap };
				} catch {
					if (owns()) {
						clear(ui);
						ui.notify("回顾失败，可再次使用回顾快捷键重试", "warning");
					}
				} finally {
					stopDeadline();
					controller.signal.removeEventListener("abort", stopDeadline);
					if (state === loading) state = { kind: "idle" };
					finished.resolve();
				}
			})().catch(() => {});
		} catch {
			clear(ui);
			ui.notify("回顾失败，可再次使用回顾快捷键重试", "warning");
		}
	};
	for (const key of readRecapKeys(join(getAgentDir(), "keybindings.json"))) {
		pi.registerShortcut(key, { description: "回顾停点和下一步 / 收起", handler: toggle });
	}

	const invalidate = (_event: unknown, ctx: ExtensionContext): void => { clear(ctx.ui); };
	pi.on("before_agent_start", invalidate);
	pi.on("agent_start", invalidate);
	pi.on("session_before_switch", invalidate);
	pi.on("session_before_fork", invalidate);
	pi.on("session_before_tree", invalidate);
	pi.on("session_tree", invalidate);
	pi.on("session_before_compact", invalidate);
	pi.on("session_compact", invalidate);
	pi.on("session_start", invalidate);
	pi.on("session_shutdown", async (_event, ctx) => { await clear(ctx.ui); });
}
