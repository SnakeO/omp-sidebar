import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext, ExtensionUiHost } from "@oh-my-pi/pi-coding-agent";
import { fit, loadPreview, type HoverSpan, type Preview } from "./preview";

type Request = { session: string; agent: string; path: string; line?: number };
type Entry = { request: Request; view?: Preview; hidden?: boolean; loading?: Promise<string> };
const channel = `omp-sidebar:preview:${process.pid}`;
const key = "omp-file-preview";

// Worker sessions have their own extension instance and no UI. Only accept an
// acknowledgement from a host that recognizes this live agent/session pair.
async function relay(request: Request): Promise<string> {
  const bus = new BroadcastChannel(channel);
  const id = crypto.randomUUID();
  const { promise, resolve: done } = Promise.withResolvers<string>();
  const timer = setTimeout(() => done("No local preview host available."), 2000);
  try {
    bus.onmessage = ({ data }) => {
      if (data?.reply === id) done(data.status);
    };
    bus.postMessage({ id, request });
    return await promise;
  } finally {
    clearTimeout(timer);
    bus.close();
  }
}

export function registerPreview(pi: ExtensionAPI, current: () => FilePane | undefined) {
  const { Type } = pi.typebox;
  pi.registerTool({
    name: "open_in_omp",
    label: "Open in omp",
    approval: "read",
    loadMode: "essential",
    description:
      "Show a local document, source location or image in the calling thread's right sidebar. Queues until focused. UI only; use read to inspect contents. Remote and oversized files must be opened manually.",
    parameters: Type.Object({
      target: Type.Object({
        type: Type.Literal("file"),
        path: Type.String({ minLength: 1 }),
        line: Type.Optional(Type.Integer({ minimum: 1 })),
      }),
    }),
    async execute(_id, { target }, _signal, _update, ctx) {
      const result = (text: string) => ({
        content: [{ type: "text" as const, text }],
        details: {},
      });
      if (!target.path.trim() || /[\x00-\x1f\x7f]/.test(target.path))
        return result("Invalid local path.");
      if (/^(?:[a-z][\w+.-]*:|\/\/|\\\\|[^/\s]+@[^/\s]+:)/i.test(target.path))
        return result("Remote or URI target: open manually.");
      if (target.line !== undefined && (!Number.isSafeInteger(target.line) || target.line < 1))
        return result("Line must be a positive integer.");
      const request = {
        session: ctx.sessionManager.getSessionId(),
        agent: ctx.agent.id,
        path: resolve(ctx.cwd, target.path),
        line: target.line,
      };
      const host = current();
      if (host) return result(await host.open(request));
      return result(
        ctx.agent.kind === "sub"
          ? await relay(request)
          : "Preview requires fullscreen omp with right sidebar support.",
      );
    },
  });
}

export class FilePane {
  readonly #entries = new Map<string, Entry>();
  readonly #bus = new BroadcastChannel(channel);
  #host?: ExtensionUiHost;
  #session: string;
  #width = 60;
  #painted = false;
  #focused = false;
  #fullscreen = false;
  #query?: string;
  #color = "unknown";
  #scroller:
    | {
        readonly top: number;
        readonly size: number;
        readonly track: number;
        readonly travel: number;
        readonly max: number;
      }
    | undefined;
  #scrollDrag: number | undefined;
  constructor(
    pi: ExtensionAPI,
    private ctx: ExtensionContext,
    private leftWidth: () => number,
  ) {
    this.#session = ctx.sessionManager.getSessionId();
    this.#bus.unref();
    this.#bus.onmessage = ({ data }) => {
      const req: Request = data?.request;
      if (
        !req ||
        pi.pi.AgentRegistry.global().get(req.agent)?.session?.sessionManager.getSessionId() !==
          req.session
      )
        return;
      void this.open(req);
      this.#bus.postMessage({ reply: data.id, status: "Preview requested." });
    };
  }
  get #entry() {
    return this.#entries.get(this.#session);
  }
  #unmount() {
    this.#focused = this.#painted = false;
    this.#fullscreen = false;
    this.#query = undefined;
    this.#host = undefined;
    this.#scroller = undefined;
    this.#scrollDrag = undefined;
    this.ctx.ui.setSidebar?.(key, undefined, { side: "right" });
  }
  #mount(view: Preview) {
    this.#painted = false;
    this.#scroller = undefined;
    this.#scrollDrag = undefined;
    this.ctx.ui.setSidebar?.(
      key,
      (host, theme) => {
        this.#host = host;
        this.#color = theme.depth;
        const offset = this.#fullscreen ? 0 : 1;
        let contentWidth = 0;
        let pointerRow = -1,
          pointerCol = -1;
        let hover: HoverSpan | "close" | "thumb" | number | undefined;
        let closeCol = -1;
        const target = () => {
          if (pointerRow < 0 || this.#scrollDrag !== undefined) return;
          if (pointerCol < offset) return;
          if (pointerRow === 0) return pointerCol === closeCol ? "close" : undefined;
          const sc = this.#scroller;
          if (pointerCol === offset + contentWidth && sc && pointerRow <= sc.track)
            return pointerRow >= sc.top && pointerRow < sc.top + sc.size ? "thumb" : pointerRow;
          return view.hover?.(pointerRow, pointerCol - offset);
        };
        return {
          render: (width, height) => {
            this.#painted = height >= 3;
            const lane = width - offset > 1 ? 1 : 0;
            contentWidth = Math.max(0, width - offset - lane);
            const content = view.render(contentWidth, height, theme, host.imageInfo?.().cell);
            const query = contentWidth >= 5 ? this.#query : undefined;
            closeCol = content.length && query === undefined ? offset + contentWidth - 1 : -1;
            const state = lane ? view.scroll?.() : undefined;
            this.#scroller = undefined;
            if (lane && state && state.page > 0 && state.total > state.page && height > 1) {
              const track = height - 1;
              const size = Math.max(
                1,
                Math.min(track - 1, Math.round((track * track) / state.total)),
              );
              const max = state.total - state.page;
              const travel = track - size;
              const top =
                max > 0 ? Math.round((Math.max(0, Math.min(max, state.offset)) / max) * travel) : 0;
              this.#scroller = { top: 1 + top, size, track, travel, max };
            }
            // Re-hit-test after scrolling or reflow without changing the view's cached rows.
            hover = target();
            const sc = this.#scroller;
            const thumb = !sc
              ? ""
              : this.#scrollDrag !== undefined
                ? theme.fg("accent", "█")
                : theme.fg("error", hover === "thumb" ? "█" : "┃");
            const track = sc ? theme.fg("dim", "│") : "";
            return content.map((line, row) => {
              if (row === 0 && query !== undefined) {
                line = fit("/" + Bun.sliceAnsi(query, 0, contentWidth - 4) + "█", contentWidth);
              } else if (row === 0 && hover === "close") {
                line = Bun.sliceAnsi(line, 0, contentWidth - 1) + theme.inverse(theme.fg("error", "×"));
              } else if (typeof hover === "object" && hover.row === row) {
                const { from, to } = hover;
                line =
                  Bun.sliceAnsi(line, 0, from) +
                  theme.inverse(Bun.sliceAnsi(line, from, to)) +
                  Bun.sliceAnsi(line, to, contentWidth);
              }
              if (offset) line = " " + line;
              if (!lane) return line;
              if (row === 0 || !sc) return line + " ";
              if (hover === row) return line + theme.inverse(theme.fg("accent", "│"));
              return line + (row >= sc.top && row < sc.top + sc.size ? thumb : track);
            });
          },
          images: () =>
            (view.images?.() ?? []).map((image) => ({ ...image, col: image.col + offset })),
          onResize: (width) => {
            const next = Math.max(24, Math.min(160, width));
            if (next !== this.#width) {
              this.#width = next;
              this.#mount(view);
            }
          },
          onMouse: ({ row, col, kind }) => {
            if (kind === "leave" || kind === "release") {
              pointerRow = pointerCol = -1;
              if (this.#scrollDrag !== undefined || hover !== undefined) {
                this.#scrollDrag = hover = undefined;
                host.requestRender();
              }
              return;
            }
            if (kind === "move") {
              const sc = this.#scroller;
              if (this.#scrollDrag !== undefined && sc && view.scrollTo) {
                const thumb = Math.max(0, Math.min(sc.travel, row - 1 - this.#scrollDrag));
                view.scrollTo(
                  sc.max > 0 && sc.travel > 0 ? Math.round((thumb / sc.travel) * sc.max) : 0,
                );
                host.requestRender();
              } else {
                pointerRow = row;
                pointerCol = col;
                const next = target();
                if (next !== hover) {
                  hover = next;
                  host.requestRender();
                }
              }
              return;
            }
            if (kind === "click" && col === offset + contentWidth) {
              if (row < 1) return;
              const sc = this.#scroller;
              if (!sc) return;
              const grabbed = row >= sc.top && row < sc.top + sc.size;
              this.#scrollDrag = grabbed ? row - sc.top : Math.floor(sc.size / 2);
              if (view.scrollTo) {
                const thumb = grabbed
                  ? sc.top - 1
                  : Math.max(0, Math.min(sc.travel, row - 1 - this.#scrollDrag));
                view.scrollTo(
                  sc.max > 0 && sc.travel > 0 ? Math.round((thumb / sc.travel) * sc.max) : 0,
                );
              }
              host.requestRender();
              return;
            }
            if (kind === "click" && row === 0 && col === closeCol) return this.toggle();
            if (kind === "click") view.click?.(row, col - offset);
            else if (kind === "up" || kind === "down") view.navigate(kind);
            host.requestRender();
          },
        };
      },
      { side: "right", width: this.#width, fullscreen: this.#fullscreen },
    );
  }
  async #show(entry: Entry): Promise<string> {
    if (entry.view) {
      this.#mount(entry.view);
      return "Preview restored.";
    }
    if (entry.loading) return entry.loading;
    const { path, line, session } = entry.request;
    entry.loading = loadPreview(path, line).then(
      (view) => {
        if (this.#entries.get(session) !== entry) return "Preview superseded.";
        entry.view = view;
        if (this.#entry !== entry || entry.hidden) return "Preview queued.";
        this.#mount(view);
        const columns = this.#host?.size().columns ?? 0;
        if (columns < this.#width + this.leftWidth() + 60)
          return "Preview queued. Widen the terminal or hide Projects.";
        return "Preview opened.";
      },
      (error) => {
        if (this.#entries.get(session) !== entry) return "Preview superseded.";
        this.#entries.delete(session);
        const message = error instanceof Error ? error.message : "Unable to preview file.";
        if (session === this.#session) this.ctx.ui.notify(message, "warning");
        return message;
      },
    );
    return entry.loading;
  }
  async open(request: Request) {
    const entry = { request };
    this.#entries.set(request.session, entry);
    if (this.#entry !== entry) return "Preview queued until focused.";
    this.#unmount();
    return this.#show(entry);
  }
  show(session: string) {
    this.#unmount();
    this.#session = session;
    if (this.#entry && !this.#entry.hidden) void this.#show(this.#entry);
  }
  toggle() {
    const entry = this.#entry;
    if (!entry) return this.ctx.ui.notify("No file preview for this thread.", "info");
    entry.hidden = !entry.hidden;
    if (entry.hidden) this.#unmount();
    else void this.#show(entry);
  }
  info() {
    const info = this.#host?.imageInfo?.();
    return `Terminal: ${process.env.TERM_PROGRAM ?? process.env.TERM ?? "unknown"} · Protocol: ${info?.protocol ?? "none"} · Color: ${this.#color} · Renderer: ${process.env.OMP_PREVIEW_RENDERER ?? "auto"} · Multiplexer: ${process.env.TMUX ? "tmux" : process.env.ZELLIJ ? "Zellij" : "none"}`;
  }
  blur() {
    this.#focused = false;
    this.#query = undefined;
    if (this.#fullscreen) this.#setFullscreen(false);
  }
  #setFullscreen(value: boolean) {
    const view = this.#entry?.view;
    if (!view) return;
    this.#fullscreen = value;
    this.#mount(view);
  }
  focus() {
    if (this.#entry?.hidden) this.toggle();
    if (this.#focused) this.blur();
    else this.#focused = !!this.#host;
    this.#host?.requestRender();
  }
  capturing() {
    const size = this.#host?.size();
    if (
      !size ||
      (!this.#fullscreen &&
        (!this.#painted || size.columns < this.#width + this.leftWidth() + 60 || size.rows < 3))
    )
      this.blur();
    return this.#focused;
  }
  navigate(id: string, text?: string) {
    const view = this.#entry?.view;
    if (!view) return;
    if (this.#query !== undefined) {
      if (id === "escape") this.#query = undefined;
      else if (id === "enter") {
        view.search?.(this.#query);
        this.#query = undefined;
      } else if (id === "backspace") this.#query = Array.from(this.#query).slice(0, -1).join("");
      else
        this.#query += (text ?? (id.length === 1 ? id : ""))
          .replace(/[\p{Cc}\p{Cf}]/gu, "")
          .slice(0, 256 - this.#query.length);
    } else if (id === "escape") {
      if (this.#fullscreen) this.#setFullscreen(false);
      else this.blur();
    } else if (id === "f") this.#setFullscreen(!this.#fullscreen);
    else if ((id === "/" || text === "/") && view.search) this.#query = "";
    else
      view.navigate(id === "shift+n" || text === "N" ? "N" : text === "+" ? "+" : id.toLowerCase());
    this.#host?.requestRender();
  }
  dispose() {
    this.#bus.close();
    this.#entries.clear();
    this.#unmount();
  }
}
