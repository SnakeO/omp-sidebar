import { basename } from "node:path";
import type {
	AgentRef, ExtensionAPI, ExtensionCommandContext, ExtensionContext, ExtensionSidebar,
	ExtensionTheme, ExtensionUiHost, SessionInfo,
} from "@oh-my-pi/pi-coding-agent";

const key = "omp-sidebar";
const shortcut = "ctrl+alt+b";
const previewCount = 5;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

type Saved = Pick<SessionInfo, "id" | "cwd" | "path"> & { title: string; time: number };
interface SidebarModel {
	view(ui: ExtensionUiHost, theme: ExtensionTheme): ExtensionSidebar;
	open(ctx: ExtensionCommandContext): Promise<void>;
	refresh(): Promise<boolean>;
	reset(): void;
	activity(): void;
	show(id?: string): void;
	dispose(): void;
}
type Row = {
	label: string;
	depth: number;
	tail?: string;
	status?: string;
	marker?: string;
	tone?: string;
	selected?: boolean;
	fold?: string;
	activate?(): void;
};

// Session titles and directory names are untrusted terminal text. Never fall back to prompt previews.
function clean(text: string | undefined): string {
	return Bun.stripANSI(text ?? "").split(/[\r\n\u2028\u2029]/, 1)[0]
		.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "").trim();
}

function project(cwd: string): string {
	return clean(basename(cwd)) || (cwd ? "/" : "Unknown project");
}

function age(time: number, now: number): string {
	const m = Math.floor((now - time) / 60_000);
	return m < 1 ? "now" : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
}

function fit(text: string, cells: number): string {
	if (cells <= 0) return "";
	let width = Bun.stringWidth(text);
	if (width > cells) {
		width = 1;
		let end = 0;
		for (const { segment } of graphemes.segment(text)) {
			const n = Bun.stringWidth(segment);
			if (width + n > cells) break;
			width += n;
			end += segment.length;
		}
		text = `${text.slice(0, end)}…`;
	}
	return text + " ".repeat(cells - width);
}

function sidebar(pi: ExtensionAPI, ctx: ExtensionContext, hasShortcut: boolean): SidebarModel {
	const { AgentRegistry, MAIN_AGENT_ID, SessionManager, probeSessionLeases, readSessionHeaderId } = pi.pi;
	const registry = AgentRegistry.global();
	const manager = ctx.sessionManager;
	const folded = new Set<string>();
	const expanded = new Set<string>();
	const unread = new Set<string>();
	let saved: Saved[] = [];
	let projects = new Map<string, Saved[]>();
	let unavailable = new Set<string>();
	let focused: string = MAIN_AGENT_ID;
	let picked: Saved | undefined;
	let host: ExtensionUiHost | undefined;
	let refreshId = 0;
	let offset = 0;
	let reveal = false;
	let activity: number;
	let failure = false;
	let revision = 0;

	function redraw() {
		revision++;
		host?.requestRender();
	}

	function history(rows: SessionInfo[]) {
		const groups = new Map<string, Saved[]>([[manager.getCwd(), []]]);
		const entries: Saved[] = [];
		const seen = new Set([manager.getSessionId()]);
		for (const row of rows) {
			if (seen.has(row.id) || row.path === manager.getSessionFile()) continue;
			seen.add(row.id);
			const { id, cwd, path } = row;
			const title = clean(row.title) || `Untitled · ${row.created.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
			const entry = { id, cwd, path, title, time: row.modified.getTime() };
			entries.push(entry);
			if (!groups.has(cwd)) groups.set(cwd, []);
			groups.get(cwd)!.push(entry);
		}
		const leases = probeSessionLeases(entries.map(s => s.id));
		unavailable = new Set([...leases.held, ...leases.unknown]);
		projects = groups;
		saved = entries;
		failure = false;
		redraw();
	}

	async function refresh() {
		const id = ++refreshId;
		try {
			const { sessions, complete } = await SessionManager.listAllForPicker();
			const preview = id === refreshId && !saved.length && sessions.length > 0;
			if (preview) history(sessions);
			const all = await complete;
			if (id === refreshId && (!preview || all !== sessions)) history(all);
		} catch {
			if (id === refreshId) {
				failure = true;
				redraw();
			}
		}
		return id === refreshId && !failure;
	}

	function busy(command: ExtensionContext) {
		return !command.isIdle() || command.hasPendingMessages() ||
			registry.list().some(r => r.kind === "sub" && r.status === "running");
	}

	// The extension switchSession API deliberately rejects project changes. Only the
	// built-in /resume command can rescope the project and roll it back on failure.
	function prepareResume(target: Saved, context: ExtensionContext) {
		if (focused !== MAIN_AGENT_ID || busy(context) || context.ui.getEditorText() !== "") return false;
		if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(target.id)) return false;
		const leases = probeSessionLeases([target.id]);
		if (leases.held.length || leases.unknown.length) return false;
		context.ui.setEditorText(`/resume ${target.id}`);
		context.ui.notify("Press Enter to resume the selected session.", "info");
		return true;
	}

	async function open(command: ExtensionCommandContext) {
		const warn = (message: string) => command.ui.notify(message, "warning");
		if (busy(command)) return warn("Finish active work and queued messages before switching sessions.");
		if (!await refresh()) return warn("Couldn't refresh the session list.");
		const listing = refreshId;
		const choices = saved.filter(s => !unavailable.has(s.id));
		if (picked) {
			const index = choices.findIndex(s => s.id === picked?.id && s.path === picked?.path);
			if (index < 0) {
				picked = undefined;
				redraw();
				return warn("Your selection is no longer available. Run /sidebar open to choose another session.");
			}
			if (index > 0) choices.unshift(...choices.splice(index, 1));
		}
		if (!choices.length) return warn("No inactive sessions available.");
		const now = Date.now();
		const labels = choices.map((s, i) => `${i + 1}. ${project(s.cwd)} / ${s.title} · ${age(s.time, now)}`);
		const choice = await command.ui.select("Open session", labels);
		if (!choice) return;
		const target = choices[labels.indexOf(choice)];
		if (!target || listing !== refreshId) return;
		try {
			// The picker can stay open while another terminal moves or resumes its target.
			const id = await readSessionHeaderId(target.path);
			if (listing !== refreshId) return;
			if (id !== target.id || id === manager.getSessionId() || target.path === manager.getSessionFile()) {
				return warn("That session changed. Reopen the picker.");
			}
			const { held, unknown } = probeSessionLeases([id]);
			if (held.length || unknown.length || busy(command)) return warn("Session busy or unavailable. No switch made.");
			if (target.cwd !== manager.getCwd()) {
				if (!prepareResume(target, command)) warn("Use /resume from an empty main prompt to switch projects.");
				return;
			}
			if ((await command.switchSession(target.path)).cancelled) warn("Session switch cancelled.");
		} catch {
			warn("Couldn't switch sessions. Check the session with /resume.");
		}
	}

	function focus(id: string) {
		picked = undefined;
		redraw();
		if (!ctx.ui.focusAgent) return ctx.ui.notify("Agent focus requires sidebar support in omp.", "warning");
		void ctx.ui.focusAgent(id === MAIN_AGENT_ID ? undefined : id).catch(() => {
			ctx.ui.notify("Can't focus that agent. Check its status in Agent Hub.", "warning");
		});
	}

	function tree(now: number): Row[] {
		const rows: Row[] = [];
		const children = new Map<string, AgentRef[]>();
		const root = manager.getSessionId();
		for (const ref of registry.list()) {
			if (ref.kind !== "sub" || (ref.history?.rootSessionId && ref.history.rootSessionId !== root)) continue;
			const parent = ref.parentId ?? MAIN_AGENT_ID;
			if (!children.has(parent)) children.set(parent, []);
			children.get(parent)!.push(ref);
		}
		function agent(id: string, depth: number, ref?: AgentRef) {
			const status = ref?.status ?? (ctx.isIdle() ? "idle" : "running");
			const selected = focused === id;
			const fold = children.has(id) ? `a:${id}` : undefined;
			const marker = unread.has(id) ? "●" : status === "running" ? "◉" :
				status === "aborted" ? "!" : selected ? "›" : status === "parked" ? "○" : "·";
			const tone = status === "aborted" ? "error" : status === "running" ? "success" :
				selected || unread.has(id) ? "accent" : "dim";
			rows.push({
				depth, selected, fold, marker, tone,
				// displayName can be the same role ("task") for every sibling. Activity text can include input.
				label: ref ? clean(id) : clean(manager.getSessionName()) || "Current session",
				status: status === "running" ? "live" : ref?.lifecycle?.acceptedAt ? "done" : ref?.status,
				tail: age(ref?.lastActivity ?? activity, now),
				activate: () => focus(id),
			});
			if (fold && !folded.has(fold)) for (const child of children.get(id)!) agent(child.id, depth + 1, child);
		}
		for (const [cwd, entries] of projects) {
			const current = manager.getCwd() === cwd;
			const fold = `p:${cwd}`;
			rows.push({ depth: 0, label: project(cwd), fold, tail: String(entries.length + Number(current)) });
			if (folded.has(fold)) continue;
			if (current) agent(MAIN_AGENT_ID, 1);
			const count = expanded.has(cwd) ? entries.length : Math.min(entries.length, previewCount);
			for (let i = 0; i < count; i++) {
				const entry = entries[i];
				const locked = unavailable.has(entry.id);
				rows.push({ depth: 1, label: entry.title, tail: locked ? "busy" : age(entry.time, now),
					marker: picked?.id === entry.id ? "→" : "", tone: "accent",
					activate() {
						if (locked) return ctx.ui.notify("Already open or unavailable. Use /sidebar refresh to check again.", "info");
						picked = entry;
						if (!prepareResume(entry, ctx)) ctx.ui.notify("Run /sidebar open to resume the selected session.", "info");
						redraw();
					},
				});
			}
			if (entries.length > previewCount) rows.push({ depth: 1,
				label: expanded.has(cwd) ? "Show less" : `+ ${entries.length - previewCount} more`,
				activate() { if (!expanded.delete(cwd)) expanded.add(cwd); redraw(); },
			});
		}
		return rows;
	}

	function view(ui: ExtensionUiHost, theme: ExtensionTheme): ExtensionSidebar {
		host = ui;
		const timer = ctx.setInterval(redraw, 60_000);
		let hits: (((col: number) => void) | undefined)[] = [];
		let maxOffset = 0;
		let cached: { revision: number; width: number; title?: string; lines: string[] } | undefined;
		return {
			dispose() {
				ctx.clearTimer(timer);
				if (host === ui) host = undefined;
			},
			render(width, height) {
				if (height < 1) return [];
				// Host repaints can be much more frequent than changes to this column.
				const title = manager.getSessionName();
				if (cached?.revision === revision && cached.width === width && cached.lines.length === height && cached.title === title) {
					return cached.lines;
				}
				const rows = tree(Date.now());
				const body = Math.max(0, height - 2);
				maxOffset = Math.max(0, rows.length - body);
				if (reveal) {
					const i = rows.findIndex(r => r.selected);
					if (i >= 0 && (i < offset || i >= offset + body)) offset = Math.max(0, i - Math.floor(body / 2));
					reveal = false;
				}
				offset = Math.min(offset, maxOffset);
				const lines: string[] = [];
				hits = [];
				const edge = theme.fg("borderMuted", "│");
				const content = width - 1;
				const hint = hasShortcut && content >= 21 ? "Ctrl+Alt+B " : "";
				lines.push(theme.bold(theme.fg("accent", fit(" Projects", content - hint.length))) + theme.fg("dim", hint) + edge);
				if (height === 1) return lines;
				const blank = " ".repeat(content) + edge;
				for (let i = 0; i < body; i++) {
					const row = rows[offset + i];
					if (!row) { lines.push(blank); continue; }
					const indent = Math.min(row.depth * 2, content - 14) + 1;
					const disclosure = row.fold ? folded.has(row.fold) ? "▸" : "▾" : "";
					const icon = (disclosure + (row.marker ?? "")) || " ";
					const space = content - indent - icon.length - 1;
					let tail = row.tail ? ` ${row.tail} ` : " ";
					if (row.status && space - tail.length - row.status.length >= 9) tail = ` ${row.status}${tail}`;
					const label = fit(row.label, space - tail.length);
					const text = !row.depth ? theme.bold(label) : row.selected ? theme.bold(theme.fg("accent", label)) : label;
					const line = " ".repeat(indent) + theme.fg(row.tone ?? "muted", icon) + " " + text + theme.fg("dim", tail);
					lines.push((row.selected ? theme.bg("selectedBg", line) : line) + edge);
					hits[i + 1] = col => {
						if (col >= content) return;
						if (row.fold && (!row.depth || col === indent)) {
							if (!folded.delete(row.fold)) folded.add(row.fold);
							redraw();
						} else row.activate?.();
					};
				}
				const footer = failure ? " /sidebar refresh" : picked ? " → /sidebar open" : " /sidebar open";
				const position = maxOffset ? `${offset + 1}/${rows.length} ` : "";
				lines.push(theme.fg(picked || failure ? "accent" : "dim", fit(footer, content - position.length) + position) + edge);
				cached = { revision, width, title, lines };
				return lines;
			},
			onMouse({ kind, row, col }) {
				if (kind === "click") return hits[row]?.(col);
				offset = Math.max(0, Math.min(maxOffset, offset + (kind === "up" ? -3 : 3)));
				redraw();
			},
		};
	}

	const unsubscribe = registry.onChange(({ type, ref }) => {
		if (ref.kind === "advisor") return;
		if (type === "removed" || type === "registered") unread.delete(ref.id);
		if (type === "status_changed" && ref.id !== focused && ref.status !== "running") unread.add(ref.id);
		redraw();
	});
	return {
		view, open, refresh,
		reset() {
			++refreshId;
			focused = MAIN_AGENT_ID;
			picked = undefined;
			activity = Date.parse(manager.getLeafEntry()?.timestamp ?? manager.getHeader()?.timestamp ?? "") || Date.now();
			unread.clear();
			folded.clear();
			offset = 0;
			projects = new Map([[manager.getCwd(), []]]);
			saved = [];
		},
		activity() { activity = Date.now(); redraw(); },
		show(id: string = MAIN_AGENT_ID) {
			focused = id;
			unread.delete(id);
			folded.delete(`p:${manager.getCwd()}`);
			if (id !== MAIN_AGENT_ID) folded.delete(`a:${MAIN_AGENT_ID}`);
			for (let parent = registry.get(id)?.parentId; parent; parent = registry.get(parent)?.parentId) {
				folded.delete(`a:${parent}`);
			}
			reveal = true;
			redraw();
		},
		dispose() { ++refreshId; unsubscribe(); },
	};
}

export default function extension(pi: ExtensionAPI) {
	let model: SidebarModel | undefined;
	let removeKey: (() => void) | undefined;
	let visible = true;
	let width = 32;

	function mount(ctx: ExtensionContext, refresh = true) {
		if (!model) return;
		ctx.ui.setSidebar?.(key, visible ? model.view : undefined, { width });
		if (visible && refresh) void model.refresh();
	}
	function toggle(ctx: ExtensionContext) {
		visible = !visible;
		mount(ctx);
	}
	function reset(_: unknown, ctx: ExtensionContext) {
		model?.reset();
		mount(ctx);
	}
	function dispose() {
		removeKey?.();
		removeKey = undefined;
		model?.dispose();
		model = undefined;
	}
	pi.on("session_start", (event, ctx) => {
		if (!ctx.hasUI || ctx.agent.kind !== "main" || !ctx.ui.setSidebar) return;
		dispose();
		if (ctx.ui.composer && !pi.getShortcutConflict(shortcut)) {
			removeKey = ctx.ui.composer.addKeyHandler(event => {
				if (event.id !== shortcut) return false;
				if (event.kind === "press") toggle(ctx);
				return true;
			});
		}
		model = sidebar(pi, ctx, !!removeKey);
		reset(event, ctx);
	});
	pi.on("session_switch", reset);
	pi.on("session_branch", reset);
	pi.on("session_shutdown", (_, ctx) => {
		if (model) ctx.ui.setSidebar?.(key, undefined);
		dispose();
	});
	pi.on("agent_view_changed", event => model?.show(event.agentId));
	pi.on("agent_start", () => model?.activity());
	pi.on("agent_end", () => model?.activity());
	pi.on("turn_end", () => model?.activity());
	pi.registerCommand("sidebar", {
		description: "Toggle projects and agents, or use open, refresh, show, hide, width 20..60",
		async handler(args, ctx) {
			if (!model) return ctx.ui.notify("Sidebar requires the fullscreen sidebar build of omp.", "warning");
			const action = args.trim();
			if (!action) return toggle(ctx);
			if (action === "open") return model.open(ctx);
			if (action === "refresh") { await model.refresh(); return; }
			const wasVisible = visible;
			if (action === "show" || action === "hide") visible = action === "show";
			else if (/^width\s+(?:[2-5]\d|60)$/.test(action)) {
				width = Number(action.slice(5));
				visible = true;
			} else return ctx.ui.notify("/sidebar [show | hide | open | refresh | width 20..60]", "warning");
			mount(ctx, !wasVisible);
		},
	});
}
