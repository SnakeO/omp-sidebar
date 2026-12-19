import { expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionSidebar } from "@oh-my-pi/pi-coding-agent";
import extension from "../index";

function session(id: string, cwd: string, title: string) {
	return { id, path: `${id}.jsonl`, cwd, title, created: new Date(0), modified: new Date(0), firstMessage: "private prompt" };
}

function setup(conflict = false) {
	const current = session("s1", "/one", "Active");
	const sessions = [current, session("s2", "/one", "Other"), session("s3", "/two", "Other")];
	const agents = [
		{ id: "Writer", parentId: "Main", kind: "sub", displayName: "task", status: "idle", lastActivity: Date.now() },
		{ id: "Reader", parentId: "Writer", kind: "sub", displayName: "task", status: "running", lastActivity: Date.now() },
		{ id: "hidden", parentId: "Main", kind: "advisor", displayName: "Advisor" },
		{ id: "different", parentId: "Main", kind: "sub", displayName: "Other root", history: { rootSessionId: "other" } },
	];
	const options = {
		sessions, agents, current, held: [] as string[], unknown: [] as string[],
		replacementId: "", idle: true, ui: true, kind: "main", pending: false, draft: "",
		select: (labels: string[]): string | undefined => labels[0],
		list: async () => ({ sessions, complete: Promise.resolve(sessions) }),
	};
	const switched: string[] = [];
	const focused: (string | undefined)[] = [];
	const notices: string[] = [];
	const listeners = new Map<string, (event: unknown, ctx: unknown) => void>();
	let change: ((event: unknown) => void) | undefined;
	let panel: ExtensionSidebar | undefined;
	let keyHandler: ((event: unknown) => boolean) | undefined;
	let handler: (args: string, ctx: unknown) => Promise<void>;
	let width = 0;
	let timers = 0;
	const api = {
		on(name: string, callback: (event: unknown, ctx: unknown) => void) { listeners.set(name, callback); },
		registerCommand(_: string, command: { handler: typeof handler }) { handler = command.handler; },
		getShortcutConflict: () => conflict || undefined,
		pi: {
			MAIN_AGENT_ID: "Main",
			AgentRegistry: { global: () => ({
				list: () => agents,
				get: (id: string) => agents.find(a => a.id === id),
				onChange(cb: typeof change) { change = cb; return () => { change = undefined; }; },
			}) },
			SessionManager: { listAllForPicker: () => options.list() },
			probeSessionLeases: (ids: string[]) => ({
				held: ids.filter(id => options.held.includes(id)), unknown: ids.filter(id => options.unknown.includes(id)),
			}),
			readSessionHeaderId: async (path: string) => options.replacementId || sessions.find(s => s.path === path)?.id,
		},
	};
	const ctx = {
		get hasUI() { return options.ui; },
		get agent() { return { kind: options.kind }; },
		sessionManager: {
			getCwd: () => options.current.cwd, getSessionName: () => options.current.title,
			getSessionFile: () => options.current.path, getSessionId: () => options.current.id,
			getLeafEntry: () => undefined, getHeader: () => ({ timestamp: options.current.created.toISOString() }),
		},
		isIdle: () => options.idle,
		hasPendingMessages: () => options.pending,
		switchSession: async (path: string) => { switched.push(path); return { cancelled: false }; },
		setInterval: () => ++timers,
		clearTimer: () => --timers,
		ui: {
			composer: { addKeyHandler(cb: typeof keyHandler) { keyHandler = cb; return () => { keyHandler = undefined; }; } },
			getEditorText: () => options.draft,
			setEditorText: (text: string) => { options.draft = text; },
			focusAgent: async (id?: string) => { focused.push(id); },
			notify(message: string) { notices.push(message); },
			select: async (_: string, labels: string[]) => options.select(labels),
			setSidebar(_: string, factory?: (...args: unknown[]) => ExtensionSidebar, config?: { width: number }) {
				panel?.dispose?.();
				width = config?.width ?? 0;
				panel = factory?.({ requestRender() {} }, {
					fg: (_: string, s: string) => s, bold: (s: string) => s, bg: (_: string, s: string) => `\x1b[44m${s}\x1b[0m`,
				});
			},
		},
	};
	extension(api as unknown as ExtensionAPI);
	return {
		options, switched, focused, notices,
		emit: (name: string, event = {}) => listeners.get(name)!(event, ctx),
		change: (index: number) => change!({ type: "status_changed", ref: agents[index] }),
		command: (args: string) => handler(args, ctx),
		key: (kind: string) => keyHandler?.({ id: "ctrl+alt+b", kind }),
		lines: (height = 14) => panel?.render(width, height) ?? [],
		mouse: (row: number, col = 10, kind: "click" | "up" | "down" = "click") => panel!.onMouse!({ row, col, kind }),
		resources: () => [!!keyHandler, !!change, timers],
	};
}

test("nested clicks focus exactly the displayed agent, collapse ancestors, and clear unread only on actual focus", async () => {
	const t = setup();
	t.emit("session_start");
	await t.command("refresh");
	const text = t.lines().join("\n");
	expect(text).not.toMatch(/Advisor|Other root|private prompt/);
	expect(text.match(/Active/g)).toHaveLength(1);
	expect(t.lines()[4]).toContain("Reader");
	t.mouse(3, 5);
	expect(t.lines().join("\n")).not.toContain("Reader");
	t.mouse(3, 5);
	t.options.agents[1].status = "idle";
	t.change(1);
	expect(t.lines()[4]).toContain("●");
	t.mouse(4);
	expect(t.focused).toEqual(["Reader"]);
	expect(t.lines()[4]).toContain("●");
	t.emit("agent_view_changed", { agentId: "Reader" });
	expect(t.lines()[4]).toContain("\x1b[44m");
	expect(t.lines()[4]).not.toContain("●");
	t.mouse(2);
	expect(t.focused).toEqual(["Reader", undefined]);
	t.mouse(1);
	expect(t.lines().join("\n")).not.toContain("Active");
});

test("sibling tasks show unique registry IDs and safe activity, not the shared role or private intent", () => {
	const t = setup();
	Object.assign(t.options.agents[0], { id: "Expiry", activity: "private input" });
	Object.assign(t.options.agents[1], { id: "LoginTests", parentId: "Main", activity: "private input" });
	t.emit("session_start");
	const lines = t.lines();
	expect(lines[3]).toMatch(/Expiry +idle now/);
	expect(lines[4]).toMatch(/LoginTests +live now/);
	expect(lines.join("\n")).not.toMatch(/task|private input/);
	t.mouse(4);
	t.mouse(3);
	expect(t.focused).toEqual(["LoginTests", "Expiry"]);
});

test("a saved click prepares native resume, never overwriting drafts or auto-submitting", async () => {
	const t = setup();
	t.options.agents.length = 0;
	const id = "01a28d39-3124-7132-a4c0-49ff5de12b6d";
	t.options.sessions[1].id = id;
	t.emit("session_start");
	await t.command("refresh");
	t.lines();
	t.options.draft = "unfinished";
	t.mouse(3);
	expect(t.options.draft).toBe("unfinished");
	t.options.draft = "";
	t.mouse(3);
	expect(t.options.draft).toBe(`/resume ${id}`);
	expect(t.switched).toEqual([]);
});

test("wheel changes hit mapping; a cross-project selection uses native resume, not switchSession", async () => {
	const t = setup();
	t.options.agents.length = 0;
	t.emit("session_start");
	await t.command("refresh");
	const id = "01a28d39-3124-7132-a4c0-49ff5de12b6d";
	t.options.sessions[2].id = id;
	await t.command("refresh");
	t.lines(5);
	t.mouse(1, 1, "down");
	expect(t.lines(5)[2]).toContain("two");
	t.mouse(3);
	expect(t.switched).toEqual([]);
	t.options.select = labels => {
		expect(labels).toHaveLength(2);
		expect(labels[0]).toContain("two / Other");
		return labels[0];
	};
	await t.command("open");
	expect(t.switched).toEqual([]);
	expect(t.options.draft).toBe(`/resume ${id}`);
	t.options.draft = "";
	await t.command("open");
	expect(t.options.draft).toBe(`/resume ${id}`);
});

test("a clicked session that becomes busy cannot silently turn into a different default choice", async () => {
	const t = setup();
	t.options.agents.length = 0;
	t.emit("session_start");
	await t.command("refresh");
	expect(t.lines()[3]).toContain("Other");
	t.mouse(3);
	t.options.held.push("s2");
	await t.command("open");
	expect(t.switched).toEqual([]);
	expect(t.notices.at(-1)).toContain("no longer available");
});

test("picker excludes active or uncertain leases and rechecks identity, leases and queued work after selection", async () => {
	const t = setup();
	t.options.agents.length = 0;
	t.options.held.push("s2");
	t.emit("session_start");
	t.options.select = labels => {
		expect(labels).toHaveLength(1);
		expect(labels[0]).toContain("two / Other");
		t.options.unknown.push("s3");
		return labels[0];
	};
	await t.command("open");
	t.options.unknown.length = 0;
	t.options.select = labels => { t.options.held.push("s3"); return labels[0]; };
	await t.command("open");
	t.options.held.length = 0;
	t.options.select = labels => { t.options.pending = true; return labels[0]; };
	await t.command("open");
	t.options.pending = false;
	t.options.replacementId = "s1";
	t.options.select = labels => labels[0];
	await t.command("open");
	t.options.select = () => undefined;
	await t.command("open");
	expect(t.switched).toEqual([]);
});

test("no registration in children or noninteractive contexts; release shortcuts, timers and registry subscriptions", async () => {
	const t = setup();
	t.options.kind = "sub";
	t.emit("session_start");
	expect(t.resources()).toEqual([false, false, 0]);
	t.options.kind = "main";
	t.options.ui = false;
	t.emit("session_start");
	expect(t.resources()).toEqual([false, false, 0]);
	t.options.ui = true;
	t.emit("session_start");
	t.key("press");
	t.key("repeat");
	t.key("release");
	expect(t.lines()).toEqual([]);
	await t.command("");
	expect(t.lines()[0]).toContain("Ctrl+Alt+B");
	t.emit("session_switch");
	expect(t.resources()).toEqual([true, true, 1]);
	t.emit("session_shutdown");
	expect(t.resources()).toEqual([false, false, 0]);
	expect(t.lines()).toEqual([]);
});

test("conflicts preserve existing bindings; title escapes and wide glyphs stay inside the configured column", async () => {
	const t = setup(true);
	t.options.current.title = "\x1b[31m界\x1b[0m\u202e" + "字".repeat(21) + "\nsecret";
	t.emit("session_start");
	await t.command("width 20");
	expect(t.key("press")).toBeUndefined();
	expect(t.lines()[0]).not.toContain("Ctrl+Alt+B");
	expect(t.lines()[2]).toContain("界");
	expect(t.lines()[2]).not.toMatch(/\x1b\[31m|\u202e|secret/);
	for (const line of t.lines()) expect(Bun.stringWidth(line)).toBe(20);
});

test("a slow old picker cannot replace the new session after a switch", async () => {
	const t = setup();
	const old = Promise.withResolvers<typeof t.options.sessions>();
	t.options.list = async () => ({ sessions: [], complete: old.promise });
	t.emit("session_start");
	t.options.current = t.options.sessions[2];
	t.options.list = async () => ({ sessions: [], complete: Promise.resolve(t.options.sessions) });
	t.emit("session_switch");
	await t.command("refresh");
	old.resolve([session("s4", "/past", "Stale session")]);
	await old.promise;
	expect(t.lines()[1]).toContain("two");
	expect(t.lines()[2]).toContain("Other");
	expect(t.lines().join("\n")).not.toContain("Stale session");
});
