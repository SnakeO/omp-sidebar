import { realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionTheme } from "@oh-my-pi/pi-coding-agent";
import { clean, fit, type Cell, type HoverSpan, type Preview, type SidebarImage } from "./preview";

type Theme = ExtensionTheme & { renderMarkdown?(source: string, width: number): readonly string[] };
type Block = {
  first: number;
  last: number;
  kind?: "fence" | "table" | "heading";
  images?: Preview[];
};
type Heading = { line: number; level: number; title: string };
type Row = { line: number; last: number; text: string };
const tableRule = /^ {0,3}\|? *:?-+:? *(?:\| *:?-+:? *)*\|?$/;
const alert = /^ {0,3}>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i;
const listIndent = /^ +(?=(?:[-*+]|\d{1,9}[.)]) +)/;
const osc8 = /\x1b\]8;[^;\x00-\x1f]*;([^\x00-\x1f]*)(?:\x07|\x1b\\)/g;

function source(lines: string[], block: Block) {
  return block.first === block.last
    ? lines[block.first]
    : lines.slice(block.first, block.last + 1).join("\n");
}

// Keep prose associated with its source line. Only combine lines whose meaning
// depends on the rest of the block (notably tables, fences and setext headings).
function indexDocument(lines: string[]) {
  const blocks: Block[] = [],
    headings: Heading[] = [];
  const anchors = new Map<string, number>();
  const duplicates = new Map<string, number>();
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i],
      next = lines[i + 1] ?? "";
    const block: Block = { first: i, last: i };
    blocks.push(block);
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(text)?.[1];
    if (fence) {
      block.kind = "fence";
      while (i + 1 < lines.length) {
        const close = lines[++i].trim();
        if (close.startsWith(fence) && !close.replaceAll(fence[0], "")) break;
      }
    } else if (text.includes("|") && next.includes("|") && tableRule.test(next.trimEnd())) {
      block.kind = "table";
      i++;
      while (lines[i + 1]?.includes("|")) i++;
    } else if (
      /^ {0,3}#{1,6}(?: |$)/.test(text) ||
      (text.trim() && /^ {0,3}(?:=+|-+) *$/.test(next))
    ) {
      const setext = !/^ {0,3}#/.test(text);
      Bun.markdown.render(
        setext ? `${text}\n${next}` : text,
        {
          heading(title, { level, id }) {
            block.kind = "heading";
            headings.push({ line: i, level, title: clean(title) });
            if (id) {
              let key = id,
                n = duplicates.get(id) ?? 0;
              while (anchors.has(key)) key = `${id}-${++n}`;
              duplicates.set(id, n);
              anchors.set(key, i);
            }
            return title;
          },
        },
        { headings: { ids: true } },
      );
      if (setext && block.kind) i++;
    }
    block.last = i;
  }
  return { blocks, headings, anchors };
}

function decode(text: string) {
  try {
    return decodeURIComponent(text);
  } catch {
    return "";
  }
}

// No network, file: URLs, parent traversal, or symlinks outside the document
// directory. Bound failed probes as well as decoded files and repeated embeds.
async function embedImages(
  path: string,
  lines: string[],
  blocks: Block[],
  load: (path: string) => Promise<Preview>,
) {
  const requests: { block: Block; name: string }[] = [];
  for (const block of blocks) {
    if (requests.length >= 16) break;
    if (
      block.kind === "fence" ||
      (block.first === block.last && !lines[block.first].includes("!["))
    )
      continue;
    const text = source(lines, block);
    if (!text.includes("![")) continue;
    Bun.markdown.render(text, {
      image(alt, { src }) {
        if (requests.length >= 16 || src.length > 2048) return alt;
        const name = decode(src.split(/[?#]/, 1)[0]);
        if (
          !isAbsolute(name) &&
          !/[\\:\x00-\x1f\x7f-\x9f]/.test(name) &&
          !name.split("/").includes("..") &&
          /\.(?:png|jpe?g|gif|bmp|tiff?|webp|heic|avif)$/i.test(name)
        )
          requests.push({ block, name });
        return alt;
      },
    });
  }
  if (!requests.length) return;
  const root = await realpath(dirname(path)).catch(() => undefined);
  if (!root) return;
  const loaded = new Map<string, Preview>();
  let bytes = 10 * 1024 * 1024,
    attempts = 4,
    remaining = 8;
  for (const { block, name } of requests) {
    if (!remaining) break;
    try {
      const file = await realpath(resolve(root, name));
      const rel = relative(root, file);
      if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) continue;
      let image = loaded.get(file);
      if (!image) {
        if (!attempts) continue;
        const info = await stat(file);
        if (!info.isFile() || info.size > bytes) continue;
        bytes -= info.size;
        attempts--;
        image = await load(file);
        loaded.set(file, image);
      }
      (block.images ??= []).push(image);
      remaining--;
    } catch {
      /* Missing or unsupported: keep the Markdown alt text. */
    }
  }
}

function renderBlock(lines: string[], block: Block, width: number, theme: Theme) {
  let text = source(lines, block);
  if (!text.trim()) return [""];
  const indent = listIndent.exec(text)?.[0] ?? "";
  if (indent) text = text.slice(indent.length);
  const label = alert.exec(text)?.[1].toUpperCase();
  if (label) text = `> **${label}**`;
  // Keep code lines intact for panning and source locations. Diagrams instead
  // use the live width so the host can lay out Mermaid for this viewport.
  let columns = Math.max(1, width - indent.length);
  if (block.kind === "fence" && !/^ {0,3}(?:`{3,}|~{3,}) *mermaid\b/i.test(text)) {
    for (let i = block.first; i <= block.last; i++)
      columns = Math.max(columns, Bun.stringWidth(lines[i]) + 4);
    if (columns > 4096) return lines.slice(block.first, block.last + 1);
  }
  const rendered =
    theme.renderMarkdown?.(text, columns) ??
    Bun.markdown
      .ansi(text, {
        columns,
        hyperlinks: true,
        kittyGraphics: false,
        light: !theme.dark,
      })
      .replace(/\n$/, "")
      .split("\n");
  if (!rendered.length) return [""];
  if (label)
    return rendered.map((row) =>
      theme.fg(label === "CAUTION" || label === "WARNING" ? "warning" : "accent", row),
    );
  return indent ? rendered.map((row) => indent + row) : rendered;
}

function webLink(href: string) {
  if (
    href.length > 2048 ||
    !/^https?:\/\//i.test(href) ||
    /[\s\\\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(href)
  )
    return false;
  const url = URL.parse(href);
  return url && !url.username && !url.password;
}

// Filter after cell slicing so wrapped and horizontally clipped links have the
// same clickable extent as their labels. Fragment links never leave the pane.
function links(
  row: string,
  anchors: Map<string, number>,
  hit: (from: number, to: number, line?: number) => void,
) {
  if (!row.includes("\x1b]8;")) return row;
  let local: number | undefined,
    start = 0,
    external = false;
  return row.replace(osc8, (marker, href: string, offset: number) => {
    if (!href) {
      if (local !== undefined || external) hit(start, Bun.stringWidth(row.slice(0, offset)), local);
      const close = external ? marker : "";
      local = undefined;
      external = false;
      return close;
    }
    external = !!webLink(href);
    local = href.startsWith("#") ? anchors.get(decode(href.slice(1))) : undefined;
    if (local !== undefined || external) start = Bun.stringWidth(row.slice(0, offset));
    return external ? marker : "";
  });
}

export async function markdownPreview(
  path: string,
  lines: string[],
  line: number | undefined,
  loadImage: (path: string) => Promise<Preview>,
): Promise<Preview> {
  const name = clean(basename(path));
  for (let i = 0; i < lines.length; i++) lines[i] = clean(lines[i]);
  const { blocks, headings, anchors } = indexDocument(lines);
  await embedImages(path, lines, blocks, loadImage);
  const digits = String(lines.length).length;
  let raw = false,
    outline = false,
    selected = 0;
  let target = line && line > 0 ? Math.min(lines.length, Math.floor(line)) - 1 : -1;
  let centered = target >= 0,
    panned = false,
    top = 0,
    left = 0,
    page = 1,
    maxTop = 0,
    maxLeft = 0,
    outlineTop = 0;
  let query = "",
    match = 0,
    matches: number[] = [];
  let layout:
    | { width: number; height: number; theme: Theme; cell?: Cell; raw: boolean }
    | undefined;
  const rows: Row[] = [],
    placements: SidebarImage[] = [];
  let visible: SidebarImage[] = [];
  const hits: (HoverSpan & { line?: number })[] = [];
  let frame: string[] | undefined;

  function hitAt(row: number, col: number) {
    return hits.find((hit) => hit.row === row && hit.from <= col && col < hit.to);
  }

  function jump(line: number) {
    outline = false;
    target = line;
    centered = true;
    panned = false;
    left = 0;
    frame = undefined;
  }
  function reflow(width: number, height: number, theme: Theme, cell?: Cell) {
    const anchor = rows[top]?.line ?? 0;
    rows.length = placements.length = 0;
    maxLeft = 0;
    page = height - 1;
    const gutter = raw && width > digits + 2 ? digits + 1 : 0;
    function add(line: number, text: string, last = line) {
      maxLeft = Math.max(maxLeft, Bun.stringWidth(text) + gutter - width);
      rows.push({ line, last, text });
    }
    if (raw) {
      for (let i = 0; i < lines.length; i++) add(i, lines[i]);
    } else
      for (const block of blocks) {
        const output = renderBlock(lines, block, width, theme);
        const { first, last } = block;
        const grid = block.kind === "table" && /^[┌╭+]/.test(Bun.stripANSI(output[0]).trimStart());
        let sourceLine = first;
        for (let i = 0; i < output.length; i++) {
          if (grid) {
            const plain = Bun.stripANSI(output[i]).trimStart();
            if (/^[├+]/.test(plain)) sourceLine = first + 1;
            else if (sourceLine > first && sourceLine < last && i < output.length - 1) {
              const cell = plain.split(/[│|]/, 2)[1]?.trim();
              if (
                sourceLine === first + 1 ||
                last - sourceLine >= output.length - i - 1 ||
                (cell && lines[sourceLine + 1].includes(cell))
              )
                sourceLine++;
            }
          } else if (last > first) sourceLine = first + Math.min(last - first, i);
          // A diagram or setext title can replace several source lines with
          // one row. Every source line must still select the rendered block.
          const end = i === output.length - 1 ? last : sourceLine;
          // A renderer may decode a control character from an HTML entity.
          // Preserve only SGR and OSC 8; links are validated after clipping.
          const text = output[i].replace(
            /\x1b\[[\d:;]*m|\x1b\]8;[^;\x00-\x1f\x7f-\x9f]*;[^\x00-\x1f\x7f-\x9f]*(?:\x07|\x1b\\)|[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
            (token) => (token.length === 1 ? "�" : token),
          );
          add(sourceLine, text, end);
        }
        if (!block.images) continue;
        const size = Math.max(1, Math.min(14, Math.floor(width / 3), page - 1));
        for (const image of block.images) {
          const offset = rows.length - 1;
          const body = image.render(width, size + 2, theme, cell);
          for (let i = 1; i < body.length - 1; i++) add(last, body[i]);
          for (const placement of image.images?.() ?? [])
            placements.push({ ...placement, row: placement.row + offset });
        }
      }
    maxTop = Math.max(0, rows.length - page);
    if (!centered)
      top = Math.max(
        0,
        rows.findIndex((row) => row.line >= anchor),
      );
    layout = { width, height, theme, cell, raw };
    frame = undefined;
  }
  return {
    render(width, height, theme, cell) {
      if (height <= 0 || width <= 0) {
        visible = [];
        hits.length = 0;
        frame = undefined;
        return [];
      }
      if (
        layout?.width !== width ||
        layout.height !== height ||
        layout.theme !== theme ||
        layout.raw !== raw ||
        layout.cell?.w !== cell?.w ||
        layout.cell?.h !== cell?.h
      )
        reflow(width, height, theme, cell);
      if (frame) return frame;
      visible = [];
      hits.length = 0;
      const status = outline
        ? "Outline"
        : [raw ? "Raw" : "", query && `${matches.length ? match + 1 : 0}/${matches.length}`]
            .filter(Boolean)
            .join(" · ");
      const header = status ? `${status} · ${name}` : name;
      frame = [theme.bold(theme.fg("accent", fit(header, width - 1))) + theme.fg("muted", "×")];
      if (outline) {
        const start = Math.max(
          0,
          Math.min(headings.length - page, selected - Math.floor(page / 2)),
        );
        outlineTop = start;
        if (!headings.length && page) frame.push(theme.fg("muted", fit("No headings", width)));
        for (let i = start; i < headings.length && frame.length < height; i++) {
          const h = headings[i];
          const text = fit(
            `${String(h.line + 1).padStart(digits)} ${"  ".repeat(h.level - 1)}${h.title}`,
            width,
          );
          hits.push({ row: frame.length, from: 0, to: width, line: h.line });
          frame.push(i === selected ? theme.bg("selectedBg", text) : text);
        }
      } else {
        const gutter = raw && width > digits + 2 ? digits + 1 : 0;
        if (centered) {
          let index = rows.findIndex((row) => row.last >= target);
          if (index < 0) index = rows.length - 1;
          if (query && matches.length) {
            for (let i = index; i < rows.length && rows[i]?.line === target; i++) {
              const text = Bun.stripANSI(rows[i].text).toLowerCase(),
                at = text.indexOf(query);
              if (at < 0) continue;
              index = i;
              if (!panned)
                left = Math.max(
                  0,
                  Bun.stringWidth(text.slice(0, at)) - Math.floor((width - gutter) / 3),
                );
              break;
            }
          }
          top = Math.max(0, index - Math.floor(page / 2));
        }
        top = Math.min(maxTop, top);
        left = Math.min(maxLeft, left);
        for (let i = top; i < rows.length && frame.length < height; i++) {
          const { line, last, text } = rows[i];
          const number = gutter
            ? theme.fg(line === target ? "accent" : "dim", `${String(line + 1).padStart(digits)} `)
            : "";
          const part = fit(text, width - gutter, raw || Bun.stringWidth(text) > width ? left : 0);
          const row =
            number +
            links(part, anchors, (from, to, line) =>
              hits.push({ row: frame!.length, from, to, line }),
            );
          frame.push(line <= target && target <= last ? theme.bg("selectedBg", row) : row);
        }
        for (const image of placements) {
          if (image.row >= top && image.row + image.height <= top + page)
            visible.push({ ...image, row: image.row - top + 1 });
        }
      }
      while (frame.length < height) frame.push(" ".repeat(width));
      return frame;
    },
    images: () => visible,
    hover: hitAt,
    click(row, col) {
      const hit = hitAt(row, col);
      if (hit?.line !== undefined) jump(hit.line);
    },
    search(text) {
      query = text.toLowerCase();
      matches = [];
      if (query)
        for (let i = 0; i < lines.length; i++)
          if (lines[i].toLowerCase().includes(query)) matches.push(i);
      match = 0;
      if (matches.length) jump(matches[0]);
      else frame = undefined;
    },
    navigate(key) {
      frame = undefined;
      const id = key.toLowerCase();
      if (id === "n" || id === "shift+n") {
        if (matches.length) {
          match =
            (match + (key === "N" || id === "shift+n" ? -1 : 1) + matches.length) % matches.length;
          jump(matches[match]);
        }
        return;
      }
      if (id === "r") {
        raw = !raw;
        outline = panned = false;
        left = 0;
        return;
      }
      if (id === "o") {
        outline = !outline;
        const at = centered ? target : (rows[top]?.line ?? 0);
        selected = Math.max(
          0,
          headings.findLastIndex((h) => h.line <= at),
        );
        return;
      }
      if (outline && id === "enter" && headings[selected]) return jump(headings[selected].line);
      let next = outline ? selected : top;
      const max = outline ? headings.length - 1 : maxTop;
      switch (id) {
        case "up":
        case "wheelup":
          next--;
          break;
        case "down":
        case "wheeldown":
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
          next = max;
          break;
        case "left":
        case "right":
          if (!outline) {
            panned = true;
            left = Math.max(0, Math.min(maxLeft, left + (id === "left" ? -1 : 1)));
          }
          return;
        default:
          return;
      }
      if (outline) selected = Math.max(0, Math.min(max, next));
      else {
        centered = false;
        top = Math.max(0, Math.min(max, next));
      }
    },
    scroll() {
      return outline
        ? { offset: outlineTop, page, total: headings.length }
        : { offset: top, page, total: rows.length };
    },
    scrollTo(offset) {
      frame = undefined;
      if (outline) {
        const start = Math.max(
          0,
          Math.min(Math.max(0, headings.length - page), Math.round(offset)),
        );
        selected = Math.max(
          0,
          Math.min(Math.max(0, headings.length - 1), start + Math.floor(page / 2)),
        );
      } else {
        centered = false;
        top = Math.max(0, Math.min(maxTop, Math.round(offset)));
      }
    },
  };
}
