import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { FilePane, registerPreview } from "./file-pane";
import type {
  AgentRef,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionSidebar,
  ExtensionTheme,
  ExtensionUiHost,
  ExtensionUserMessages,
  KeyId,
  SessionInfo,
} from "@oh-my-pi/pi-coding-agent";

const key = "omp-sidebar";
const shortcut = "ctrl+alt+b";
const previewCount = 5;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

type Saved = Pick<SessionInfo, "id" | "cwd" | "path"> & { title: string; time: number };
type AgentSession = NonNullable<AgentRef["session"]>;
interface SidebarModel {
  view(ui: ExtensionUiHost, theme: ExtensionTheme): ExtensionSidebar;
  open(ctx: ExtensionCommandContext): Promise<void>;
  rename(): Promise<void>;
  refresh(): Promise<boolean>;
  reset(): void;
  activity(): void;
  show(id?: string): void;
  cycle(width: number, reopening: boolean): void;
  interrupt(): void;
  capturing(width: number): boolean;
  navigate(id: string): void;
  dispose(): void;
}
type Row = {
  id: string;
  label: string;
  depth: number;
  nameKey?: string;
  renameTarget?: AgentRef;
  branch?: string;
  gap?: boolean;
  saved?: boolean;
  tail?: string;
  status?: string;
  marker?: string;
  tone?: string;
  selected?: boolean;
  fold?: boolean;
  agent?: AgentRef;
  activate?(): void;
};

function pauseSession(ref: AgentRef) {
  const { session, status } = ref;
  if (
    ref.kind !== "sub" ||
    ref.runsElsewhere ||
    typeof session?.setPaused !== "function" ||
    typeof session.pauseRequested !== "boolean"
  )
    return;
  // A requested pause must stay releasable across a transient idle notification.
  if (status !== "running" && !(status === "idle" && session.pauseRequested)) return;
  if (ref.lifecycle?.acceptedAt !== undefined && session.runStartedAt === undefined) return;
  return session;
}

// Session titles and directory names are untrusted terminal text. Never fall back to prompt previews.
function clean(text: string | undefined): string {
  return Bun.stripANSI(text ?? "")
    .split(/[\r\n\u2028\u2029]/, 1)[0]
    .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "")
    .trim();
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
  return m < 1
    ? "now"
    : m < 60
      ? `${m}m`
      : m < 1440
        ? `${Math.floor(m / 60)}h`
        : `${Math.floor(m / 1440)}d`;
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
  } else if (
    !/^(?:f(?:[1-9]|1[0-2])|left|right|up|down|home|end|pageUp|pageDown|tab|insert|delete|backspace|escape|enter)$/.test(
      base,
    )
  )
    return;
  if (!pi.getShortcutConflict(id as KeyId)) return id as KeyId;
}

function sidebar(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  hasShortcut: boolean,
  focusKey: KeyId | undefined,
  hide: () => void,
  onResize: (width: number) => void,
): SidebarModel {
  const { AgentRegistry, MAIN_AGENT_ID, SessionManager, probeSessionLeases, readSessionHeaderId } =
    pi.pi;
  const registry = AgentRegistry.global();
  const manager = ctx.sessionManager;
  const directory = join(pi.pi.getAgentDir(), key);
  const namesFile = join(directory, "names.sqlite");
  const names = new Map<string, string>();
  let renaming = false;
  let epoch = 0;
  const folded = new Set<string>();
  const expanded = new Set<string>();
  const unread = new Set<string>();
  let saved: Saved[] = [];
  let showAll = false;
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
  let resumeCursor: string | undefined;
  let rowCache: Row[] | undefined;
  const tabs = !!ctx.ui.listUserMessages && !!ctx.ui.navigateUserMessage;
  let tab: "Projects" | "Messages" = "Projects";
  let messageFocus = false;
  let messages: ExtensionUserMessages | undefined;
  let top = 0;
  let selected = 0;
  let page = 1;
  let opening = false;
  const closing = new WeakSet<AgentRef>();
  const killed = new WeakSet<AgentRef>();
  const changingPause = new WeakSet<AgentSession>();
  let hits: (((col: number) => void) | undefined)[] = [];
  type Arm =
    | { kind: "rewind"; sessionId: string; entryId: string; row: number; at: number; timer: Timer }
    | { kind: "agent"; ref: AgentRef; row: number; at: number; timer: Timer };
  let arm: Arm | undefined;

  function repaint() {
    revision++;
    host?.requestRender();
  }

  function redraw() {
    rowCache = undefined;
    repaint();
  }

  function interrupt() {
    if (!arm) return;
    ctx.clearTimer(arm.timer);
    arm = undefined;
    repaint();
  }

  function blur() {
    if (!cursor && !messageFocus) return;
    cursor = undefined;
    messageFocus = false;
    interrupt();
    repaint();
  }

  function invalidateHits() {
    hits = [];
    interrupt();
  }

  function selectTab(next: typeof tab, keyboard: boolean) {
    invalidateHits();
    tab = next;
    messageFocus = keyboard && next === "Messages";
    if (keyboard && next === "Projects" && !cursor) {
      unfold(focused);
      cursor = `a:${focused}`;
      rowCache = undefined;
    }
    repaint();
  }

  // The host caches the projection. Remap positions by entry ID only when the branch changes.
  function syncMessages(body: number) {
    const next = ctx.ui.listUserMessages!();
    const old = messages;
    const changed =
      !old ||
      old.sessionId !== next.sessionId ||
      old.leafId !== next.leafId ||
      old.rows !== next.rows;
    if (!changed && page === body) return false;
    invalidateHits();
    const same = old && old.sessionId === next.sessionId;
    const bottom = !same || top + page >= old.rows.length;
    const last = Math.max(0, next.rows.length - 1);
    const max = Math.max(0, next.rows.length - body);
    function locate(index: number) {
      const id = old?.rows[index]?.id;
      return next.rows[index]?.id === id ? index : next.rows.findIndex((row) => row.id === id);
    }
    top = bottom ? max : Math.max(0, Math.min(max, locate(top)));
    selected =
      !same || !old.rows.length || (bottom && selected === old.rows.length - 1)
        ? last
        : locate(selected);
    if (selected < 0) selected = top;
    page = body;
    messages = next;
    if (messageFocus) top = Math.max(selected - page + 1, Math.min(top, selected));
    revision++;
    return true;
  }

  async function act(sessionId: string, entryId: string, action: "jump" | "rewind") {
    if (opening) return;
    interrupt();
    if (action === "rewind") {
      blur();
      opening = true;
    }
    try {
      if (!(await ctx.ui.navigateUserMessage!(sessionId, entryId, action))) {
        invalidateHits();
        repaint();
        ctx.ui.notify("Message unavailable in this view", "warning");
      }
    } finally {
      if (action === "rewind") opening = false;
    }
  }

  function rewind(sessionId: string, entryId: string, row: number) {
    if (opening) return;
    const at = performance.now();
    const confirm =
      arm?.kind === "rewind" &&
      arm.sessionId === sessionId &&
      arm.entryId === entryId &&
      arm.row === row &&
      at - arm.at <= 500;
    interrupt();
    if (confirm) return void act(sessionId, entryId, "rewind");
    arm = { kind: "rewind", sessionId, entryId, row, at, timer: ctx.setTimeout(interrupt, 500) };
    repaint();
  }

  function closeAgent(ref: AgentRef, row: number) {
    if (registry.get(ref.id) !== ref) return interrupt();
    if (closing.has(ref) || !ctx.ui.closeAgent) return;
    const at = performance.now();
    const confirm =
      arm?.kind === "agent" && arm.ref === ref && arm.row === row && at - arm.at <= 500;
    interrupt();
    if (!confirm) {
      arm = { kind: "agent", ref, row, at, timer: ctx.setTimeout(interrupt, 500) };
      repaint();
      return;
    }
    closing.add(ref);
    void ctx.ui
      .closeAgent(ref.id)
      .then((closed) => {
        if (closed) killed.add(ref);
        else ctx.ui.notify("Couldn't close agent. Check its status in Agent Hub.", "warning");
      })
      .catch((error) => {
        ctx.ui.notify(
          `Couldn't close agent: ${error instanceof Error ? error.message : String(error)}`,
          "warning",
        );
      })
      .finally(() => {
        closing.delete(ref);
        invalidateHits();
        redraw();
      });
  }

  async function setPaused(ref: AgentRef, session: AgentSession, paused: boolean) {
    if (changingPause.has(session)) return;
    // Act on the session and action painted, never a replacement under the same ID.
    const current = () =>
      registry.get(ref.id) === ref &&
      pauseSession(ref) === session &&
      !closing.has(ref) &&
      !killed.has(ref);
    if (!current() || session.pauseRequested === paused) return redraw();
    changingPause.add(session);
    repaint();
    try {
      await session.setPaused(paused);
    } catch {
      if (host && current())
        ctx.ui.notify(`Couldn't ${paused ? "pause" : "resume"} ${clean(ref.id)}.`, "warning");
    } finally {
      changingPause.delete(session);
      redraw();
    }
  }

  function moveMessage(id: string) {
    if (syncMessages(page)) {
      repaint();
      // Don't activate a new selection before the user has seen it.
      if (id === "enter") return;
    }
    const { rows, sessionId } = messages!;
    if (!rows.length) return;
    switch (id) {
      case "up":
        selected--;
        break;
      case "down":
        selected++;
        break;
      case "home":
        selected = 0;
        break;
      case "end":
        selected = rows.length - 1;
        break;
      case "pageUp":
        selected -= page;
        break;
      case "pageDown":
        selected += page;
        break;
      case "enter":
        return void act(sessionId, rows[selected].id, "jump");
      default:
        return;
    }
    selected = Math.max(0, Math.min(rows.length - 1, selected));
    top = Math.max(selected - page + 1, Math.min(top, selected));
    invalidateHits();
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

  // Cache labels for rendering. Each edit affects one row, so two terminals
  // naming different sessions never overwrite one another's changes.
  function loadNames() {
    if (!existsSync(namesFile)) return names.clear();
    const db = new Database(namesFile, { readonly: true });
    try {
      const entries = db.query<{ id: string; label: string }, []>("SELECT id, label FROM names").all();
      names.clear();
      for (const { id, label } of entries) names.set(id, clean(label));
    } finally {
      db.close();
    }
  }

  function saveName(id: string, label: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const db = new Database(namesFile, { create: true });
    try {
      db.run("CREATE TABLE IF NOT EXISTS names (id TEXT PRIMARY KEY, label TEXT NOT NULL)");
      if (label) db.run("INSERT OR REPLACE INTO names VALUES (?, ?)", [id, label]);
      else db.run("DELETE FROM names WHERE id = ?", [id]);
    } finally {
      db.close();
    }
    if (label) names.set(id, label);
    else names.delete(id);
    invalidateHits();
    redraw();
  }

  async function rename(row = tree().find((r) => r.id === (cursor ?? `a:${focused}`))) {
    if (renaming) return;
    if (!row?.nameKey) return ctx.ui.notify("Select a session or agent to rename.", "info");
    const { nameKey, renameTarget: agent } = row;
    const start = epoch;
    const current = () => start === epoch && (!agent ||
      (registry.get(agent.id) === agent && !closing.has(agent) && !killed.has(agent)));
    if (!current()) return;
    renaming = true;
    interrupt();
    try {
      const value = await ctx.ui.input(`Rename: ${row.label}`, "New sidebar name · blank restores original");
      if (value === undefined || !current()) return;
      const label = clean(value);
      if (!label && value.trim()) return ctx.ui.notify("Enter a visible name.", "warning");
      if (label || names.has(nameKey)) saveName(nameKey, label);
    } catch {
      ctx.ui.notify("Couldn't save the sidebar name.", "warning");
    } finally {
      renaming = false;
    }
  }

  function history(rows: SessionInfo[]) {
    const groups = new Map<string, Saved[]>([[manager.getCwd(), []]]);
    const entries: Saved[] = [];
    const seen = new Set([manager.getSessionId()]);
    for (const row of rows) {
      if (seen.has(row.id) || row.path === manager.getSessionFile()) continue;
      seen.add(row.id);
      const { id, cwd, path } = row;
      const title =
        clean(row.title) ||
        `Untitled · ${row.created.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
      const entry = { id, cwd, path, title, time: row.modified.getTime() };
      entries.push(entry);
      if (!groups.has(cwd)) groups.set(cwd, []);
      groups.get(cwd)!.push(entry);
    }
    const leases = probeSessionLeases(entries.map((s) => s.id));
    unavailable = new Set([...leases.held, ...leases.unknown]);
    projects = groups;
    saved = entries;
    failure = false;
    redraw();
  }

  async function refresh(forPicker = false) {
    const id = ++refreshId;
    try {
      loadNames();
      redraw();
    } catch {
      ctx.ui.notify("Couldn't load sidebar names. Showing the last known titles.", "warning");
    }
    try {
      if (!showAll && !forPicker) return true;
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
    return (
      !command.isIdle() ||
      command.hasPendingMessages() ||
      registry.list().some((r) => r.kind === "sub" && (r.status === "running" || pauseSession(r)))
    );
  }

  // The extension switchSession API deliberately rejects project changes. Only the
  // built-in /resume command can rescope the project and roll it back on failure.
  function prepareResume(target: Saved, context: ExtensionContext) {
    if (focused !== MAIN_AGENT_ID || busy(context) || context.ui.getEditorText() !== "")
      return false;
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(target.id)) return false;
    const leases = probeSessionLeases([target.id]);
    if (leases.held.length || leases.unknown.length) return false;
    context.ui.setEditorText(`/resume ${target.id}`);
    context.ui.notify("Press Enter to resume the selected session.", "info");
    return true;
  }

  async function open(command: ExtensionCommandContext) {
    const warn = (message: string) => command.ui.notify(message, "warning");
    if (busy(command))
      return warn("Finish active work and queued messages before switching sessions.");
    if (!(await refresh(true))) return warn("Couldn't refresh the session list.");
    const listing = refreshId;
    const choices = saved.filter((s) => !unavailable.has(s.id));
    if (picked) {
      const index = choices.findIndex((s) => s.id === picked?.id && s.path === picked?.path);
      if (index < 0) {
        picked = undefined;
        redraw();
        return warn(
          "Your selection is no longer available. Run /sidebar open to choose another session.",
        );
      }
      if (index > 0) choices.unshift(...choices.splice(index, 1));
    }
    if (!choices.length) return warn("No inactive sessions available.");
    const now = Date.now();
    const labels = choices.map(
      (s, i) => `${i + 1}. ${project(s.cwd)} / ${names.get(s.id) || s.title} · ${age(s.time, now)}`,
    );
    const choice = await command.ui.select("Open session", labels);
    if (!choice) return;
    const target = choices[labels.indexOf(choice)];
    if (!target || listing !== refreshId) return;
    try {
      // The picker can stay open while another terminal moves or resumes its target.
      const id = await readSessionHeaderId(target.path);
      if (listing !== refreshId) return;
      if (
        id !== target.id ||
        id === manager.getSessionId() ||
        target.path === manager.getSessionFile()
      ) {
        return warn("That session changed. Reopen the picker.");
      }
      const { held, unknown } = probeSessionLeases([id]);
      if (held.length || unknown.length || busy(command))
        return warn("Session busy or unavailable. No switch made.");
      if (target.cwd !== manager.getCwd()) {
        if (!prepareResume(target, command))
          warn("Use /resume from an empty main prompt to switch projects.");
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
    if (!ctx.ui.focusAgent)
      return ctx.ui.notify("Agent focus requires sidebar support in omp.", "warning");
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
      if (ref.kind !== "sub" || (ref.history?.rootSessionId && ref.history.rootSessionId !== root))
        continue;
      // A scan restores marked transcripts as aborted, not parked. Ordinary aborts
      // have no sidecar. Reopening mints a fresh ref, even under the same name.
      if (killed.has(ref)) continue;
      if (ref.status === "aborted" && ref.sessionFile && existsSync(`${ref.sessionFile}.tombstone`)) {
        killed.add(ref);
        continue;
      }
      const parent = ref.parentId ?? MAIN_AGENT_ID;
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent)!.push(ref);
    }
    function agent(id: string, depth: number, ref?: AgentRef, guides = "", last = true) {
      const status = ref?.status ?? (ctx.isIdle() ? "idle" : "running");
      const selected = focused === id;
      const fold = children.has(id);
      const marker = unread.has(id)
        ? "●"
        : status === "running"
          ? "◉"
          : status === "aborted"
            ? "!"
            : selected
              ? "›"
              : status === "parked"
                ? "○"
                : "·";
      const tone =
        status === "aborted"
          ? "error"
          : status === "running"
            ? "success"
            : selected || unread.has(id)
              ? "accent"
              : "dim";
      const nameKey = ref ? JSON.stringify([root, id, ref.sessionFile ?? ref.createdAt]) : root;
      rows.push({
        id: `a:${id}`,
        nameKey,
        renameTarget: ref,
        depth,
        selected,
        fold,
        marker,
        tone,
        branch: ref ? guides + (last ? "└─" : "├─") : undefined,
        // displayName can be the same role ("task") for every sibling. Activity text can include input.
        label: names.get(nameKey) || (ref ? clean(id) : clean(manager.getSessionName()) || "Current session"),
        status: status === "running" ? "live" : ref?.lifecycle?.acceptedAt ? "done" : ref?.status,
        tail: age(ref?.lastActivity ?? activity, now),
        agent: ref,
        activate: () => focus(id),
      });
      if (!fold || folded.has(`a:${id}`)) return;
      const group = children.get(id)!;
      const next = ref ? guides + (last ? "  " : "│ ") : "";
      for (const [i, child] of group.entries())
        agent(child.id, depth + 1, child, next, i === group.length - 1);
    }
    for (const [cwd, entries] of projects) {
      const current = manager.getCwd() === cwd;
      if (!showAll && !current) continue;
      const fold = `p:${cwd}`;
      rows.push({
        id: fold,
        depth: 0,
        label: project(cwd),
        gap: rows.length > 0,
        fold: true,
        tail: showAll ? String(entries.length + Number(current)) : "1",
      });
      if (folded.has(fold)) continue;
      if (current) agent(MAIN_AGENT_ID, 1);
      if (!showAll) break;
      const count = expanded.has(cwd) ? entries.length : Math.min(entries.length, previewCount);
      for (let i = 0; i < count; i++) {
        const entry = entries[i];
        const locked = unavailable.has(entry.id);
        rows.push({
          id: `s:${entry.id}`,
          depth: 1,
          nameKey: entry.id,
          label: names.get(entry.id) || entry.title,
          tail: locked ? "busy" : age(entry.time, now),
          saved: true,
          gap: current && i === 0,
          marker: picked?.id === entry.id ? "→" : "",
          tone: "accent",
          activate() {
            if (locked)
              return ctx.ui.notify(
                "Already open or unavailable. Use /sidebar refresh to check again.",
                "info",
              );
            cursor = undefined;
            picked = entry;
            if (!prepareResume(entry, ctx))
              ctx.ui.notify("Run /sidebar open to resume the selected session.", "info");
            redraw();
          },
        });
      }
      if (entries.length > previewCount)
        rows.push({
          id: `m:${cwd}`,
          depth: 1,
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
    if (id === "escape") return blur();
    if (tab === "Messages") return moveMessage(id);
    const rows = tree();
    const index = rows.findIndex((row) => row.id === cursor);
    const row = rows[index];
    if (!row) return blur();
    let next = index;
    switch (id) {
      case "r":
      case "f2":
        if (row.nameKey) void rename(row);
        return;
      case "up":
        next--;
        break;
      case "down":
        next++;
        break;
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
      default:
        return;
    }
    if (next !== index && rows[next]) {
      cursor = rows[next].id;
      repaint();
    }
  }

  function view(ui: ExtensionUiHost, theme: ExtensionTheme): ExtensionSidebar {
    host = ui;
    const timer = ctx.setInterval(redraw, 60_000);
    invalidateHits();
    let maxOffset = 0;
    let hoverRow = -1;
    let hoverCol = -1;
    const hovering = (row: number, start: number, end: number) =>
      row === hoverRow && hoverCol >= start && hoverCol < end;
    let cached: { revision: number; width: number; title?: string; lines: string[] } | undefined;
    return {
      onResize,
      onInterrupt: interrupt,
      dispose() {
        ctx.clearTimer(timer);
        if (host === ui) {
          host = undefined;
          painted = false;
          invalidateHits();
          blur();
        }
      },
      render(width, height) {
        painted = height >= 3;
        if (!painted) blur();
        if (cached?.width !== width || cached.lines.length !== height) invalidateHits();
        if (height < 1) {
          cached = undefined;
          return [];
        }
        const body = Math.max(0, height - 2);
        if (tab === "Messages") syncMessages(Math.max(1, body));
        // Host repaints can be much more frequent than changes to this column.
        const title = manager.getSessionName();
        if (
          cached?.revision === revision &&
          cached.width === width &&
          cached.lines.length === height &&
          cached.title === title
        ) {
          return cached.lines;
        }
        if (cached?.title !== title) rowCache = undefined;
        const lines: string[] = [];
        hits = [];
        const edge = theme.fg("muted", "│");
        const content = width - 1;
        const hint = hasShortcut && content >= (tabs ? 30 : 21) ? "Ctrl+Alt+B " : "";
        if (tabs) {
          const label = (name: typeof tab) => {
            const start = name === "Projects" ? 1 : 10;
            if (hovering(0, start, start + name.length)) return theme.inverse(name);
            return name === tab ? theme.bold(theme.fg("accent", name)) : theme.fg("muted", name);
          };
          lines.push(
            ` ${label("Projects")} ${label("Messages")}` +
              theme.fg("dim", hint.padStart(content - 18)) +
              edge,
          );
          hits[0] = (col) => {
            interrupt();
            if (col >= 1 && col <= 8) selectTab("Projects", false);
            if (col >= 10 && col <= 17) selectTab("Messages", false);
          };
        } else {
          lines.push(
            theme.bold(theme.fg("accent", fit(" Projects", content - hint.length))) +
              theme.fg("dim", hint) +
              edge,
          );
        }
        if (height === 1) return lines;
        const blank = " ".repeat(content) + edge;
        if (tab === "Messages") {
          const { sessionId, rows } = messages!;
          if (!rows.length && body)
            lines.push(theme.fg("muted", fit(" No messages yet", content)) + edge);
          for (let i = top; i < rows.length && lines.length <= body; i++) {
            const { id, label, canRewind } = rows[i];
            const row = lines.length;
            const text = clean(label.replace(/\s+/g, " ")) || "[Empty message]";
            const title = fit(` ${i + 1}. ${text}`, content - 3);
            const icon = !canRewind
              ? "   "
              : (arm?.kind === "rewind" && arm.entryId === id) || hovering(row, content - 3, content)
                ? theme.inverse(" ↶ ")
                : theme.fg("muted", " ↶ ");
            lines.push(
              ((messageFocus && i === selected) || hovering(row, 0, content - 3)
                ? theme.inverse(title) : title) + icon + edge,
            );
            hits[row] = (col) => {
              if (col >= content - 3) {
                if (canRewind && col < content) rewind(sessionId, id, row);
                else interrupt();
              } else {
                selected = i;
                void act(sessionId, id, "jump");
              }
            };
          }
          while (lines.length <= body) lines.push(blank);
          const footer =
            arm?.kind === "rewind"
              ? "Click ↶ again"
              : rows[top]?.canRewind
                ? "Enter jump · ↶ twice"
                : rows.length
                  ? "Enter jump"
                  : "";
          lines.push(theme.fg(arm ? "accent" : "dim", fit(footer, content)) + edge);
          cached = { revision, width, title, lines };
          return lines;
        }
        const rows = tree();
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
          const i = cursor
            ? rows.findIndex((r) => r.id === cursor)
            : rows.findIndex((r) => r.selected);
          if (i < 0) cursor = undefined;
          else if (i < offset) offset = i;
          else offset = Math.max(offset, pageStart(i));
          reveal = false;
        }
        offset = Math.min(offset, maxOffset);
        for (let i = offset; i < rows.length && lines.length <= body; i++) {
          const row = rows[i];
          if (spaced && row.gap && i !== offset) {
            lines.push(blank);
            if (lines.length > body) break;
          }
          const canClose = row.agent && ctx.ui.closeAgent;
          const closeStart = content - (canClose ? 3 : 0);
          const session = row.agent && pauseSession(row.agent);
          const started = session?.runStartedAt;
          const requested = !!session?.pauseRequested;
          const paused = requested && session?.agent?.isPaused;
          const indent = Math.min(row.depth * 2, content - 14) + 1;
          const screenRow = lines.length;
          const pencil = hovering(screenRow, 0, 3)
            ? theme.inverse(" ✎ ")
            : theme.fg(row.selected || cursor === row.id ? "accent" : "muted", " ✎ ");
          const prefix = row.nameKey
            ? pencil +
              (row.branch ? theme.fg("muted", row.branch.slice(3 - indent)) : "")
            : " ".repeat(indent);
          const disclosure = row.fold ? (folded.has(row.id) ? "▸" : "▾") : "";
          const marker = requested ? (paused ? "‖" : "…") : row.marker;
          const icon = disclosure + (marker ?? "") || " ";
          const available = closeStart - indent - icon.length - 1;
          // Keep the button's hit area stable as its action changes. At least six
          // cells for the name plus a gap, unless even the compact icon is tight.
          const compact = available < 13;
          const button = !session
            ? ""
            : requested
              ? compact ? "▶" : "Resume"
              : compact ? "‖" : " Pause";
          const space = available - button.length;
          const status = requested ? (paused ? "paused" : "pausing") : row.status;
          let tail = row.tail ? ` ${row.tail} ` : " ";
          if (row.agent && space - tail.length < 6) tail = " ";
          if (!row.depth && space >= 18) tail = ` ${row.tail} chat${row.tail === "1" ? "" : "s"} `;
          if (status && space - tail.length - status.length >= 9) tail = ` ${status}${tail}`;
          else if (requested && status && space >= status.length + 8) tail = ` ${status} `;
          const label = (row.depth === 1 ? fitSession : fit)(row.label, space - tail.length);
          const text =
            cursor === row.id || hovering(screenRow, row.nameKey ? 3 : 0, closeStart - button.length)
              ? theme.inverse(label)
              : !row.depth
                ? theme.bold(label)
                : row.selected
                  ? theme.bold(theme.fg("accent", label))
                  : row.saved
                    ? theme.fg("muted", label)
                    : label;
          const pause = session
            ? hovering(screenRow, closeStart - button.length, closeStart)
              ? theme.inverse(button)
              : theme.fg(changingPause.has(session) ? "dim" : "accent", button)
            : "";
          const close = canClose
            ? arm?.kind === "agent" && arm.ref === row.agent
              ? theme.inverse(" × ")
              : hovering(screenRow, closeStart, content)
                ? theme.fg("error", theme.bold(" × "))
                : theme.fg("muted", " × ")
            : "";
          const line =
            prefix +
            theme.fg(requested ? "accent" : row.tone ?? "muted", icon) +
            " " +
            text +
            theme.fg("dim", tail) +
            pause +
            close;
          hits[screenRow] = (col) => {
            if (col >= content) return;
            if (row.nameKey && col < 3) return void rename(row);
            if (row.agent && col >= closeStart) return closeAgent(row.agent, screenRow);
            interrupt();
            if (row.agent && session && col >= closeStart - button.length) {
              if (!requested && session.runStartedAt !== started) return redraw();
              return void setPaused(row.agent, session, !requested);
            }
            if (row.fold && (!row.depth || col === indent)) toggleFold(row.id);
            else row.activate?.();
          };
          lines.push((row.selected ? theme.bg("selectedBg", line) : line) + edge);
        }
        while (lines.length <= body) lines.push(blank);
        const action = !showAll ? "See All Sessions" : content >= 22 ? "Current Session Only" : "Current Only";
        const target = rows.find((r) => r.id === (cursor ?? `a:${focused}`));
        const secondary = failure ? "Refresh" : target?.nameKey ? "Rename" : "";
        const extra = content >= action.length + secondary.length + 4 ? secondary : "";
        if (arm?.kind === "agent") {
          lines.push(theme.fg("accent", fit("Click × again", content)) + edge);
        } else {
          const left = ` ${action}`;
          const right = `${extra} `;
          lines.push(
            (hovering(height - 1, 0, left.length) ? theme.inverse(left) : theme.fg("accent", left)) +
              " ".repeat(content - left.length - right.length) +
              (extra && hovering(height - 1, content - right.length, content)
                ? theme.inverse(right) : theme.fg("muted", right)) + edge,
          );
          hits[height - 1] = (col) => {
            if (col >= content) return;
            if (extra && col >= content - extra.length - 1) {
              if (failure) void refresh();
              else if (target) void rename(target);
              return;
            }
            if (col > action.length) return;
            showAll = !showAll;
            invalidateHits();
            picked = undefined;
            offset = 0;
            failure = false;
            folded.delete(`p:${manager.getCwd()}`);
            if (showAll) void refresh();
            else {
              ++refreshId;
              projects = new Map([[manager.getCwd(), []]]);
              saved = [];
              unavailable.clear();
            }
            redraw();
          };
        }
        cached = { revision, width, title, lines };
        return lines;
      },
      onMouse({ kind, row, col }) {
        if (kind === "move" || kind === "leave") {
          const next = kind === "move" && hits[row] ? row : -1;
          if (next === hoverRow && (next < 0 || hoverCol === col)) return;
          hoverRow = next;
          hoverCol = col;
          return repaint();
        }
        if (kind !== "click" && kind !== "up" && kind !== "down") return;
        if (hoverRow !== -1) {
          hoverRow = -1;
          repaint();
        }
        blur();
        if (tab === "Messages" && syncMessages(page)) return repaint();
        if (kind === "click") return (hits[row] ?? interrupt)(col);
        invalidateHits();
        const delta = kind === "up" ? -3 : 3;
        if (tab === "Messages") {
          top = Math.max(0, Math.min(messages!.rows.length - page, top + delta));
          selected = Math.max(top, Math.min(top + page - 1, selected));
        } else offset = Math.max(0, Math.min(maxOffset, offset + delta));
        repaint();
      },
    };
  }

  const unsubscribe = registry.onChange(({ type, ref }) => {
    if (ref.kind === "advisor") return;
    if (type === "removed" || type === "registered") unread.delete(ref.id);
    if (type === "status_changed" && ref.id !== focused && ref.status !== "running" && !pauseSession(ref))
      unread.add(ref.id);
    redraw();
  });
  return {
    view,
    open,
    rename,
    refresh,
    navigate,
    interrupt,
    cycle(width, reopening) {
      if (!fits(width)) return;
      if (reopening || (!cursor && !messageFocus)) {
        if (reopening && resumeCursor && tree().some(row => row.id === resumeCursor))
          cursor = resumeCursor;
        resumeCursor = undefined;
        selectTab(reopening ? "Projects" : tab, true);
      } else if (tabs && tab === "Projects") {
        selectTab("Messages", true);
      } else {
        resumeCursor = cursor;
        blur();
        selectTab("Projects", false);
        hide();
      }
    },
    capturing(width) {
      if (!cursor && !messageFocus) return false;
      // Inline and too-narrow terminals don't render the mounted view at all.
      if (painted && fits(width)) return true;
      blur();
      return false;
    },
    reset() {
      epoch++;
      resumeCursor = undefined;
      invalidateHits();
      messages = undefined;
      blur();
      rowCache = undefined;
      reveal = false;
      ++refreshId;
      focused = MAIN_AGENT_ID;
      picked = undefined;
      activity =
        Date.parse(manager.getLeafEntry()?.timestamp ?? manager.getHeader()?.timestamp ?? "") ||
        Date.now();
      unread.clear();
      folded.clear();
      showAll = false;
      failure = false;
      offset = 0;
      projects = new Map([[manager.getCwd(), []]]);
      saved = [];
    },
    activity() {
      activity = Date.now();
      redraw();
    },
    show(id: string = MAIN_AGENT_ID) {
      invalidateHits();
      resumeCursor = undefined;
      focused = id;
      unread.delete(id);
      unfold(id);
      reveal = true;
      redraw();
    },
    dispose() {
      epoch++;
      ++refreshId;
      invalidateHits();
      unsubscribe();
    },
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
    if (ctx.ui.supportsRightSidebar) preview = new FilePane(pi, ctx, () => (visible ? width : 0));
    const right = preview && focusShortcut(pi, process.env.OMP_PREVIEW_FOCUS_KEY ?? "shift+right");
    const toggleRight =
      preview && focusShortcut(pi, process.env.OMP_PREVIEW_TOGGLE_KEY ?? "ctrl+alt+f");
    const panel = sidebar(pi, ctx, canToggle, focusKey, () => toggle(ctx), (requested) => {
      const next = Math.max(20, Math.min(60, requested));
      if (next === width) return;
      width = next;
      mount(ctx, false);
    });
    model = panel;
    if (composer && (canToggle || focusKey || right || toggleRight)) {
      let exitKey: string | undefined;
      removeKey = composer.addKeyHandler(
        ({ id, kind, text }) => {
          panel.interrupt();
          if (kind === "press") exitKey = undefined;
          else if (id === exitKey) return true;
          if (canToggle && id === shortcut) {
            if (kind === "press") toggle(ctx);
            return true;
          }
          if (preview && id !== focusKey && (id === right || id === toggleRight)) {
            if (kind === "press") {
              if (panel.capturing(width)) panel.navigate("escape");
              if (id === right) preview.focus();
              else preview.toggle();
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
          if (focusKey && id === focusKey) {
            if (kind === "press") {
              const reopening = !visible;
              if (reopening) toggle(ctx);
              panel.cycle(width, reopening);
            }
            return true;
          }
          if (!panel.capturing(width)) return false;
          if (kind === "press" || (kind === "repeat" && (id === "up" || id === "down"))) {
            panel.navigate(id);
            // A held Enter must not also submit a prepared /resume or the user's draft.
            if (!panel.capturing(width)) exitKey = id;
          }
          return true;
        },
        { capture: true },
      );
      if (focusKey || right)
        removePaste = composer.addPasteHandler(
          () => {
            panel.interrupt();
            return panel.capturing(width) || !!preview?.capturing();
          },
          { capture: true },
        );
    }
    reset(event, ctx);
  });
  pi.on("session_switch", reset);
  pi.on("session_branch", reset);
  pi.on("session_tree", () => model?.activity());
  pi.on("message_start", (event) => {
    if (event.message.role === "user") model?.activity();
  });
  pi.on("session_shutdown", (_, ctx) => {
    if (model) ctx.ui.setSidebar?.(key, undefined);
    dispose();
  });
  pi.on("agent_view_changed", (event) => {
    model?.show(event.agentId);
    preview?.show(event.sessionId);
  });
  pi.on("agent_start", () => model?.activity());
  pi.on("agent_end", () => model?.activity());
  pi.on("turn_end", () => model?.activity());
  pi.registerCommand("sidebar", {
    description: "Toggle projects and agents, or use rename, open, refresh, show, hide, width 20..60",
    async handler(args, ctx) {
      if (!model)
        return ctx.ui.notify("Sidebar requires the fullscreen sidebar build of omp.", "warning");
      const action = args.trim();
      if (!action) return toggle(ctx);
      if (action === "preview" && preview) return preview.toggle();
      if (action === "image-info" && preview) return ctx.ui.notify(preview.info(), "info");
      if (action === "open") return model.open(ctx);
      if (action === "rename") return model.rename();
      if (action === "refresh") {
        await model.refresh();
        return;
      }
      const wasVisible = visible;
      if (action === "show" || action === "hide") visible = action === "show";
      else if (/^width\s+(?:[2-5]\d|60)$/.test(action)) {
        width = Number(action.slice(5));
        visible = true;
      } else
        return ctx.ui.notify("/sidebar [show | hide | rename | open | refresh | width 20..60]", "warning");
      mount(ctx, !wasVisible);
    },
  });
}
