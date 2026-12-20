import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import { inflateSync } from "node:zlib";
import type { ExtensionTheme } from "@oh-my-pi/pi-coding-agent";

export interface Preview {
	render(width: number, height: number, theme: ExtensionTheme): string[];
	navigate(key: string): void;
}

const maxBytes = 2 * 1024 * 1024;
const maxLines = 100_000;
const maxPixels = 12_000_000;

class PreviewError extends Error {}

async function readBytes(path: string) {
	try {
		// Don't open devices. Recheck the descriptor, and never block on a substituted FIFO.
		if (!(await stat(path)).isFile()) throw new PreviewError("Not a regular file");
		const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY);
		try {
			const info = await file.stat();
			if (!info.isFile()) throw new PreviewError("Not a regular file");
			if (info.size > maxBytes) throw new PreviewError("File too large (2 MiB limit)");
			const bytes = Buffer.allocUnsafe(info.size + 1);
			let used = 0;
			while (used < bytes.length) {
				const { bytesRead } = await file.read(bytes, used, bytes.length - used, used);
				if (!bytesRead) break;
				used += bytesRead;
			}
			if (used !== info.size) throw new PreviewError("File changed while reading");
			return bytes.subarray(0, used);
		} finally {
			await file.close();
		}
	} catch (error) {
		if (error instanceof PreviewError) throw error;
		const code = (error as NodeJS.ErrnoException).code;
		throw new Error(code === "ENOENT" || code === "ENOTDIR" ? "File not found" : "Cannot read file");
	}
}

function clean(row: string) {
	return Bun.stripANSI(row).replaceAll("\t", "    ")
		.replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, "�");
}

function fit(text: string, width: number, start = 0) {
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
const code = /^\.(?:[cm]?[jt]sx?|jsonc?|pyi?|rb|rs|go|swift|c|h|cpp|hpp|cs|java|kt|php|sh|bash|zsh|toml|ya?ml|css|sql|lua|dart|zig|vue|svelte)$/;
const keywords = new Set(("as async await break case catch class const continue def default do else enum export extends false finally for from func function fn if impl import in interface let match new nil none null of package private pub public raise return self static struct switch this throw true try type use var void while yield").split(" "));
const tokenPattern = /"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|`(?:\\.|[^`\\])*`?|\b(?:0x[\da-f]+|\d+(?:\.\d+)?)\b|[\p{ID_Start}_$][\p{ID_Continue}$]*/u.source;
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

interface Thumbnail {
	width: number;
	height: number;
	pixels: Buffer;
}

// Sidebar rows are text cells, not terminal graphics placements. Ask Bun to produce a
// bounded, unfiltered RGBA thumbnail; never parse or inflate the original file here.
async function thumbnail(image: Bun.Image): Promise<Thumbnail | undefined> {
	const png = await image.resize(160, 160, { fit: "inside", withoutEnlargement: true })
		.png({ compressionLevel: 0 }).buffer();
	const { width, height } = image;
	if (png[24] !== 8 || png[25] !== 6 || png[28] !== 0) return;
	const parts: Buffer[] = [];
	for (let i = 8; i < png.length; i += 12 + png.readUInt32BE(i)) {
		if (png.toString("ascii", i + 4, i + 8) === "IDAT") parts.push(png.subarray(i + 8, i + 8 + png.readUInt32BE(i)));
	}
	const stride = 1 + width * 4;
	const pixels = inflateSync(parts.length === 1 ? parts[0] : Buffer.concat(parts), { maxOutputLength: stride * height });
	for (let y = 0; y < height; y++) if (pixels[y * stride] !== 0) return;
	return { width, height, pixels };
}

function paintImage(image: Thumbnail, width: number, height: number, theme: ExtensionTheme, rows: string[]) {
	const { width: w, height: h, pixels } = image;
	const scale = Math.min(width / w, height * 2 / h);
	const cols = Math.max(1, Math.round(w * scale));
	const count = Math.max(1, Math.round(h * scale / 2));
	const left = Math.floor((width - cols) / 2);
	const margin = " ".repeat(left);
	const background = theme.dark ? 24 : 240;
	function rgb(x: number, y: number) {
		const i = Math.floor(y * h / (count * 2)) * (1 + w * 4) + 1 + Math.floor(x * w / cols) * 4;
		const alpha = pixels[i + 3] / 255;
		const blend = (channel: number) => Math.round(pixels[i + channel] * alpha + background * (1 - alpha));
		return `${blend(0)};${blend(1)};${blend(2)}`;
	}
	for (let y = 0; y < count; y++) {
		let row = margin;
		let last = "";
		for (let x = 0; x < cols; x++) {
			const sgr = `\x1b[38;2;${rgb(x, y * 2)};48;2;${rgb(x, y * 2 + 1)}m`;
			if (sgr !== last) row += sgr;
			last = sgr;
			row += "▀";
		}
		rows.push(row + "\x1b[0m" + " ".repeat(width - cols - left));
	}
}

export async function loadPreview(path: string, line?: number): Promise<Preview> {
	const bytes = await readBytes(path);
	const name = clean(basename(path));
	const ext = extname(name).toLowerCase();
	const tokens = !code.test(ext) ? undefined : /^\.(?:pyi?|rb|sh|bash|zsh|toml|ya?ml)$/.test(ext) ? hashTokens :
		/^\.(?:lua|sql)$/.test(ext) ? dashTokens : slashTokens;
	const raster = /^\.(?:png|jpe?g|gif|bmp|tiff?|webp|heic|avif)$/.test(ext) ||
		/^(?:\x89PNG\r\n\x1a\n|\xff\xd8\xff|GIF8[79]a|RIFF....WEBP)/s.test(bytes.toString("latin1", 0, 12));
	let image: Thumbnail | undefined;
	let imageInfo: string | undefined;
	let lines: string[] = [];
	let widest = 0;
	if (raster) {
		if (typeof Bun.Image === "function") {
			try {
				const source = new Bun.Image(bytes, { maxPixels });
				const info = await source.metadata();
				imageInfo = `${info.format.toUpperCase()} · ${info.width} × ${info.height}`;
				image = await thumbnail(source);
			} catch (error) {
				const reason = (error as NodeJS.ErrnoException).code;
				if (reason === "ERR_IMAGE_TOO_MANY_PIXELS") throw new Error("Image too large (12 MP limit)");
				if (reason !== "ERR_IMAGE_FORMAT_UNSUPPORTED") throw new Error("Cannot decode image");
			}
		}
	} else {
		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		} catch {
			throw new Error("Binary or non-UTF-8 file");
		}
		if (/[\x00-\x06\x0e-\x1a\x1c-\x1f]/.test(text)) throw new Error("Binary file");
		lines = text.split(/\r\n?|\n/, maxLines + 2);
		if (lines.length > 1 && !lines.at(-1)) lines.pop();
		if (lines.length > maxLines) throw new Error("Too many lines (100,000 limit)");
		for (let i = 0; i < lines.length; i++) {
			lines[i] = clean(lines[i]);
			widest = Math.max(widest, Bun.stringWidth(lines[i]));
		}
	}
	const target = line && line > 0 ? Math.min(lines.length, Math.floor(line)) - 1 : -1;
	const digits = String(lines.length).length;
	let top = 0, left = 0, page = 1, maxTop = 0, maxLeft = 0;
	let centered = target >= 0;
	let cache: { width: number; height: number; theme: ExtensionTheme; rows: string[] } | undefined;
	return {
		render(width, height, theme) {
			if (height <= 0 || width <= 0) return [];
			if (cache?.width === width && cache.height === height && cache.theme === theme) return cache.rows;
			const rows = [theme.bold(theme.fg("accent", fit(name, width - 1))) + theme.fg("muted", "×")];
			if (height === 1) return rows;
			page = height - 1;
			if (raster) {
				if (image && theme.depth === "truecolor") paintImage(image, width, page, theme, rows);
				else rows.push(theme.fg("muted", fit("Image preview unavailable", width)));
				if (rows.length < height && imageInfo) rows.push(theme.fg("dim", fit(imageInfo, width)));
			} else {
				const gutter = width > digits + 2 ? digits + 1 : 0;
				const content = width - gutter;
				maxTop = Math.max(0, lines.length - page);
				maxLeft = Math.max(0, widest - content);
				if (centered) top = Math.max(0, target - Math.floor(page / 2));
				top = Math.min(top, maxTop);
				left = Math.min(left, maxLeft);
				for (let i = top; i < lines.length && rows.length < height; i++) {
					const number = gutter ? theme.fg(i === target ? "accent" : "dim", String(i + 1).padStart(digits) + " ") : "";
					// Keep token context when panning, but don't tokenize a whole minified file per keypress.
					const text = lines[i];
					const row = number + (!tokens ? fit(text, content, left) : text.length <= 4096 ?
						fit(color(text, tokens, theme), content, left) : color(fit(text, content, left), tokens, theme));
					rows.push(i === target ? theme.bg("selectedBg", row) : row);
				}
			}
			while (rows.length < height) rows.push(" ".repeat(width));
			cache = { width, height, theme, rows };
			return rows;
		},
		navigate(key) {
			if (raster) return;
			key = key.toLowerCase();
			let next = top;
			switch (key) {
				case "up": next--; break;
				case "down": next++; break;
				case "pageup": next -= page; break;
				case "pagedown": next += page; break;
				case "home": next = left = 0; break;
				case "end": next = maxTop; break;
				case "left": left = Math.max(0, left - 1); break;
				case "right": left = Math.min(maxLeft, left + 1); break;
				default: return;
			}
			if (key !== "left" && key !== "right") centered = false;
			top = Math.min(maxTop, Math.max(0, next));
			cache = undefined;
		},
	};
}
