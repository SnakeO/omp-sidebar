import { basename } from "node:path";
import { FilePane, registerPreview } from "./file-pane";
import type {
	AgentRef, ExtensionAPI, ExtensionCommandContext, ExtensionContext, ExtensionSidebar,
	ExtensionTheme, ExtensionUiHost, KeyId, SessionInfo,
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
	focusTree(width: number): void;
	capturing(width: number): boolean;
	navigate(id: string): void;
	dispose(): void;
}
type Row = {
	id: string;
	label: string;
	depth: number;
	branch?: string;
	gap?: boolean;
	saved?: boolean;
	tail?: string;
	status?: string;
	marker?: string;
	tone?: string;
	selected?: boolean;
	fold?: boolean;
	activate?(): void;
};

// Session titles and directory names are untrusted terminal text. Never fall back to prompt previews.
function clean(text: string | undefined): string {
	return Bun.stripANSI(text ?? "").split(/[\r\n\u2028\u2029]/, 1)[0]
		.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "").trim();
}

function fitSession(title: string, cells: number): string {
	if (cells < 4 || !/^\p{Extended_Pictographic}/u.test(title)) return fit(title, cells);
	const icon = graphemes.segment(title).containing(0)!.segment;
	const rest = title.slice(icon.length).trimStart();
	if (!rest) return fit(title, cells);

	// iTerm draws VS16 over two cells but advances only one on its alternate screen.
	// A combining grapheme joiner keeps omp from counting the base + VS16 as wide.
	// Reserve three cells (picture and gap) either way. Never change the stored title.
	const iterm = process.env.TERM_PROGRAM === "iTerm.app" || process.env.LC_TERMINAL === "iTerm2";
	if (iterm && /^.\ufe0f$/u.test(icon) && Bun.stringWidth(icon.slice(0, -1)) === 1) {
		return icon.slice(0, -1) + "\u034f\ufe0f  " + fit(rest, cells - 3);
	}
	return icon + " " + fit(rest, cells - Bun.stringWidth(icon) - 1);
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

function focusShortcut(pi: ExtensionAPI, configured: string): KeyId | undefined {
	if (!configured || configured === "off") return;
	const id = pi.pi.canonicalKeyId(configured);
	if (id === shortcut) return;
	// Never take an ordinary typing key, even if the editor has no explicit binding for it.
	const base = id.replace(/^(?:(?:ctrl|alt|shift|super)\+)+/, "");
	if (/^(?:[a-z0-9]|space)$/.test(base)) {
		if (!/(?:ctrl|alt|super)\+/.test(id)) return;
	} else if (!/^(?:f(?:[1-9]|1[0-2])|left|right|up|down|home|end|pageUp|pageDown|tab|insert|delete|backspace|escape|enter)$/.test(base)) return;
	if (!pi.getShortcutConflict(id as KeyId)) return id as KeyId;
}

function sidebar(
	pi: ExtensionAPI, ctx: ExtensionContext, hasShortcut: boolean, focusKey: KeyId | undefined,
	onResize: (width: number) => void,
): SidebarModel {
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
	let painted = false;
	let cursor: string | undefined;
	let rowCache: Row[] | undefined;

	function repaint() {
		revision++;
		host?.requestRender();
	}

	function redraw() {
		rowCache = undefined;
		repaint();
	}

	function blur() {
		if (!cursor) return;
		cursor = undefined;
		repaint();
	}

	function fits(width: number) {
		const size = host?.size();
		return size && size.columns >= width + 60 && size.rows >= 3;
	}

	function unfold(id: string) {
		folded.delete(`p:${manager.getCwd()}`);
		if (id !== MAIN_AGENT_ID) folded.delete(`a:${MAIN_AGENT_ID}`);
		for (let parent = registry.get(id)?.parentId; parent; parent = registry.get(parent)?.parentId) {
			folded.delete(`a:${parent}`);
		}
	}

	function toggleFold(id: string) {
		if (!folded.delete(id)) folded.add(id);
		redraw();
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
		cursor = undefined;
		picked = undefined;
		redraw();
		if (!ctx.ui.focusAgent) return ctx.ui.notify("Agent focus requires sidebar support in omp.", "warning");
		void ctx.ui.focusAgent(id === MAIN_AGENT_ID ? undefined : id).catch(() => {
			ctx.ui.notify("Can't focus that agent. Check its status in Agent Hub.", "warning");
		});
	}

	function tree(): Row[] {
		if (rowCache) return rowCache;
		const now = Date.now();
		const rows: Row[] = [];
		const children = new Map<string, AgentRef[]>();
		const root = manager.getSessionId();
		for (const ref of registry.list()) {
			if (ref.kind !== "sub" || (ref.history?.rootSessionId && ref.history.rootSessionId !== root)) continue;
			const parent = ref.parentId ?? MAIN_AGENT_ID;
			if (!children.has(parent)) children.set(parent, []);
			children.get(parent)!.push(ref);
		}
		function agent(id: string, depth: number, ref?: AgentRef, guides = "", last = true) {
			const status = ref?.status ?? (ctx.isIdle() ? "idle" : "running");
			const selected = focused === id;
			const fold = children.has(id);
			const marker = unread.has(id) ? "●" : status === "running" ? "◉" :
				status === "aborted" ? "!" : selected ? "›" : status === "parked" ? "○" : "·";
			const tone = status === "aborted" ? "error" : status === "running" ? "success" :
				selected || unread.has(id) ? "accent" : "dim";
			rows.push({
				id: `a:${id}`, depth, selected, fold, marker, tone,
				branch: ref ? guides + (last ? "└─" : "├─") : undefined,
				// displayName can be the same role ("task") for every sibling. Activity text can include input.
				label: ref ? clean(id) : clean(manager.getSessionName()) || "Current session",
				status: status === "running" ? "live" : ref?.lifecycle?.acceptedAt ? "done" : ref?.status,
				tail: age(ref?.lastActivity ?? activity, now),
				activate: () => focus(id),
			});
			if (!fold || folded.has(`a:${id}`)) return;
			const group = children.get(id)!;
			const next = ref ? guides + (last ? "  " : "│ ") : "";
			for (const [i, child] of group.entries()) agent(child.id, depth + 1, child, next, i === group.length - 1);
		}
		for (const [cwd, entries] of projects) {
			const current = manager.getCwd() === cwd;
			const fold = `p:${cwd}`;
			rows.push({ id: fold, depth: 0, label: project(cwd), gap: rows.length > 0, fold: true,
				tail: String(entries.length + Number(current)) });
			if (folded.has(fold)) continue;
			if (current) agent(MAIN_AGENT_ID, 1);
			const count = expanded.has(cwd) ? entries.length : Math.min(entries.length, previewCount);
			for (let i = 0; i < count; i++) {
				const entry = entries[i];
				const locked = unavailable.has(entry.id);
				rows.push({ id: `s:${entry.id}`, depth: 1, label: entry.title, tail: locked ? "busy" : age(entry.time, now),
					saved: true, gap: current && i === 0,
					marker: picked?.id === entry.id ? "→" : "", tone: "accent",
					activate() {
						if (locked) return ctx.ui.notify("Already open or unavailable. Use /sidebar refresh to check again.", "info");
						cursor = undefined;
						picked = entry;
						if (!prepareResume(entry, ctx)) ctx.ui.notify("Run /sidebar open to resume the selected session.", "info");
						redraw();
					},
				});
			}
			if (entries.length > previewCount) rows.push({ id: `m:${cwd}`, depth: 1,
				label: expanded.has(cwd) ? "Show less" : `+ ${entries.length - previewCount} more`,
				activate() {
					if (!expanded.delete(cwd)) {
						expanded.add(cwd);
						if (cursor) cursor = `s:${entries[previewCount].id}`;
					}
					redraw();
				},
			});
		}
		rowCache = rows;
		return rows;
	}

	function navigate(id: string) {
		if (id === "escape" || id === focusKey) return blur();
		const rows = tree();
		const index = rows.findIndex(row => row.id === cursor);
		const row = rows[index];
		if (!row) return blur();
		let next = index;
		switch (id) {
			case "up": next--; break;
			case "down": next++; break;
			case "enter":
				if (row.activate) row.activate();
				else if (row.fold) toggleFold(row.id);
				return;
			case "left":
				if (row.fold && !folded.has(row.id)) return toggleFold(row.id);
				while (next > 0 && rows[next].depth >= row.depth) next--;
				if (rows[next].depth >= row.depth) return;
				break;
			case "right":
				if (row.fold && folded.has(row.id)) return toggleFold(row.id);
				if (rows[next + 1]?.depth > row.depth) next++;
				break;
			default: return;
		}
		if (next !== index && rows[next]) {
			cursor = rows[next].id;
			repaint();
		}
	}

	function view(ui: ExtensionUiHost, theme: ExtensionTheme): ExtensionSidebar {
		host = ui;
		const timer = ctx.setInterval(redraw, 60_000);
		let hits: (((col: number) => void) | undefined)[] = [];
		let maxOffset = 0;
		let cached: { revision: number; width: number; title?: string; lines: string[] } | undefined;
		return {
			onResize,
			dispose() {
				ctx.clearTimer(timer);
				if (host === ui) {
					host = undefined;
					painted = false;
					cursor = undefined;
				}
			},
			render(width, height) {
				painted = height >= 3;
				if (!painted && cursor) {
					cursor = undefined;
					cached = undefined;
				}
				if (height < 1) return [];
				// Host repaints can be much more frequent than changes to this column.
				const title = manager.getSessionName();
				if (cached?.revision === revision && cached.width === width && cached.lines.length === height && cached.title === title) {
					return cached.lines;
				}
				if (cached?.title !== title) rowCache = undefined;
				const rows = tree();
				const body = Math.max(0, height - 2);
				// Offsets and keyboard focus count real rows only. Never scroll to a spacer.
				const spaced = body >= 8;
				function pageStart(end: number) {
					let start = end;
					let remaining = body - 1;
					while (start > 0) {
						remaining -= spaced && rows[start].gap ? 2 : 1;
						if (remaining < 0) break;
						start--;
					}
					return start;
				}
				maxOffset = pageStart(rows.length - 1);
				if (cursor || reveal) {
					const i = cursor ? rows.findIndex(r => r.id === cursor) : rows.findIndex(r => r.selected);
					if (i < 0) cursor = undefined;
					else if (i < offset) offset = i;
					else offset = Math.max(offset, pageStart(i));
					reveal = false;
				}
				offset = Math.min(offset, maxOffset);
				const lines: string[] = [];
				hits = [];
				const edge = theme.fg("muted", "│");
				const content = width - 1;
				const hint = hasShortcut && content >= 21 ? "Ctrl+Alt+B " : "";
				lines.push(theme.bold(theme.fg("accent", fit(" Projects", content - hint.length))) + theme.fg("dim", hint) + edge);
				if (height === 1) return lines;
				const blank = " ".repeat(content) + edge;
				for (let i = offset; i < rows.length && lines.length <= body; i++) {
					const row = rows[i];
					if (spaced && row.gap && i !== offset) {
						lines.push(blank);
						if (lines.length > body) break;
					}
					const indent = Math.min(row.depth * 2, content - 14) + 1;
					const prefix = row.branch ? "   " + theme.fg("muted", row.branch.slice(3 - indent)) : " ".repeat(indent);
					const disclosure = row.fold ? folded.has(row.id) ? "▸" : "▾" : "";
					const icon = (disclosure + (row.marker ?? "")) || " ";
					const space = content - indent - icon.length - 1;
					let tail = row.tail ? ` ${row.tail} ` : " ";
					if (!row.depth && space >= 18) tail = ` ${row.tail} chat${row.tail === "1" ? "" : "s"} `;
					if (row.status && space - tail.length - row.status.length >= 9) tail = ` ${row.status}${tail}`;
					const label = (row.depth === 1 ? fitSession : fit)(row.label, space - tail.length);
					const text = cursor === row.id ? theme.inverse(label) : !row.depth ? theme.bold(label) :
						row.selected ? theme.bold(theme.fg("accent", label)) : row.saved ? theme.fg("muted", label) : label;
					const line = prefix + theme.fg(row.tone ?? "muted", icon) + " " + text + theme.fg("dim", tail);
					hits[lines.length] = col => {
						if (col >= content) return;
						if (row.fold && (!row.depth || col === indent)) toggleFold(row.id);
						else row.activate?.();
					};
					lines.push((row.selected ? theme.bg("selectedBg", line) : line) + edge);
				}
				while (lines.length <= body) lines.push(blank);
				const position = maxOffset ? `${offset + 1}/${rows.length} ` : "";
				const room = content - position.length;
				let footer = failure ? " /sidebar refresh" : picked ? " → /sidebar open" : " /sidebar open";
				if (cursor) footer = room >= 18 ? " Esc back · ↑↓ ↵" : " Esc back";
				else if (focusKey && footer.length + focusKey.length + 3 <= room) footer += ` · ${focusKey}`;
				lines.push(theme.fg(cursor || picked || failure ? "accent" : "dim", fit(footer, room) + position) + edge);
				cached = { revision, width, title, lines };
				return lines;
			},
			onMouse({ kind, row, col }) {
				blur();
				if (kind === "click") return hits[row]?.(col);
				offset = Math.max(0, Math.min(maxOffset, offset + (kind === "up" ? -3 : 3)));
				repaint();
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
		view, open, refresh, navigate,
		focusTree(width) {
			if (!fits(width)) return;
			unfold(focused);
			cursor = `a:${focused}`;
			redraw();
		},
		capturing(width) {
			if (!cursor) return false;
			// Inline and too-narrow terminals don't render the mounted view at all.
			if (painted && fits(width)) return true;
			blur();
			return false;
		},
		reset() {
			cursor = undefined;
			rowCache = undefined;
			reveal = false;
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
			unfold(id);
			reveal = true;
			redraw();
		},
		dispose() { ++refreshId; unsubscribe(); },
	};
}

export default function extension(pi: ExtensionAPI) {
	const configured = process.env.OMP_SIDEBAR_FOCUS_KEY?.trim().toLowerCase() ?? "shift+left";
	let model: SidebarModel | undefined;
	let preview: FilePane | undefined;
	registerPreview(pi, () => preview);
	let removeKey: (() => void) | undefined;
	let removePaste: (() => void) | undefined;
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
		preview?.show(ctx.sessionManager.getSessionId());
		mount(ctx);
	}
	function dispose() {
		removeKey?.();
		removeKey = undefined;
		removePaste?.();
		removePaste = undefined;
		preview?.dispose();
		preview = undefined;
		model?.dispose();
		model = undefined;
	}
	pi.on("session_start", (event, ctx) => {
		if (!ctx.hasUI || ctx.agent.kind !== "main" || !ctx.ui.setSidebar) return;
		dispose();
		const composer = ctx.ui.composer;
		const canToggle = !!composer && !pi.getShortcutConflict(shortcut);
		const focusKey = composer && focusShortcut(pi, configured);
		if (ctx.ui.supportsRightSidebar) preview = new FilePane(pi, ctx, () => visible ? width : 0);
		const right = preview && focusShortcut(pi, process.env.OMP_PREVIEW_FOCUS_KEY ?? "shift+right");
		const toggleRight = preview && focusShortcut(pi, process.env.OMP_PREVIEW_TOGGLE_KEY ?? "ctrl+alt+f");
		const panel = sidebar(pi, ctx, canToggle, focusKey, requested => {
			const next = Math.max(20, Math.min(60, requested));
			if (next === width) return;
			width = next;
			mount(ctx, false);
		});
		model = panel;
		if (composer && (canToggle || focusKey || right || toggleRight)) {
			let exitKey: string | undefined;
			removeKey = composer.addKeyHandler(({ id, kind, text }) => {
				if (kind === "press") exitKey = undefined;
				else if (id === exitKey) return true;
				if (canToggle && id === shortcut) {
					if (kind === "press") toggle(ctx);
					return true;
				}
				if (preview && id !== focusKey && (id === right || id === toggleRight)) {
					if (kind === "press") {
						if (panel.capturing(width)) panel.navigate("escape");
						if (id === right) preview.focus(); else preview.toggle();
					}
					return true;
				}
				if (preview?.capturing()) {
					if (id === focusKey) preview.blur();
					else {
						if (kind === "press" || kind === "repeat") preview.navigate(id, text);
						return true;
					}
				}
				if (!panel.capturing(width)) {
					if (id !== focusKey) return false;
					if (kind === "press") {
						if (!visible) toggle(ctx);
						panel.focusTree(width);
					}
					return true;
				}
				if (kind === "press" || (kind === "repeat" && (id === "up" || id === "down"))) {
					panel.navigate(id);
					// A held Enter must not also submit a prepared /resume or the user's draft.
					if (!panel.capturing(width)) exitKey = id;
				}
				return true;
			}, { capture: true });
			if (focusKey || right) removePaste = composer.addPasteHandler(() => panel.capturing(width) || !!preview?.capturing(), { capture: true });
		}
		reset(event, ctx);
	});
	pi.on("session_switch", reset);
	pi.on("session_branch", reset);
	pi.on("session_shutdown", (_, ctx) => {
		if (model) ctx.ui.setSidebar?.(key, undefined);
		dispose();
	});
	pi.on("agent_view_changed", event => {
		model?.show(event.agentId);
		preview?.show(event.sessionId);
	});
	pi.on("agent_start", () => model?.activity());
	pi.on("agent_end", () => model?.activity());
	pi.on("turn_end", () => model?.activity());
	pi.registerCommand("sidebar", {
		description: "Toggle projects and agents, or use open, refresh, show, hide, width 20..60",
		async handler(args, ctx) {
			if (!model) return ctx.ui.notify("Sidebar requires the fullscreen sidebar build of omp.", "warning");
			const action = args.trim();
			if (!action) return toggle(ctx);
			if (action === "preview" && preview) return preview.toggle();
			if (action === "image-info" && preview) return ctx.ui.notify(preview.info(), "info");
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
