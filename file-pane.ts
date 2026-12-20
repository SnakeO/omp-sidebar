import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext, ExtensionUiHost } from "@oh-my-pi/pi-coding-agent";
import { loadPreview, type Preview } from "./preview";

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
		bus.onmessage = ({ data }) => { if (data?.reply === id) done(data.status); };
		bus.postMessage({ id, request });
		return await promise;
	} finally { clearTimeout(timer); bus.close(); }
}

export function registerPreview(pi: ExtensionAPI, current: () => FilePane | undefined) {
	const { Type } = pi.typebox;
	pi.registerTool({
		name: "open_in_omp", label: "Open in omp", approval: "read", loadMode: "essential",
		description: "Show a local document, source location or image in the calling thread's right sidebar. Queues until focused. UI only; use read to inspect contents. Remote and oversized files must be opened manually.",
		parameters: Type.Object({
			target: Type.Object({
				type: Type.Literal("file"),
				path: Type.String({ minLength: 1 }),
				line: Type.Optional(Type.Integer({ minimum: 1 })),
			}),
		}),
		async execute(_id, { target }, _signal, _update, ctx) {
			const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
			if (!target.path.trim() || /[\x00-\x1f\x7f]/.test(target.path)) return result("Invalid local path.");
			if (/^(?:[a-z][\w+.-]*:|\/\/|\\\\|[^/\s]+@[^/\s]+:)/i.test(target.path)) return result("Remote or URI target: open manually.");
			if (target.line !== undefined && (!Number.isSafeInteger(target.line) || target.line < 1)) return result("Line must be a positive integer.");
			const request = { session: ctx.sessionManager.getSessionId(), agent: ctx.agent.id, path: resolve(ctx.cwd, target.path), line: target.line };
			const host = current();
			if (host) return result(await host.open(request));
			return result(ctx.agent.kind === "sub" ? await relay(request) : "Preview requires fullscreen omp with right sidebar support.");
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
	constructor(pi: ExtensionAPI, private ctx: ExtensionContext, private leftWidth: () => number) {
		this.#session = ctx.sessionManager.getSessionId();
		this.#bus.unref();
		this.#bus.onmessage = ({ data }) => {
			const req: Request = data?.request;
			if (!req || pi.pi.AgentRegistry.global().get(req.agent)?.session?.sessionManager.getSessionId() !== req.session) return;
			void this.open(req);
			this.#bus.postMessage({ reply: data.id, status: "Preview requested." });
		};
	}
	get #entry() { return this.#entries.get(this.#session); }
	#unmount() {
		this.#focused = this.#painted = false;
		this.#fullscreen = false;
		this.#query = undefined;
		this.#host = undefined;
		this.ctx.ui.setSidebar?.(key, undefined, { side: "right" });
	}
	#mount(view: Preview) {
		this.#painted = false;
		this.ctx.ui.setSidebar?.(key, (host, theme) => {
			this.#host = host;
			this.#color = theme.depth;
			const offset = this.#fullscreen ? 0 : 1;
			let columns = this.#width;
			return {
				render: (width, height) => {
					columns = width;
					this.#painted = height >= 3;
					const rows = view.render(width - offset, height, theme, host.imageInfo?.().cell).map(line => offset ? " " + line : line);
					if (this.#query !== undefined && width >= 6) {
						rows[0] = (offset ? " " : "") + "/" + Bun.sliceAnsi(this.#query, 0, width - offset - 4) + "█";
					}
					return rows;
				},
				images: () => (view.images?.() ?? []).map(image => ({ ...image, col: image.col + offset })),
				onResize: width => {
					const next = Math.max(24, Math.min(160, width));
					if (next !== this.#width) { this.#width = next; this.#mount(view); }
				},
				onMouse: ({ row, col, kind }) => {
					if (kind === "click" && row === 0 && col >= columns - 2) return this.toggle();
					if (kind === "click") view.click?.(row, col - offset);
					else view.navigate(kind);
					host.requestRender();
				},
			};
		}, { side: "right", width: this.#width, fullscreen: this.#fullscreen });
	}
	async #show(entry: Entry): Promise<string> {
		if (entry.view) { this.#mount(entry.view); return "Preview restored."; }
		if (entry.loading) return entry.loading;
		const { path, line, session } = entry.request;
		entry.loading = loadPreview(path, line).then(view => {
			if (this.#entries.get(session) !== entry) return "Preview superseded.";
			entry.view = view;
			if (this.#entry !== entry || entry.hidden) return "Preview queued.";
			this.#mount(view);
			const columns = this.#host?.size().columns ?? 0;
			if (columns < this.#width + this.leftWidth() + 60) return "Preview queued. Widen the terminal or hide Projects.";
			return "Preview opened.";
		}, error => {
			if (this.#entries.get(session) !== entry) return "Preview superseded.";
			this.#entries.delete(session);
			const message = error instanceof Error ? error.message : "Unable to preview file.";
			if (session === this.#session) this.ctx.ui.notify(message, "warning");
			return message;
		});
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
		if (entry.hidden) this.#unmount(); else void this.#show(entry);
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
		if (!size || (!this.#fullscreen && (!this.#painted || size.columns < this.#width + this.leftWidth() + 60 || size.rows < 3))) this.blur();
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
			else this.#query += (text ?? (id.length === 1 ? id : "")).replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 256 - this.#query.length);
		} else if (id === "escape") {
			if (this.#fullscreen) this.#setFullscreen(false);
			else this.blur();
		} else if (id === "f") this.#setFullscreen(!this.#fullscreen);
		else if ((id === "/" || text === "/") && view.search) this.#query = "";
		else view.navigate(id === "shift+n" || text === "N" ? "N" : text === "+" ? "+" : id.toLowerCase());
		this.#host?.requestRender();
	}
	dispose() { this.#bus.close(); this.#entries.clear(); this.#unmount(); }
}
