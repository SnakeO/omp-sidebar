import { expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionSidebar } from "@oh-my-pi/pi-coding-agent";
import extension from "../index";

function session(id: string, cwd: string, title: string) {
	return { id, path: `${id}.jsonl`, cwd, title, created: new Date(0), modified: new Date(0), firstMessage: "private prompt" };
}

function setup(conflict: boolean | string = false, focusKey?: string) {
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
		columns: 110, rows: 14, dual: false, childSession: "",
		select: (labels: string[]): string | undefined => labels[0],
		list: async () => ({ sessions, complete: Promise.resolve(sessions) }),
	};
	const switched: string[] = [];
	const focused: (string | undefined)[] = [];
	const notices: string[] = [];
	const listeners = new Map<string, (event: unknown, ctx: unknown) => void>();
	let change: ((event: unknown) => void) | undefined;
	let panel: ExtensionSidebar | undefined;
	let right: ExtensionSidebar | undefined;
	let rightWidth = 0;
	let fullscreen = false;
	let tool!: { name: string; execute: (...args: unknown[]) => Promise<{ content: { text: string }[] }> };
	let mounted = Promise.withResolvers<void>();
	const schema = (o: unknown) => o;
	let keyHandler: ((event: unknown) => boolean) | undefined;
	let pasteHandler: (() => boolean) | undefined;
	let handler: (args: string, ctx: unknown) => Promise<void>;
	let width = 0;
	let timers = 0;
	const api = {
		typebox: { Type: { Object: schema, String: schema, Literal: schema, Integer: schema, Optional: schema } },
		registerTool(def: typeof tool) { tool = def; },
		on(name: string, callback: (event: unknown, ctx: unknown) => void) { listeners.set(name, callback); },
		registerCommand(_: string, command: { handler: typeof handler }) { handler = command.handler; },
		getShortcutConflict: (key: string) => conflict === true || conflict === key || undefined,
		pi: {
			canonicalKeyId: (id: string) => id.replace("alt+ctrl+", "ctrl+alt+"),
			MAIN_AGENT_ID: "Main",
			AgentRegistry: { global: () => ({
				list: () => agents,
				get: (id: string) => id === "Writer" && options.childSession
					? { ...agents[0], session: { sessionManager: { getSessionId: () => options.childSession } } }
					: agents.find(a => a.id === id),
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
		get agent() { return { kind: options.kind, id: options.kind === "main" ? "Main" : "Writer" }; },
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
			composer: {
				addKeyHandler(cb: typeof keyHandler) { keyHandler = cb; return () => { keyHandler = undefined; }; },
				addPasteHandler(cb: typeof pasteHandler) { pasteHandler = cb; return () => { pasteHandler = undefined; }; },
			},
			getEditorText: () => options.draft,
			setEditorText: (text: string) => { options.draft = text; },
			focusAgent: async (id?: string) => { focused.push(id); },
			notify(message: string) { notices.push(message); },
			select: async (_: string, labels: string[]) => options.select(labels),
			get supportsRightSidebar() { return options.dual; },
			setSidebar(_: string, factory?: (...args: unknown[]) => ExtensionSidebar, config?: { width: number; side?: string; fullscreen?: boolean }) {
				if (config?.side === "right") {
					right?.dispose?.();
					fullscreen = !!config.fullscreen;
					rightWidth = fullscreen ? options.columns : config.width;
					if (factory) mounted.resolve();
					else mounted = Promise.withResolvers<void>();
					right = factory?.({ requestRender() {}, size: () => options }, {
						fg: (_: string, s: string) => s, bold: (s: string) => s, bg: (_: string, s: string) => s,
						inverse: (s: string) => s,
					});
					return;
				}
				panel?.dispose?.();
				width = config?.width ?? 0;
				panel = factory?.({ requestRender() {}, size: () => options }, {
					fg: (_: string, s: string) => s, bold: (s: string) => s, bg: (_: string, s: string) => `\x1b[44m${s}\x1b[0m`,
					inverse: (s: string) => `\x1b[7m${s}\x1b[27m`,
				});
			},
		},
	};
	const previous = process.env.OMP_SIDEBAR_FOCUS_KEY;
	try {
		if (focusKey === undefined) delete process.env.OMP_SIDEBAR_FOCUS_KEY;
		else process.env.OMP_SIDEBAR_FOCUS_KEY = focusKey;
		extension(api as unknown as ExtensionAPI);
	} finally {
		if (previous === undefined) delete process.env.OMP_SIDEBAR_FOCUS_KEY;
		else process.env.OMP_SIDEBAR_FOCUS_KEY = previous;
	}
	return {
		options, switched, focused, notices,
		open: async (path: string, line?: number, session = "s1") => {
			expect(tool.name).toBe("open_in_omp");
			const caller = { ...ctx, cwd: import.meta.dir, sessionManager: { getSessionId: () => session } };
			return (await tool.execute("id", { target: { type: "file", path, line } }, undefined, undefined, caller)).content[0].text;
		},
		right: () => right?.render(rightWidth, 14).join("\n") ?? "",
		ready: () => mounted.promise,
		fullscreen: () => fullscreen,
		close: () => right?.onMouse?.({ row: 0, col: rightWidth - 1, kind: "click" }),
		emit: (name: string, event = {}) => listeners.get(name)!(event, ctx),
		change: (index: number) => change!({ type: "status_changed", ref: agents[index] }),
		command: (args: string) => handler(args, ctx),
		key: (kind: string) => keyHandler?.({ id: "ctrl+alt+b", kind }),
		press: (id: string, kind = "press") => keyHandler?.({ id, kind }),
		paste: () => pasteHandler?.(),
		resize: (columns: number) => panel!.onResize!(columns),
		lines: (height = 14) => panel?.render(width, height) ?? [],
		mouse: (row: number, col = 10, kind: "click" | "up" | "down" = "click") => panel!.onMouse!({ row, col, kind }),
		resources: () => [!!keyHandler, !!change, timers],
	};
}

test("Markdown focus, search and fullscreen isolate keys from the composer", async () => {
	const t = setup();
	t.options.dual = true;
	t.options.columns = 180;
	t.options.draft = "draft";
	t.emit("session_start");
	try {
		await t.open("../README.md");
		expect(t.right()).toContain("README.md");
		t.press("shift+right");
		t.press("f");
		expect(t.fullscreen()).toBe(true);
		t.right();
		t.press("/");
		for (const ch of "preview") t.press(ch);
		expect(t.right()).toContain("/preview");
		t.press("enter");
		expect(t.right().toLowerCase()).toContain("preview");
		t.press("escape");
		expect(t.fullscreen()).toBe(false);
		t.right();
		expect(t.press("escape")).toBe(true);
		expect(t.press("down")).toBe(false);
		expect(t.options.draft).toBe("draft");
		expect(t.lines()[0]).toContain("Projects");
	} finally { t.emit("session_shutdown"); }
});

test("file requests respect caller cwd and focus, retain the tree and never return file contents", async () => {
	const t = setup();
	t.options.dual = true;
	t.options.columns = 180;
	t.options.draft = "untouched";
	t.emit("session_start");
	try {
		expect(await t.open("../index.ts", 1)).toBe("Preview opened.");
		expect(t.right()).toContain("basename");
		expect(t.lines()[0]).toContain("Projects");
		expect(t.press("shift+right")).toBe(true);
		expect(t.paste()).toBe(true);
		t.press("escape");
		expect(t.paste()).toBe(false);
		const child = setup();
		child.options.kind = "sub";
		child.emit("session_start");
		t.options.childSession = "other";
		expect(await child.open("../package.json", 1, "other")).toContain("requested");
		expect(await child.open("../README.md", 1, "other")).toContain("requested");
		expect(t.right()).toContain("basename");
		t.emit("agent_view_changed", { sessionId: "other", agentId: "Writer" });
		await t.ready();
		expect(t.right()).toContain("README.md");
		t.close();
		expect(t.right()).toBe("");
		t.emit("agent_view_changed", { sessionId: "s1" });
		expect(t.right()).toContain("basename");
		expect(t.options.draft).toBe("untouched");
		expect(await t.open("https://example.com")).toContain("Remote");
		expect(await t.open("../index.ts", 0)).toContain("positive");
		expect(await t.open(import.meta.path)).toBe("Preview opened.");
		expect(t.right()).toContain("sidebar.test.ts");
	} finally { t.emit("session_shutdown"); }
	expect(t.right()).toBe("");
});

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

test("nested branches stop at the last sibling and fold without disconnecting the next agent", async () => {
	const t = setup();
	t.options.agents.push({ ...t.options.agents[0], id: "Reviewer" });
	t.emit("session_start");
	await t.command("refresh");
	const rows = t.lines();
	expect(rows[3]).toContain("├─▾");
	expect(rows[4]).toContain("│ └─");
	expect(rows[5]).toMatch(/└─.*Reviewer/);
	t.mouse(3, 5);
	expect(t.lines()[4]).toMatch(/└─.*Reviewer/);
	t.mouse(4);
	expect(t.focused).toEqual(["Reviewer"]);
});

test("icon gaps survive narrow emoji bases, missing spaces, joined sequences and resizing", async () => {
	const t = setup();
	t.options.current.title = "\u2195\ufe0f ROW: Plan";
	t.options.sessions[1].title = "\u{1f5bc}\ufe0fMCP: Gallery";
	t.options.sessions[2].title = "\u{1f469}\u200d\u{1f4bb}   MODEL: Code";
	for (const entry of t.options.sessions) entry.modified = new Date();
	t.emit("session_start");
	await t.command("refresh");
	const { TERM_PROGRAM, LC_TERMINAL } = process.env;
	try {
		delete process.env.LC_TERMINAL;
		for (const terminal of ["iTerm.app", "kitty"]) {
			process.env.TERM_PROGRAM = terminal;
			for (const width of [20, 32, 60]) {
				t.resize(width);
				const rows = t.lines();
				// Measure the cells after the base as the terminal advances them.
				const display = (s: string) => terminal === "iTerm.app" ? s.replace(/\u034f?\ufe0f/g, "") : s;
				expect(display(rows[2])).toContain(terminal === "iTerm.app" ? "\u2195  ROW" : "\u2195\ufe0f ROW");
				expect(display(rows[6])).toContain(terminal === "iTerm.app" ? "\u{1f5bc}  MCP" : "\u{1f5bc}\ufe0f MCP");
				expect(rows[9]).toContain("\u{1f469}\u200d\u{1f4bb} MODEL");
				for (const row of rows) expect(Bun.stringWidth(display(row))).toBe(width);
			}
		}
	} finally {
		if (TERM_PROGRAM === undefined) delete process.env.TERM_PROGRAM;
		else process.env.TERM_PROGRAM = TERM_PROGRAM;
		if (LC_TERMINAL !== undefined) process.env.LC_TERMINAL = LC_TERMINAL;
	}
});

test("project and saved-chat gaps have no hit targets and focus skips them when scrolling", async () => {
	const t = setup();
	t.options.agents[1].status = "idle";
	t.options.sessions.push(session("s4", "/three", "Last chat"));
	t.emit("session_start");
	await t.command("refresh");
	const rows = t.lines(10);
	expect(rows[1]).toContain("2 chats");
	for (const index of [5, 7]) {
		expect(rows[index].trim()).toBe("│");
		t.mouse(index);
	}
	expect(t.notices).toEqual([]);
	expect(t.focused).toEqual([]);
	t.press("shift+left");
	for (const name of ["Writer", "Reader", "Other", "two", "Other", "three", "Last chat"]) {
		t.press("down");
		expect(t.lines(10).join("\n")).toContain("\x1b[7m" + name);
	}
	t.mouse(t.lines(10).findIndex(line => line.includes("Last chat")));
	expect(t.notices.at(-1)).toContain("/sidebar open");
	expect(t.lines(9).join("\n")).not.toMatch(/^\s+│$/m);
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
	t.mouse(4);
	expect(t.options.draft).toBe("unfinished");
	t.options.draft = "";
	t.mouse(4);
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
	expect(t.lines()[4]).toContain("Other");
	t.mouse(4);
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

test("divider drags keep folds and drafts, clamp the width and preserve it when shown again", async () => {
	const t = setup();
	t.options.columns = 140;
	t.options.draft = "unfinished";
	t.emit("session_start");
	await t.command("refresh");
	t.lines();
	t.mouse(3, 5);
	for (const [requested, width] of [[41, 41], [2, 20], [75, 60]]) {
		t.resize(requested);
		const rows = t.lines();
		expect(Bun.stringWidth(rows[0])).toBe(width);
		expect(rows.join("\n")).not.toContain("Reader");
		expect(t.resources()).toEqual([true, true, 1]);
	}
	await t.command("hide");
	await t.command("show");
	expect(Bun.stringWidth(t.lines()[0])).toBe(60);
	expect(t.options.draft).toBe("unfinished");
	expect(t.focused).toEqual([]);
});

test("focus shows the tree and moves a separate cursor without editing the draft or changing the viewed agent", async () => {
	const t = setup();
	t.options.draft = "unfinished";
	t.emit("session_start");
	await t.command("hide");
	expect(t.press("shift+left")).toBe(true);
	expect(t.lines()[2]).toContain("\x1b[7mActive");
	expect(t.press("shift+left", "repeat")).toBe(true);
	expect(t.press("down")).toBe(true);
	expect(t.lines()[2]).toContain("\x1b[44m");
	expect(t.lines()[3]).toContain("\x1b[7mWriter");
	expect(t.focused).toEqual([]);
	for (const key of ["x", "backspace", "ctrl+c", "tab", "shift+enter"]) expect(t.press(key)).toBe(true);
	expect(t.paste()).toBe(true);
	expect(t.press("enter", "repeat")).toBe(true);
	expect(t.focused).toEqual([]);
	expect(t.press("enter")).toBe(true);
	expect(t.focused).toEqual(["Writer"]);
	expect(t.options.draft).toBe("unfinished");
	expect(t.press("enter", "repeat")).toBe(true);
	expect(t.press("x")).toBe(false);
	expect(t.paste()).toBe(false);
	t.emit("agent_view_changed", { agentId: "Writer" });
	t.press("shift+left");
	expect(t.lines()[3]).toContain("\x1b[7mWriter");
	t.press("up");
	t.press("enter");
	expect(t.focused).toEqual(["Writer", undefined]);
});

test("arrows fold, expand, walk parents and children, scroll and return on Escape or the focus chord", () => {
	const t = setup();
	t.emit("session_start");
	t.lines(4);
	t.press("shift+left");
	t.press("left");
	expect(t.lines(4)[2]).toContain("▸");
	t.press("left");
	expect(t.lines(4)[1]).toContain("\x1b[7mone");
	t.press("enter");
	expect(t.lines(4).join("\n")).not.toContain("Active");
	t.press("right");
	t.press("right");
	t.press("right");
	t.press("down");
	t.press("down", "repeat");
	expect(t.lines(4).join("\n")).toContain("\x1b[7mReader");
	t.press("up");
	t.press("left");
	expect(t.lines().join("\n")).not.toContain("Reader");
	t.press("right");
	expect(t.lines().join("\n")).toContain("Reader");
	expect(t.press("escape")).toBe(true);
	expect(t.press("escape", "repeat")).toBe(true);
	expect(t.press("left")).toBe(false);
	expect(t.lines().join("\n")).not.toContain("\x1b[7m");
	t.press("shift+left");
	t.press("shift+left");
	expect(t.press("down")).toBe(false);
	expect(t.focused).toEqual([]);
});

test("saved rows keep identity through refresh and Enter only prepares native resume on a clear prompt", async () => {
	const t = setup();
	t.options.agents.length = 0;
	const id = "01a28d39-3124-7132-a4c0-49ff5de12b6d";
	t.options.sessions[1].id = id;
	t.emit("session_start");
	await t.command("refresh");
	t.lines();
	t.press("shift+left");
	t.press("down");
	t.options.sessions.unshift(session("new", "/one", "Newer"));
	await t.command("refresh");
	expect(t.lines()[5]).toContain("\x1b[7mOther");
	t.options.draft = "keep this";
	t.press("enter");
	expect(t.options.draft).toBe("keep this");
	expect(t.press("x")).toBe(false);
	t.options.draft = "";
	t.press("shift+left");
	t.press("down");
	t.press("down");
	t.press("enter");
	expect(t.options.draft).toBe(`/resume ${id}`);
	expect(t.press("enter", "repeat")).toBe(true);
	expect(t.press("enter")).toBe(false);
	expect(t.switched).toEqual([]);
});

test("expanding older sessions moves to the first new row; mouse scrolling releases the cursor", async () => {
	const t = setup();
	t.options.agents.length = 0;
	for (let i = 2; i <= 7; i++) t.options.sessions.push(session(`old${i}`, "/one", `Older ${i}`));
	t.emit("session_start");
	await t.command("refresh");
	t.lines(5);
	t.press("shift+left");
	for (let i = 0; i < 6; i++) t.press("down");
	expect(t.lines(5).join("\n")).toContain("\x1b[7m+ 2 more");
	t.press("enter");
	expect(t.lines(5).join("\n")).toContain("\x1b[7mOlder 6");
	t.mouse(1, 1, "up");
	expect(t.press("down")).toBe(false);
	expect(t.lines(5).join("\n")).not.toContain("\x1b[7m");
});

test("an invisible panel never owns keys or paste; hiding, switching and reloading release focus", async () => {
	const t = setup();
	t.emit("session_start");
	t.press("shift+left"); // Inline hosts mount a panel but never render it.
	expect(t.press("x")).toBe(false);
	t.lines();
	t.press("shift+left");
	t.options.columns = 91;
	expect(t.paste()).toBe(false);
	expect(t.press("enter")).toBe(false);
	t.press("shift+left");
	t.options.columns = 92;
	expect(t.press("up")).toBe(false);
	t.press("shift+left");
	expect(t.press("up")).toBe(true);
	t.key("press");
	expect(t.lines()).toEqual([]);
	expect(t.press("escape")).toBe(false);
	t.press("shift+left");
	t.lines();
	await t.command("hide");
	expect(t.press("up")).toBe(false);
	t.press("shift+left");
	t.lines();
	t.emit("session_switch");
	expect(t.press("x")).toBe(false);
	t.lines();
	t.press("shift+left");
	t.emit("session_start");
	expect(t.press("down")).toBe(false);
	t.emit("session_shutdown");
	expect(t.press("enter")).toBeUndefined();
	expect(t.paste()).toBeUndefined();
});

test("custom focus chords, conflicts and disabling focus leave other composer controls alone", () => {
	const custom = setup("ctrl+alt+b", " Alt+Ctrl+Y ");
	custom.emit("session_start");
	custom.lines();
	expect(custom.press("ctrl+alt+b")).toBe(false);
	expect(custom.press("shift+left")).toBe(false);
	expect(custom.press("ctrl+alt+y")).toBe(true);
	expect(custom.press("down")).toBe(true);
	expect(custom.press("ctrl+alt+y")).toBe(true);
	expect(custom.press("down")).toBe(false);
	for (const t of [setup("shift+left"), setup(false, "off"), setup(false, "shift+a"), setup(false, "alt+ctrl+b")]) {
		t.emit("session_start");
		t.lines();
		expect(t.press("shift+left")).toBe(false);
		expect(t.press("shift+a")).toBe(false);
		expect(t.press("ctrl+alt+b")).toBe(true);
		expect(t.lines()).toEqual([]);
	}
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
