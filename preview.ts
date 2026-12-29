import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { ExtensionTheme } from "@oh-my-pi/pi-coding-agent";
import { imagePreview } from "./image";
import { markdownPreview } from "./markdown";

export type SidebarImage = {
  row: number;
  col: number;
  width: number;
  height: number;
  png: Uint8Array;
  pixelWidth: number;
  pixelHeight: number;
};

export type Cell = { w: number; h: number };
export type ScrollState = { offset: number; page: number; total: number };
// Cells to emphasize in the cached frame. Keep the same object while the pointer
// stays on one target, so motion inside a label doesn't schedule another paint.
export type HoverSpan = { row: number; from: number; to: number };

export interface Preview {
  render(width: number, height: number, theme: ExtensionTheme, cell?: Cell): string[];
  images?(): readonly SidebarImage[];
  navigate(key: string): void;
  click?(row: number, col: number): void;
  hover?(row: number, col: number): HoverSpan | undefined;
  search?(query: string): void;
  scroll?(): ScrollState | undefined;
  scrollTo?(offset: number): void;
}

const maxBytes = 2 * 1024 * 1024;
const maxLines = 100_000;
const rasterExt = /^\.(?:png|jpe?g|gif|bmp|tiff?|webp|heic|avif)$/;
const rasterMagic =
  /^(?:\x89PNG\r\n\x1a\n|\xff\xd8\xff|GIF8[79]a|RIFF....WEBP|....ftyp(?:avif|heic)|II\x2a\x00|MM\x00\x2a)/s;

class PreviewError extends Error {}

function limit(name: string, ceiling: number) {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 && value < ceiling ? value : ceiling;
}

async function readBytes(path: string, imageOnly = false) {
  try {
    // Don't open devices. Recheck the descriptor, and never block on a substituted FIFO.
    if (!(await stat(path)).isFile()) throw new PreviewError("Not a regular file");
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY);
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new PreviewError("Not a regular file");
      const imageLimit = limit("OMP_PREVIEW_MAX_BYTES", 10 * 1024 * 1024);
      let raster = imageOnly || rasterExt.test(extname(path).toLowerCase());
      // Sniff before allocating when only one file type would fit the limits.
      if (
        !raster &&
        info.size > Math.min(maxBytes, imageLimit) &&
        info.size <= Math.max(maxBytes, imageLimit)
      ) {
        const prefix = Buffer.alloc(12);
        const { bytesRead } = await file.read(prefix, 0, prefix.length, 0);
        raster = rasterMagic.test(prefix.toString("latin1", 0, bytesRead));
      }
      if (raster && info.size > imageLimit)
        throw new PreviewError(`Image too large (${imageLimit} byte limit)`);
      if (!raster && info.size > maxBytes) throw new PreviewError("File too large (2 MiB limit)");
      const bytes = Buffer.allocUnsafe(info.size + 1);
      let used = 0;
      while (used < bytes.length) {
        const { bytesRead } = await file.read(bytes, used, bytes.length - used, used);
        if (!bytesRead) break;
        used += bytesRead;
      }
      if (used !== info.size) throw new PreviewError("File changed while reading");
      raster ||= rasterMagic.test(bytes.toString("latin1", 0, Math.min(used, 12)));
      if (raster && used > imageLimit)
        throw new PreviewError(`Image too large (${imageLimit} byte limit)`);
      return { bytes: bytes.subarray(0, used), raster };
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof PreviewError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error(
      code === "ENOENT" || code === "ENOTDIR" ? "File not found" : "Cannot read file",
    );
  }
}

export function clean(row: string) {
  return Bun.stripANSI(row)
    .replaceAll("\t", "    ")
    .replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, "�");
}

export function fit(text: string, width: number, start = 0) {
  if (width <= 0) return "";
  let part = Bun.sliceAnsi(text, start, start + width);
  // A double-width glyph straddling the left edge leaves its second cell blank.
  if (start && Bun.stringWidth(Bun.sliceAnsi(text, start - 1, start)) > 1) part = " " + part;
  let cells = Bun.stringWidth(part);
  // sliceAnsi keeps a wide grapheme whose first cell falls inside the right edge.
  if (cells > width) {
    part = Bun.sliceAnsi(part, 0, width - 1);
    cells = Bun.stringWidth(part);
  }
  return part + " ".repeat(width - cells);
}

// A small, line-local lexer keeps the standalone plugin independent of host grammars.
const code =
  /^\.(?:[cm]?[jt]sx?|jsonc?|pyi?|rb|rs|go|swift|c|h|cpp|hpp|cs|java|kt|php|sh|bash|zsh|toml|ya?ml|css|sql|lua|dart|zig|vue|svelte)$/;
const keywords = new Set(
  "as async await break case catch class const continue def default do else enum export extends false finally for from func function fn if impl import in interface let match new nil none null of package private pub public raise return self static struct switch this throw true try type use var void while yield".split(
    " ",
  ),
);
const tokenPattern =
  /"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|`(?:\\.|[^`\\])*`?|\b(?:0x[\da-f]+|\d+(?:\.\d+)?)\b|[\p{ID_Start}_$][\p{ID_Continue}$]*/u
    .source;
const hashTokens = new RegExp(`#.*|${tokenPattern}`, "giu");
const dashTokens = new RegExp(`--.*|${tokenPattern}`, "giu");
const slashTokens = new RegExp(`//.*|${tokenPattern}`, "giu");

function color(text: string, tokens: RegExp, theme: ExtensionTheme) {
  return text.replace(tokens, (token, index) => {
    if (/^(?:\/\/|#|--)/.test(token)) return theme.fg("syntaxComment", token);
    if (/^["'`]/.test(token)) return theme.fg("syntaxString", token);
    if (/^\d/.test(token)) return theme.fg("syntaxNumber", token);
    if (keywords.has(token.toLowerCase())) return theme.fg("syntaxKeyword", token);
    if (text[index + token.length] === "(") return theme.fg("syntaxFunction", token);
    return token;
  });
}

// Format the original tokens, not JSON.stringify(JSON.parse(...)): duplicate
// keys, large integers, escaped text and key order must survive a read-only view.
function formatJson(text: string, source: string[], line?: number) {
  try {
    JSON.parse(text);
  } catch {
    return;
  }
  const lines: string[] = [];
  let depth = 0,
    row = "",
    previous = "",
    size = 0,
    target: number | undefined;
  for (let i = 0; i < source.length; i++) {
    for (const [token] of source[i].matchAll(/"(?:\\.|[^"\\])*"|[{}\[\],:]|[^\s"{}\[\],:]+/g)) {
      const closing = token === "}" || token === "]";
      const opening = previous === "{" || previous === "[";
      if (closing) depth--;
      if (previous === "," || opening !== closing) {
        lines.push(row);
        size += row.length;
        if (lines.length >= maxLines || size > 2 * maxBytes || depth > 128) return;
        row = "  ".repeat(depth);
      }
      if (line !== undefined && target === undefined && i + 1 >= line) target = lines.length + 1;
      row += token === ":" ? ": " : token;
      if (token === "{" || token === "[") depth++;
      previous = token;
    }
  }
  lines.push(row);
  return { lines, line: target ?? line };
}

async function loadImage(path: string) {
  const { bytes } = await readBytes(path, true);
  return imagePreview(path, bytes, limit("OMP_PREVIEW_MAX_PIXELS", 12_000_000), true);
}

export async function loadPreview(path: string, line?: number): Promise<Preview> {
  const { bytes, raster } = await readBytes(path);
  if (raster) return imagePreview(path, bytes, limit("OMP_PREVIEW_MAX_PIXELS", 12_000_000));
  const name = clean(basename(path));
  const ext = extname(name).toLowerCase();
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("Binary or non-UTF-8 file");
  }
  if (/[\x00-\x06\x0e-\x1a\x1c-\x1f]/.test(text)) throw new Error("Binary file");
  let lines = text.split(/\r\n?|\n/, maxLines + 2);
  if (lines.length > 1 && !lines.at(-1)) lines.pop();
  if (lines.length > maxLines) throw new Error("Too many lines (100,000 limit)");
  if (ext === ".md" || ext === ".markdown") return markdownPreview(path, lines, line, loadImage);
  if (ext === ".json") {
    const pretty = formatJson(text, lines, line);
    if (pretty) ({ lines, line } = pretty);
  }
  const tokens = !code.test(ext)
    ? undefined
    : /^\.(?:pyi?|rb|sh|bash|zsh|toml|ya?ml)$/.test(ext)
      ? hashTokens
      : /^\.(?:lua|sql)$/.test(ext)
        ? dashTokens
        : slashTokens;
  let widest = 0;
  for (let i = 0; i < lines.length; i++) {
    lines[i] = clean(lines[i]);
    widest = Math.max(widest, Bun.stringWidth(lines[i]));
  }
  const target = line && line > 0 ? Math.min(lines.length, Math.floor(line)) - 1 : -1;
  const digits = String(lines.length).length;
  let top = 0,
    left = 0,
    page = 1,
    maxTop = 0,
    maxLeft = 0;
  let centered = target >= 0;
  let cache: { width: number; height: number; theme: ExtensionTheme; rows: string[] } | undefined;
  return {
    render(width, height, theme) {
      if (height <= 0 || width <= 0) return [];
      if (cache?.width === width && cache.height === height && cache.theme === theme)
        return cache.rows;
      const rows = [theme.bold(theme.fg("accent", fit(name, width - 1))) + theme.fg("muted", "×")];
      if (height === 1) return rows;
      page = height - 1;
      const gutter = width > digits + 2 ? digits + 1 : 0;
      const content = width - gutter;
      maxTop = Math.max(0, lines.length - page);
      maxLeft = Math.max(0, widest - content);
      if (centered) top = Math.max(0, target - Math.floor(page / 2));
      top = Math.min(top, maxTop);
      left = Math.min(left, maxLeft);
      for (let i = top; i < lines.length && rows.length < height; i++) {
        const number = gutter
          ? theme.fg(i === target ? "accent" : "dim", String(i + 1).padStart(digits) + " ")
          : "";
        // Keep token context when panning, but don't tokenize a whole minified file per keypress.
        const text = lines[i];
        const row =
          number +
          (!tokens
            ? fit(text, content, left)
            : text.length <= 4096
              ? fit(color(text, tokens, theme), content, left)
              : color(fit(text, content, left), tokens, theme));
        rows.push(i === target ? theme.bg("selectedBg", row) : row);
      }
      while (rows.length < height) rows.push(" ".repeat(width));
      cache = { width, height, theme, rows };
      return rows;
    },
    navigate(key) {
      key = key.toLowerCase();
      let next = top;
      switch (key) {
        case "up":
          next--;
          break;
        case "down":
          next++;
          break;
        case "pageup":
          next -= page;
          break;
        case "pagedown":
          next += page;
          break;
        case "home":
          next = left = 0;
          break;
        case "end":
          next = maxTop;
          break;
        case "left":
          left = Math.max(0, left - 1);
          break;
        case "right":
          left = Math.min(maxLeft, left + 1);
          break;
        default:
          return;
      }
      if (key !== "left" && key !== "right") centered = false;
      top = Math.min(maxTop, Math.max(0, next));
      cache = undefined;
    },
    scroll() {
      return { offset: top, page, total: lines.length };
    },
    scrollTo(offset) {
      centered = false;
      top = Math.max(0, Math.min(maxTop, Math.round(offset)));
      cache = undefined;
    },
  };
}
