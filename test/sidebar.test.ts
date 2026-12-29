import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionSidebar,
  ExtensionUserMessages,
} from "@oh-my-pi/pi-coding-agent";
import extension from "../index";

function session(id: string, cwd: string, title: string) {
  return {
    id,
    path: `${id}.jsonl`,
    cwd,
    title,
    created: new Date(0),
    modified: new Date(0),
    firstMessage: "private prompt",
  };
}

function setup(
  conflict: boolean | string = false,
  focusKey?: string,
  messages?: ExtensionUserMessages,
) {
  const actions: string[][] = [];
  let expire: (() => void) | undefined;
  const current = session("s1", "/one", "Active");
  const sessions = [current, session("s2", "/one", "Other"), session("s3", "/two", "Other")];
  const agents = [
    {
      id: "Writer",
      parentId: "Main",
      kind: "sub",
      displayName: "task",
      status: "idle",
      lastActivity: Date.now(),
    },
    {
      id: "Reader",
      parentId: "Writer",
      kind: "sub",
      displayName: "task",
      status: "running",
      lastActivity: Date.now(),
    },
    { id: "hidden", parentId: "Main", kind: "advisor", displayName: "Advisor" },
    {
      id: "different",
      parentId: "Main",
      kind: "sub",
      displayName: "Other root",
      history: { rootSessionId: "other" },
    },
  ];
  const options = {
    sessions,
    agents,
    current,
    held: [] as string[],
    unknown: [] as string[],
    replacementId: "",
    idle: true,
    ui: true,
    kind: "main",
    pending: false,
    draft: "",
    columns: 110,
    rows: 14,
    dual: false,
    childSession: "",
    agentDir: join(tmpdir(), `sidebar-test-${crypto.randomUUID()}`),
    input: async (): Promise<string | undefined> => undefined,
    messages,
    navigate: async () => true,
    closeAgent: undefined as undefined | ((id: string) => Promise<boolean>),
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
  let tool!: {
    name: string;
    execute: (...args: unknown[]) => Promise<{ content: { text: string }[] }>;
  };
  let mounted = Promise.withResolvers<void>();
  const schema = (o: unknown) => o;
  let keyHandler: ((event: unknown) => boolean) | undefined;
  let pasteHandler: (() => boolean) | undefined;
  let handler: (args: string, ctx: unknown) => Promise<void>;
  let width = 0;
  let timers = 0;
  const api = {
    typebox: {
      Type: { Object: schema, String: schema, Literal: schema, Integer: schema, Optional: schema },
    },
    registerTool(def: typeof tool) {
      tool = def;
    },
    on(name: string, callback: (event: unknown, ctx: unknown) => void) {
      listeners.set(name, callback);
    },
    registerCommand(_: string, command: { handler: typeof handler }) {
      handler = command.handler;
    },
    getShortcutConflict: (key: string) => conflict === true || conflict === key || undefined,
    pi: {
      canonicalKeyId: (id: string) => id.replace("alt+ctrl+", "ctrl+alt+"),
      MAIN_AGENT_ID: "Main",
      getAgentDir: () => options.agentDir,
      AgentRegistry: {
        global: () => ({
          list: () => agents,
          get: (id: string) =>
            id === "Writer" && options.childSession
              ? {
                  ...agents[0],
                  session: { sessionManager: { getSessionId: () => options.childSession } },
                }
              : agents.find((a) => a.id === id),
          onChange(cb: typeof change) {
            change = cb;
            return () => {
              change = undefined;
            };
          },
        }),
      },
      SessionManager: { listAllForPicker: () => options.list() },
      probeSessionLeases: (ids: string[]) => ({
        held: ids.filter((id) => options.held.includes(id)),
        unknown: ids.filter((id) => options.unknown.includes(id)),
      }),
      readSessionHeaderId: async (path: string) =>
        options.replacementId || sessions.find((s) => s.path === path)?.id,
    },
  };
  const ctx = {
    get hasUI() {
      return options.ui;
    },
    get agent() {
      return { kind: options.kind, id: options.kind === "main" ? "Main" : "Writer" };
    },
    sessionManager: {
      getCwd: () => options.current.cwd,
      getSessionName: () => options.current.title,
      getSessionFile: () => options.current.path,
      getSessionId: () => options.current.id,
      getLeafEntry: () => undefined,
      getHeader: () => ({ timestamp: options.current.created.toISOString() }),
    },
    isIdle: () => options.idle,
    hasPendingMessages: () => options.pending,
    switchSession: async (path: string) => {
      switched.push(path);
      return { cancelled: false };
    },
    setInterval: () => ++timers,
    setTimeout(cb: () => void) {
      expire = cb;
      return cb;
    },
    clearTimer(handle: unknown) {
      if (handle === expire) expire = undefined;
      else --timers;
    },
    ui: {
      listUserMessages: messages && (() => options.messages),
      navigateUserMessage:
        messages &&
        ((...args: string[]) => {
          actions.push(args);
          return options.navigate();
        }),
      composer: {
        addKeyHandler(cb: typeof keyHandler) {
          keyHandler = cb;
          return () => {
            keyHandler = undefined;
          };
        },
        addPasteHandler(cb: typeof pasteHandler) {
          pasteHandler = cb;
          return () => {
            pasteHandler = undefined;
          };
        },
      },
      input: () => options.input(),
      getEditorText: () => options.draft,
      setEditorText: (text: string) => {
        options.draft = text;
      },
      focusAgent: async (id?: string) => {
        focused.push(id);
      },
      get closeAgent() {
        return options.closeAgent && ((id: string) => options.closeAgent!(id));
      },
      notify(message: string) {
        notices.push(message);
      },
      select: async (_: string, labels: string[]) => options.select(labels),
      get supportsRightSidebar() {
        return options.dual;
      },
      setSidebar(
        _: string,
        factory?: (...args: unknown[]) => ExtensionSidebar,
        config?: { width: number; side?: string; fullscreen?: boolean },
      ) {
        if (config?.side === "right") {
          right?.dispose?.();
          fullscreen = !!config.fullscreen;
          rightWidth = fullscreen ? options.columns : config.width;
          if (factory) mounted.resolve();
          else mounted = Promise.withResolvers<void>();
          right = factory?.(
            { requestRender() {}, size: () => options },
            {
              fg: (tone: string, s: string) =>
                tone === "accent" ? `\x1b[34m${s}\x1b[39m` : tone === "error" ? `\x1b[31m${s}\x1b[39m` : s,
              bold: (s: string) => s,
              bg: (_: string, s: string) => s,
              inverse: (s: string) => s,
            },
          );
          return;
        }
        panel?.dispose?.();
        width = config?.width ?? 0;
        panel = factory?.(
          { requestRender() {}, size: () => options },
          {
            fg: (_: string, s: string) => s,
            bold: (s: string) => s,
            bg: (_: string, s: string) => `\x1b[44m${s}\x1b[0m`,
            inverse: (s: string) => `\x1b[7m${s}\x1b[27m`,
          },
        );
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
    options,
    switched,
    focused,
    notices,
    actions,
    expire: () => expire?.(),
    armed: () => !!expire,
    interrupt: () => panel?.onInterrupt?.(),
    open: async (path: string, line?: number, session = "s1") => {
      expect(tool.name).toBe("open_in_omp");
      const caller = {
        ...ctx,
        cwd: import.meta.dir,
        sessionManager: { getSessionId: () => session },
      };
      return (
        await tool.execute(
          "id",
          { target: { type: "file", path, line } },
          undefined,
          undefined,
          caller,
        )
      ).content[0].text;
    },
    right: () => right?.render(rightWidth, 14).join("\n") ?? "",
    rightRows: (height = 14) => right?.render(rightWidth, height) ?? [],
    rightMouse: (event: {
      row: number;
      col: number;
      kind: "click" | "up" | "down" | "move" | "release" | "leave";
    }) => right?.onMouse?.(event),
    ready: () => mounted.promise,
    fullscreen: () => fullscreen,
    close: () => right?.onMouse?.({ row: 0, col: rightWidth - 2, kind: "click" }),
    emit: (name: string, event = {}) => listeners.get(name)!(event, ctx),
    change: (index: number, type = "status_changed") => change!({ type, ref: agents[index] }),
    command: (args: string) => handler(args, ctx),
    async showAll() {
      const footer = panel!.render(width, 14)[13];
      expect(footer).toContain("See All Sessions");
      panel!.onMouse!({ row: 13, col: 5, kind: "click" });
      await Promise.resolve();
      await Promise.resolve();
    },
    key: (kind: string) => keyHandler?.({ id: "ctrl+alt+b", kind }),
    press: (id: string, kind = "press") => keyHandler?.({ id, kind }),
    paste: () => pasteHandler?.(),
    resize: (columns: number) => panel!.onResize!(columns),
    lines: (height = 14) => panel?.render(width, height) ?? [],
    mouse: (row: number, col = 10, kind: "click" | "up" | "down" | "move" | "leave" = "click") =>
      panel!.onMouse!({ row, col, kind }),
    resources: () => [!!keyHandler, !!change, timers],
  };
}

function branch(count: number, sessionId = "s1"): ExtensionUserMessages {
  return {
    sessionId,
    leafId: `leaf${count}`,
    rows: Array.from({ length: count }, (_, i) => ({
      id: `id${i}`,
      label: i < 2 ? "same" : `turn${i + 1}`,
      canRewind: sessionId === "s1",
    })),
  };
}

test("cycles tabs on distinct focus presses, keeps tree state, and protects drafts and the right pane", async () => {
  const t = setup(false, undefined, branch(15));
  t.options.dual = true;
  t.options.columns = 178;
  t.options.draft = "my draft";
  t.emit("session_start");
  try {
    await t.open("../README.md");
    expect(t.lines()[0]).toContain("Projects Messages");
    t.press("shift+left");
    t.press("down");
    t.press("left");
    t.press("shift+left");
    t.press("shift+left", "repeat");
    t.press("shift+left", "release");
    expect(t.lines(6)[4]).toContain("\x1b[7m 15. turn15");
    t.press("pageUp");
    t.press("up");
    t.press("down", "repeat");
    t.press("enter");
    expect(t.actions).toEqual([["s1", "id10", "jump"]]);
    t.options.agents[0].status = "aborted";
    t.change(0);
    t.press("shift+left");
    expect(t.lines()).toEqual([]);
    t.press("shift+left", "repeat");
    t.press("shift+left", "release");
    expect(t.lines()).toEqual([]);
    expect(t.paste()).toBe(false);
    expect(t.press("x")).toBe(false);
    expect(t.right()).toContain("README.md");
    t.press("shift+left");
    expect(t.lines().join("\n")).toContain("▸● \x1b[7mWriter");
    t.press("shift+left");
    expect(t.lines(6).join("\n")).toContain("\x1b[7m 11. turn11");
    expect(t.paste()).toBe(true);
    t.press("escape");
    expect(t.paste()).toBe(false);
    expect(t.press("x")).toBe(false);
    expect(t.right()).toContain("README.md");
    expect(t.options.draft).toBe("my draft");
    expect(t.focused).toEqual([]);
  } finally {
    t.emit("session_shutdown");
  }
});

test("Messages fits graphemes, folds whitespace, strips terminal controls and jumps by painted ID", () => {
  const first = branch(2);
  const t = setup(false, undefined, {
    ...first,
    rows: [
      ...first.rows,
      ...[
        "[Image]",
        "",
        "[agent-cron]\n   job",
        "\x1b[31mhello\x1b[0m\u202e " + "👩‍💻".repeat(20),
      ].map((label, i) => ({ id: `other${i}`, label, canRewind: true })),
    ],
  });
  t.emit("session_start");
  t.resize(20);
  t.lines();
  t.mouse(0, 17);
  const lines = t.lines();
  expect(t.press("up")).toBe(false);
  expect(lines[3]).toContain("[Image]");
  expect(lines[4]).toContain("[Empty mess…");
  expect(lines[5]).toContain("[agent-cron…");
  expect(lines[6]).toContain("hello 👩‍💻👩‍💻…");
  for (const line of lines) {
    expect(line).not.toMatch(/[\x1b\u202e]/);
    expect(Bun.stringWidth(line)).toBe(20);
  }
  t.mouse(1);
  t.mouse(2);
  expect(t.actions).toEqual([
    ["s1", "id0", "jump"],
    ["s1", "id1", "jump"],
  ]);
  t.mouse(0, 8);
  expect(t.lines()[1]).toContain("one");
});

test("follows only at the bottom, preserves an older position through resize and resets on a different view", () => {
  const t = setup(false, "f6", branch(10));
  t.emit("session_start");
  t.lines();
  t.press("f6");
  t.press("f6");
  expect(t.lines(5)[1]).toContain("8. turn8");
  t.options.messages = branch(11);
  t.emit("message_start", { message: { role: "user" } });
  t.press("enter");
  expect(t.actions).toEqual([]);
  expect(t.lines(5)[3]).toContain("11. turn11");
  t.mouse(1, 1, "up");
  expect(t.lines(5)[1]).toContain("6. turn6");
  t.options.messages = branch(13);
  expect(t.lines(6)[1]).toContain("6. turn6");
  t.mouse(1, 1, "down");
  expect(t.lines(6)[1]).toContain("9. turn9");
  t.press("f6");
  t.press("home");
  t.press("pageDown");
  t.press("enter");
  t.press("end");
  t.press("enter");
  expect(t.actions).toEqual([
    ["s1", "id4", "jump"],
    ["s1", "id12", "jump"],
  ]);
  t.options.messages = branch(2, "child");
  t.emit("agent_view_changed", { agentId: "Writer", sessionId: "child" });
  expect(t.lines().join("\n")).not.toContain(" ↶ ");
  t.mouse(1, 29);
  t.mouse(1, 29);
  t.mouse(2);
  expect(t.actions.slice(2)).toEqual([["child", "id1", "jump"]]);
  t.options.messages = branch(0, "child");
  expect(t.lines()[1]).toContain("No messages yet");
  t.press("f6");
  t.press("enter");
  t.options.columns = 91;
  expect(t.paste()).toBe(false);
  expect(t.press("down")).toBe(false);
  expect(t.actions).toHaveLength(3);
});

test("rewind needs two presses on the same icon within 500 ms, consumes the arm and ignores a pending picker", async () => {
  const t = setup(false, undefined, branch(4));
  const pending = Promise.withResolvers<boolean>();
  t.options.navigate = () => pending.promise;
  t.emit("session_start");
  t.lines();
  t.mouse(0, 10);
  t.lines();
  let now = 10;
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  try {
    t.mouse(1, 28);
    expect(t.lines().at(-1)).toContain("Click ↶ again");
    t.mouse(2, 29);
    now += 501;
    t.mouse(2, 30);
    expect(t.actions).toEqual([]);
    now += 499;
    t.mouse(2, 28);
    expect(t.armed()).toBe(false);
    t.mouse(2, 29);
    t.mouse(2, 29);
    expect(t.actions).toEqual([["s1", "id1", "rewind"]]);
    pending.resolve(true);
    await pending.promise;
    t.mouse(1, 29);
    t.expire();
    expect(t.lines().at(-1)).toContain("Enter jump");
    expect(t.armed()).toBe(false);
  } finally {
    clock.mockRestore();
    t.emit("session_shutdown");
  }
});

test("interrupts discard confirmation and changed branches reject stale hits even before paint", async () => {
  const t = setup(false, undefined, branch(6));
  t.emit("session_start");
  t.lines();
  t.mouse(0, 11);
  for (const cancel of [
    () => t.interrupt(),
    () => t.press("x"),
    () => t.paste(),
    () => t.mouse(9),
    () => t.mouse(1, 5, "up"),
    () => t.lines(9),
    () => t.resize(31),
    () => {
      t.mouse(0, 1);
      t.lines();
      t.mouse(0, 10);
    },
    () => {
      t.key("press");
      t.key("press");
    },
  ]) {
    t.lines();
    t.mouse(1, 29);
    expect(t.armed()).toBe(true);
    cancel();
    expect(t.armed()).toBe(false);
  }
  t.lines();
  t.mouse(1, 29);
  t.options.messages = { ...branch(4), leafId: "fork" };
  t.mouse(1, 29);
  t.mouse(1);
  expect(t.actions).toEqual([]);
  t.lines();
  t.options.navigate = async () => false;
  t.mouse(1);
  await Promise.resolve();
  expect(t.notices).toContain("Message unavailable in this view");
  t.lines();
  t.mouse(1, 29);
  t.emit("session_shutdown");
  expect(t.armed()).toBe(false);
});

test("message tabs remain clickable with disabled or conflicting shortcuts", () => {
  for (const t of [setup("shift+left", undefined, branch(1)), setup(false, "off", branch(1))]) {
    t.emit("session_start");
    t.lines();
    expect(t.press("shift+left")).toBe(false);
    t.mouse(0, 12);
    expect(t.lines()[1]).toContain("same");
    expect(t.paste()).toBeUndefined();
  }
});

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
  } finally {
    t.emit("session_shutdown");
  }
});

test("right preview thumb is red until grabbed, blue during drag and red again on release", async () => {
  const t = setup();
  t.options.dual = true;
  t.options.columns = 180;
  t.emit("session_start");
  try {
    expect(await t.open("../README.md")).toBe("Preview opened.");
    const initial = t.rightRows();
    for (const row of initial) expect(Bun.stringWidth(row)).toBe(60);
    expect(initial[0]?.endsWith("× ")).toBe(true);
    const idle = "\x1b[31m┃\x1b[39m";
    expect(initial[1]).toEndWith(idle);
    expect(initial[2]?.endsWith("│")).toBe(true);

    t.rightMouse({ row: 5, col: 59, kind: "move" });
    expect(t.rightRows()[1]).toEndWith(idle);
    t.rightMouse({ row: -1, col: -1, kind: "leave" });
    expect(t.rightRows()[1]).toEndWith(idle);

    t.rightMouse({ row: 11, col: 59, kind: "click" });
    t.rightMouse({ row: 11, col: 59, kind: "release" });
    const jumped = t.rightRows();
    expect(jumped[1]?.endsWith("│")).toBe(true);
    const thumb = jumped.findIndex((row) => row.endsWith(idle));
    expect(thumb).toBeGreaterThan(1);
    const beforeDrag = t.right();
    t.rightMouse({ row: thumb, col: 59, kind: "click" });
    expect(t.rightRows()[thumb]).toEndWith("\x1b[34m█\x1b[39m");
    t.rightMouse({ row: 2, col: 59, kind: "move" });
    expect(t.rightRows()[2]).toEndWith("\x1b[34m█\x1b[39m");
    t.rightMouse({ row: 2, col: 59, kind: "release" });
    expect(t.rightRows()[2]).toEndWith(idle);
    const afterDrag = t.right();
    expect(afterDrag[0]).toBe(beforeDrag[0]);
    expect(afterDrag.split("\n").slice(1).join("\n")).not.toBe(
      beforeDrag.split("\n").slice(1).join("\n"),
    );
    t.rightMouse({ row: 1, col: 10, kind: "down" });
    expect(t.right()).not.toBe(afterDrag);
  } finally {
    t.emit("session_shutdown");
  }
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
  } finally {
    t.emit("session_shutdown");
  }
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
  Object.assign(t.options.agents[1], {
    id: "LoginTests",
    parentId: "Main",
    activity: "private input",
  });
  t.emit("session_start");
  const lines = t.lines();
  expect(lines[3]).toMatch(/Expiry +idle now/);
  expect(lines[4]).toMatch(/LoginTests +live now/);
  expect(lines.join("\n")).not.toMatch(/task|private input/);
  t.mouse(4);
  t.mouse(3);
  expect(t.focused).toEqual(["LoginTests", "Expiry"]);
});

function controllable() {
  return {
    pauseRequested: false,
    agent: { isPaused: false },
    requests: [] as boolean[],
    async setPaused(paused: boolean) {
      this.requests.push(paused);
      this.pauseRequested = paused;
    },
  };
}

test("Pause is local, cancels an armed close and keeps Resume across idle until released", async () => {
  const t = setup(false, undefined, branch(2));
  const writer = controllable();
  const reader = controllable();
  const closed: string[] = [];
  Object.assign(t.options.agents[0], { status: "running", session: writer });
  Object.assign(t.options.agents[1], { session: reader });
  t.options.closeAgent = async (id) => {
    closed.push(id);
    return true;
  };
  t.emit("session_start");
  try {
    t.resize(60);
    const row = () => Bun.stripANSI(t.lines()[3]);
    expect(row()).toEndWith("Pause × │");
    t.mouse(3, row().indexOf("×"));
    expect(t.armed()).toBe(true);
    t.mouse(3, row().indexOf("Pause"));
    expect(t.armed()).toBe(false);
    await Promise.resolve();
    expect(writer.requests).toEqual([true]);
    expect(reader.requests).toEqual([]);
    expect(t.lines()[4]).toEndWith("Pause × │");
    expect(row()).toMatch(/▾… Writer +pausing .*Resume × │$/);

    writer.agent.isPaused = true;
    t.change(0, "metadata_changed");
    expect(row()).toMatch(/▾‖ Writer +paused .*Resume × │$/);
    t.options.agents[0].status = "idle";
    t.change(0);
    expect(row()).toMatch(/▾‖ Writer +paused .*Resume × │$/);
    t.mouse(3, row().indexOf("Resume") + 5);
    await Promise.resolve();
    expect(writer.requests).toEqual([true, false]);
    expect(row()).not.toMatch(/Pause|Resume|●/);
    expect(t.focused).toEqual([]);
    expect(closed).toEqual([]);

    t.options.agents[0].status = "running";
    t.change(0);
    t.mouse(3, row().indexOf("▾"));
    expect(t.lines().join("\n")).not.toContain("Reader");
    t.mouse(3, row().indexOf("Writer"));
    expect(t.focused).toEqual(["Writer"]);
    t.mouse(3, row().indexOf("×"));
    t.mouse(3, row().indexOf("×"));
    expect(closed).toEqual(["Writer"]);
    expect(writer.requests).toEqual([true, false]);
  } finally {
    t.emit("session_shutdown");
  }
});

test("nested pause and resume targets fit at every width and never overlap the close target", async () => {
  const t = setup();
  const session = controllable();
  const agents = t.options.agents;
  Object.assign(agents[1], { session, lastActivity: 0 });
  agents.push({ ...agents[0], parentId: "Reader", id: "Nested" });
  t.options.closeAgent = async () => true;
  t.emit("session_start");
  try {
    for (let width = 20; width <= 60; width++) {
      t.resize(width);
      for (const requested of [false, true]) {
        const line = t.lines()[4];
        expect(Bun.stringWidth(line)).toBe(width);
        expect(line).toMatch(requested ? /(?:Resume|▶) × │$/ : /(?:Pause|‖) × │$/);
        expect(line).toContain("Read");
        t.mouse(4, width - 5);
        await Promise.resolve();
        expect(session.pauseRequested).toBe(!requested);
        expect(t.armed()).toBe(false);
      }
    }
    expect(t.focused).toEqual([]);
  } finally {
    t.emit("session_shutdown");
  }
});

test("only live controllable children offer Pause, independent of close support or global pause", () => {
  const t = setup();
  const agents = t.options.agents;
  const session = controllable();
  session.agent.isPaused = true;
  Object.assign(agents[0], { session: controllable() });
  Object.assign(agents[1], { session });
  for (const status of ["parked", "aborted", "failed"]) {
    const detached = { ...controllable(), pauseRequested: true };
    agents.push(Object.assign({ ...agents[0], id: status, status }, { session: detached }));
  }
  agents.push(
    Object.assign({ ...agents[1], id: "Done" }, { lifecycle: { acceptedAt: 1 } }),
    Object.assign({ ...agents[1], id: "Elsewhere" }, { runsElsewhere: true }),
    Object.assign({ ...agents[1], id: "Legacy" }, { session: { pauseRequested: true } }),
    Object.assign({ ...agents[1], id: "Detached" }, { session: null }),
  );
  t.options.idle = false;
  t.emit("session_start");
  try {
    const lines = t.lines(20);
    expect(lines.filter((line) => /Pause|Resume/.test(line))).toEqual([lines[4]]);
    expect(lines[4]).toEndWith("Pause│");
    t.mouse(4, lines[4].indexOf("Pause"));
    expect(session.requests).toEqual([true]);
  } finally {
    t.emit("session_shutdown");
  }
});

test("stale pause clicks cannot affect a replacement ref, reattached session or newer state", () => {
  const t = setup();
  const agents = t.options.agents;
  const original = controllable();
  const replacement = controllable();
  Object.assign(agents[1], { session: original });
  t.emit("session_start");
  try {
    const col = t.lines()[4].indexOf("Pause");
    agents[1] = { ...agents[1] };
    t.mouse(4, col);
    t.lines();
    Object.assign(agents[1], { session: replacement });
    t.mouse(4, col);
    t.lines();
    Object.assign(replacement, { runStartedAt: 1 });
    t.mouse(4, col);
    t.lines();
    replacement.pauseRequested = true;
    t.mouse(4, col);
    expect(t.lines()[4]).toContain("Resume");
    agents[1].status = "parked";
    t.mouse(4, col);
    expect(t.lines()[4]).not.toContain("Resume");
    expect(original.requests).toEqual([]);
    expect(replacement.requests).toEqual([]);
    expect(t.focused).toEqual([]);
  } finally {
    t.emit("session_shutdown");
  }
});

test("rapid clicks serialize per child and failed writes allow retry without changing focus", async () => {
  const t = setup();
  const writer = controllable();
  const reader = controllable();
  const pending = Promise.withResolvers<void>();
  const apply = reader.setPaused;
  reader.setPaused = (paused) => {
    reader.requests.push(paused);
    return pending.promise;
  };
  Object.assign(t.options.agents[0], { status: "running", session: writer });
  Object.assign(t.options.agents[1], { session: reader });
  t.emit("session_start");
  try {
    const col = t.lines()[4].indexOf("Pause");
    t.mouse(4, col);
    t.mouse(4, col);
    t.mouse(3, col);
    expect(reader.requests).toEqual([true]);
    expect(writer.requests).toEqual([true]);
    pending.reject(new Error("private failure"));
    await Promise.resolve();
    expect(t.notices).toEqual(["Couldn't pause Reader."]);
    expect(t.lines()[4]).toContain("Pause");
    reader.setPaused = apply;
    t.mouse(4, col);
    await Promise.resolve();
    t.mouse(4, col); // Same painted Pause, not a Resume.
    expect(reader.requests).toEqual([true, true]);
    expect(t.lines()[4]).toContain("Resume");
    expect(t.focused).toEqual([]);
  } finally {
    t.emit("session_shutdown");
  }
});

test("subagent rows have a close x that needs two clicks and removes only that agent", async () => {
  const t = setup();
  const closed: string[] = [];
  t.options.closeAgent = async (id) => {
    closed.push(id);
    const index = t.options.agents.findIndex((a) => a.id === id);
    if (index >= 0) t.options.agents.splice(index, 1);
    return true;
  };
  t.emit("session_start");
  let now = 10;
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  try {
    expect(t.lines()[1]).not.toContain("×");
    expect(t.lines()[2]).not.toContain("×");
    expect(t.lines()[3]).toContain("×");
    expect(t.lines()[4]).toContain("×");
    for (const width of [20, 32, 60]) {
      t.resize(width);
      const rows = t.lines();
      for (const line of rows) expect(Bun.stringWidth(line)).toBe(width);
      expect(rows[4]).toContain("×");
    }
    t.resize(32);
    t.lines();
    t.mouse(4, 29);
    expect(closed).toEqual([]);
    expect(t.armed()).toBe(true);
    expect(t.lines().at(-1)).toContain("Click × again");
    t.mouse(9);
    expect(t.armed()).toBe(false);
    t.lines();
    t.mouse(4, 29);
    now += 501;
    t.mouse(4, 29);
    expect(closed).toEqual([]);
    expect(t.armed()).toBe(true);
    t.mouse(4, 29);
    expect(t.armed()).toBe(false);
    for (let i = 0; i < 4; i++) await Promise.resolve();
    expect(closed).toEqual(["Reader"]);
    expect(t.lines().join("\n")).not.toContain("Reader");
    expect(t.lines()[3]).toContain("Writer");
    expect(t.focused).toEqual([]);
  } finally {
    clock.mockRestore();
    t.emit("session_shutdown");
  }
});

test("a confirmed kill hides only that generation, including after a persisted scan", async () => {
  const t = setup();
  const dir = mkdtempSync(join(tmpdir(), "sidebar-kill-"));
  const sessionFile = join(dir, "Reader.jsonl");
  const agents = t.options.agents;
  t.options.closeAgent = async () => {
    Object.assign(agents[1], { status: "aborted", session: null });
    t.change(1);
    return true;
  };
  try {
    t.emit("session_start");
    t.lines();
    t.mouse(4, 29);
    t.mouse(4, 29);
    for (let i = 0; i < 4; i++) await Promise.resolve();
    expect(t.lines().join("\n")).not.toContain("Reader");

    await Bun.write(`${sessionFile}.tombstone`, "");
    agents[1] = Object.assign({ ...agents[1] }, { sessionFile });
    agents.push(Object.assign({ ...agents[1], id: "Interrupted" }, { sessionFile: `${dir}/other.jsonl` }));
    agents.push({ ...agents[1], id: "Failed", status: "failed" });
    t.change(1);
    const rows = t.lines().join("\n");
    expect(rows).not.toContain("Reader");
    expect(rows).toContain("Interrupted");
    expect(rows).toContain("Failed");
    agents[1] = { ...agents[1], status: "running" };
    t.change(1);
    expect(t.lines().join("\n")).toContain("Reader");
  } finally {
    t.emit("session_shutdown");
    rmSync(dir, { recursive: true });
  }
});

test("stale hits never close replacements and a declined close leaves the row visible", async () => {
  const t = setup();
  let calls = 0;
  t.options.closeAgent = async () => {
    calls++;
    return false;
  };
  t.emit("session_start");
  t.lines();
  t.mouse(4, 29);
  t.options.agents[1] = { ...t.options.agents[1] };
  t.mouse(4, 29);
  expect(calls).toBe(0);
  t.change(1);
  t.lines();
  t.mouse(4, 29);
  t.mouse(4, 29);
  for (let i = 0; i < 4; i++) await Promise.resolve();
  expect(calls).toBe(1);
  expect(t.notices.at(-1)).toContain("Couldn't close agent");
  expect(t.lines().join("\n")).toContain("Reader");
  t.emit("session_shutdown");
});

test("agent close confirmation cancels on input, scrolling, tab switch and replaced agents", () => {
  const t = setup();
  let closes = 0;
  t.options.closeAgent = async () => {
    closes++;
    return true;
  };
  t.emit("session_start");
  t.lines();
  for (const cancel of [
    () => t.press("x"),
    () => t.mouse(9),
    () => t.mouse(1, 5, "up"),
    () => t.mouse(0, 12),
    () => t.lines(9),
    () => t.interrupt(),
  ]) {
    t.lines();
    t.mouse(4, 29);
    expect(t.armed()).toBe(true);
    cancel();
    expect(t.armed()).toBe(false);
  }
  t.lines();
  t.mouse(4, 29);
  t.options.agents[1] = { ...t.options.agents[1] };
  t.change(1);
  t.lines();
  t.mouse(4, 29);
  expect(closes).toBe(0);
  expect(t.armed()).toBe(true);
  t.expire();
  expect(t.armed()).toBe(false);
  t.emit("session_shutdown");
  expect(t.armed()).toBe(false);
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
  await t.showAll();
  const { TERM_PROGRAM, LC_TERMINAL } = process.env;
  try {
    delete process.env.LC_TERMINAL;
    for (const terminal of ["iTerm.app", "kitty"]) {
      process.env.TERM_PROGRAM = terminal;
      for (const width of [20, 32, 60]) {
        t.resize(width);
        const rows = t.lines();
        // Measure the cells after the base as the terminal advances them.
        const display = (s: string) =>
          terminal === "iTerm.app" ? s.replace(/\u034f?\ufe0f/g, "") : s;
        expect(display(rows[2])).toContain(
          terminal === "iTerm.app" ? "\u2195  ROW" : "\u2195\ufe0f ROW",
        );
        expect(display(rows[6])).toContain(
          terminal === "iTerm.app" ? "\u{1f5bc}  MCP" : "\u{1f5bc}\ufe0f MCP",
        );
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
  await t.showAll();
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
  t.mouse(t.lines(10).findIndex((line) => line.includes("Last chat")));
  expect(t.notices.at(-1)).toContain("/sidebar open");
  expect(t.lines(9).join("\n")).not.toMatch(/^\s+│$/m);
});

test("a saved click prepares native resume, never overwriting drafts or auto-submitting", async () => {
  const t = setup();
  t.options.agents.length = 0;
  const id = "01a28d39-3124-7132-a4c0-49ff5de12b6d";
  t.options.sessions[1].id = id;
  t.emit("session_start");
  await t.showAll();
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
  await t.showAll();
  t.lines(5);
  t.mouse(1, 1, "down");
  expect(t.lines(5)[2]).toContain("two");
  t.mouse(3);
  expect(t.switched).toEqual([]);
  t.options.select = (labels) => {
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
  await t.showAll();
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
  t.options.select = (labels) => {
    expect(labels).toHaveLength(1);
    expect(labels[0]).toContain("two / Other");
    t.options.unknown.push("s3");
    return labels[0];
  };
  await t.command("open");
  t.options.unknown.length = 0;
  t.options.select = (labels) => {
    t.options.held.push("s3");
    return labels[0];
  };
  await t.command("open");
  t.options.held.length = 0;
  t.options.select = (labels) => {
    t.options.pending = true;
    return labels[0];
  };
  await t.command("open");
  t.options.pending = false;
  t.options.replacementId = "s1";
  t.options.select = (labels) => labels[0];
  await t.command("open");
  t.options.select = () => undefined;
  await t.command("open");
  expect(t.switched).toEqual([]);
});

test("sidebar names survive restart and title updates, scoped to a session without changing agent IDs", async () => {
  const t = setup();
  const dir = mkdtempSync(join(tmpdir(), "sidebar-names-"));
  try {
    t.options.agentDir = dir;
    t.options.draft = "unfinished";
    t.emit("session_start");
    await t.command("refresh");
    t.options.input = async () => "Main work";
    await t.command("rename");
    t.options.current.title = "New AI title";
    expect(t.lines()[2]).toContain("Main work");
    t.press("shift+left");
    t.press("down");
    t.press("down");
    t.options.input = async () => "\x1b[31mReview notes\x1b[0m\nprivate";
    t.press("r");
    await Promise.resolve();
    expect(t.lines()[4]).toContain("Review notes");
    expect(t.lines()[4]).not.toMatch(/private|\x1b\[31m/);
    t.press("enter");
    expect(t.focused).toEqual(["Reader"]);
    expect(t.options.draft).toBe("unfinished");
    t.emit("session_shutdown");

    const u = setup();
    u.options.agentDir = dir;
    u.emit("session_start");
    await u.command("refresh");
    expect(u.lines()[4]).toContain("Review notes");
    u.options.current = u.options.sessions[1];
    u.emit("session_switch");
    await u.showAll();
    expect(u.lines()[4]).toContain("Reader");
    expect(u.lines().join("\n")).toContain("Main work");
    u.options.input = async () => "Archived";
    u.press("shift+left");
    u.press("down");
    u.press("down");
    u.press("down");
    u.press("f2");
    await Promise.resolve();
    expect(u.lines().join("\n")).toContain("Archived");
    u.options.current = u.options.sessions[0];
    u.emit("session_switch");
    await u.command("refresh");
    expect(u.lines()[2]).toContain("Archived");
    u.options.input = async () => "";
    u.mouse(13, u.lines()[13].indexOf("Rename"));
    await Promise.resolve();
    expect(u.lines()[2]).toContain("Active");
    u.emit("session_shutdown");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pencil renames the clicked row without selecting it or touching the draft", async () => {
  const t = setup(true);
  const dir = mkdtempSync(join(tmpdir(), "sidebar-pencil-"));
  t.options.agentDir = dir;
  t.options.draft = "in progress";
  t.emit("session_start");
  try {
    await t.showAll();
    expect(t.lines()[1]).not.toContain("✎");
    for (const [row, name] of [[2, "Main"], [4, "Child"], [6, "Saved"]] as const) {
      const col = Bun.stripANSI(t.lines()[row]).indexOf("✎");
      expect(col).toBe(1);
      t.options.input = async () => name;
      t.mouse(row, col);
      await Promise.resolve();
      expect(t.lines()[row]).toContain(name);
    }
    expect(t.focused).toEqual([]);
    expect(t.switched).toEqual([]);
    expect(t.options.draft).toBe("in progress");
  } finally {
    t.emit("session_shutdown");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cancel and a replaced subagent cannot write a stale name", async () => {
  const t = setup();
  t.emit("session_start");
  await t.command("refresh");
  await t.command("rename");
  expect(t.lines()[2]).toContain("Active");
  const dialog = Promise.withResolvers<string>();
  t.options.input = () => dialog.promise;
  t.press("shift+left");
  t.press("down");
  t.press("r");
  t.options.agents[0] = { ...t.options.agents[0] };
  t.change(0, "registered");
  dialog.resolve("Old name");
  await dialog.promise;
  expect(t.lines()[3]).toContain("Writer");
  t.emit("session_shutdown");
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
  for (const [requested, width] of [
    [41, 41],
    [2, 20],
    [75, 60],
  ]) {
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
  for (const key of ["x", "backspace", "ctrl+c", "tab", "shift+enter"])
    expect(t.press(key)).toBe(true);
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
  await t.showAll();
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
  await t.showAll();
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
  for (const t of [
    setup("shift+left"),
    setup(false, "off"),
    setup(false, "shift+a"),
    setup(false, "alt+ctrl+b"),
  ]) {
    t.emit("session_start");
    t.lines();
    expect(t.press("shift+left")).toBe(false);
    expect(t.press("shift+a")).toBe(false);
    expect(t.press("ctrl+alt+b")).toBe(true);
    expect(t.lines()).toEqual([]);
  }
});

test("hover highlights the pointed action without moving focus, opening history or jumping", () => {
  const t = setup(false, undefined, branch(2));
  t.emit("session_start");
  const normal = t.lines();
  for (const [row, col, label] of [[0, 11, "Messages"], [3, 1, " ✎ "], [3, 10, "Writer"], [13, 5, " See All Sessions"]] as const) {
    t.mouse(row, col, "move");
    expect(t.lines()[row]).toContain("\x1b[7m" + label);
    t.mouse(-1, -1, "leave");
    expect(t.lines()).toEqual(normal);
  }
  t.mouse(0, 11);
  t.lines();
  t.mouse(1, 10, "move");
  expect(t.lines()[1]).toContain("\x1b[7m 1.");
  expect(t.actions).toEqual([]);
  expect(t.focused).toEqual([]);
  expect(t.press("x")).toBe(false);
  t.emit("session_shutdown");
});

test("history stays private until requested and can be hidden without switching sessions", async () => {
  const t = setup();
  let scans = 0;
  const list = t.options.list;
  t.options.list = () => { scans++; return list(); };
  t.emit("session_start");
  await t.command("refresh");
  expect(scans).toBe(0);
  expect(t.lines().join("\n")).toContain("Reader");
  expect(t.lines().join("\n")).not.toMatch(/Other|two/);
  await t.showAll();
  expect(scans).toBe(1);
  expect(t.lines().join("\n")).toContain("Other");
  expect(t.lines()[13]).toContain("Current Session Only");
  t.mouse(13, 6);
  expect(t.lines().join("\n")).not.toMatch(/Other|two/);
  expect(t.lines()[13]).toContain("See All Sessions");
  expect(t.switched).toEqual([]);
  t.emit("session_shutdown");
});

test("a slow old picker cannot replace the new session after a switch", async () => {
  const t = setup();
  const old = Promise.withResolvers<typeof t.options.sessions>();
  t.options.list = async () => ({ sessions: [], complete: old.promise });
  t.emit("session_start");
  await t.showAll();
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
