import { basename } from "node:path";
import { promisify } from "node:util";
import { crc32, deflate, deflateSync, inflateSync } from "node:zlib";
import type { ExtensionTheme } from "@oh-my-pi/pi-coding-agent";
import { clean, fit, type HoverSpan, type Preview, type SidebarImage } from "./preview";

const maxEdge = 2048;
const compress = promisify(deflate);
const defaultCell = { w: 8, h: 16 };
type Rectangle = { row: number; col: number; width: number; height: number };
type Raster = { width: number; height: number; stride: number; pixels: Buffer; png?: Buffer };

// Only consume scanlines from Bun's normalized, non-interlaced, unfiltered
// RGBA output. No original chunks (metadata, animations, etc.) reach the host.
async function decode(source: Bun.Image, native: boolean, embedded: boolean): Promise<Raster | undefined> {
	// Markdown can hold several images at once and displays only short inline bands.
	const png = await source.resize(embedded ? 1024 : maxEdge, embedded ? 512 : maxEdge, { fit: "inside", withoutEnlargement: true })
		.png({ compressionLevel: 0 }).buffer();
	const { width, height } = source;
	if (png[24] !== 8 || png[25] !== 6 || png[28] !== 0) return;
	const parts: Buffer[] = [];
	for (let i = 8; i < png.length; i += 12 + png.readUInt32BE(i)) {
		if (png.toString("ascii", i + 4, i + 8) === "IDAT") parts.push(png.subarray(i + 8, i + 8 + png.readUInt32BE(i)));
	}
	const stride = width * 4 + 1;
	const pixels = inflateSync(parts.length === 1 ? parts[0] : Buffer.concat(parts), { maxOutputLength: stride * height });
	if (pixels.length !== stride * height) return;
	for (let y = 0; y < height; y++) if (pixels[y * stride] !== 0) return;
	return { width, height, stride, pixels, png: native ? encode(width, height, await compress(pixels, { level: 1 })) : undefined };
}

// render() is synchronous and placements have no source rectangle. Encode
// just the visible scanlines when panning; a normal fit reuses the async PNG.
function encode(width: number, height: number, data: Buffer) {
	const png = Buffer.allocUnsafe(57 + data.length);
	png.write("89504e470d0a1a0a0000000d49484452", 0, "hex");
	png.writeUInt32BE(width, 16);
	png.writeUInt32BE(height, 20);
	png.write("0806000000", 24, "hex");
	png.writeUInt32BE(crc32(png.subarray(12, 29)), 29);
	png.writeUInt32BE(data.length, 33);
	png.write("IDAT", 37);
	data.copy(png, 41);
	png.writeUInt32BE(crc32(png.subarray(37, 41 + data.length)), 41 + data.length);
	png.write("0000000049454e44ae426082", 45 + data.length, "hex");
	return png;
}

function crop(image: Raster, { row, col, width, height }: Rectangle) {
	if (width === image.width && height === image.height) return image.png!;
	const stride = width * 4 + 1;
	const pixels = Buffer.allocUnsafe(stride * height);
	for (let y = 0; y < height; y++) {
		const start = (row + y) * image.stride + col * 4 + 1;
		pixels[y * stride] = 0;
		image.pixels.copy(pixels, y * stride + 1, start, start + width * 4);
	}
	return encode(width, height, deflateSync(pixels, { level: 1 }));
}

function sgr(rgb: number, depth: ExtensionTheme["depth"], background: boolean) {
	if (depth === "truecolor") return `${background ? 48 : 38};2;${rgb >> 16};${(rgb >> 8) & 255};${rgb & 255}`;
	const fg = Bun.color(rgb, depth === "256" ? "ansi-256" : "ansi-16")!.slice(2, -1);
	if (!background) return fg;
	return depth === "256" ? "48" + fg.slice(2) : String(Number(fg) + 10);
}

// Bits in reading order select quadrants. Of the seven distinct foreground /
// background splits, choose the one minimizing squared RGB reconstruction error.
const glyphs = " ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█";
const quadrants = Bun.stringWidth(glyphs) === glyphs.length;
const splits = [3, 5, 9, 1, 2, 4, 8];
function paint(image: Raster, src: Rectangle, box: Rectangle, theme: ExtensionTheme, blocks: boolean, rows: string[]) {
	const base = theme.dark ? 24 : 240;
	function sample(x: number, y: number) {
		const i = (src.row + Math.floor(y * src.height / box.height)) * image.stride + 1 +
			(src.col + Math.floor(x * src.width / box.width)) * 4;
		const p = image.pixels, a = p[i + 3];
		if (a === 255) return (p[i] << 16) | (p[i + 1] << 8) | p[i + 2];
		const back = (255 - a) * base;
		return (Math.round((p[i] * a + back) / 255) << 16) | (Math.round((p[i + 1] * a + back) / 255) << 8) |
			Math.round((p[i + 2] * a + back) / 255);
	}
	const colors = [0, 0, 0, 0];
	const left = " ".repeat(box.col), right = " ".repeat(rows[box.row].length - box.width - box.col);
	for (let y = 0; y < box.height; y++) {
		let row = left, lastFg = -1, lastBg = -1;
		for (let x = 0; x < box.width; x++) {
			let mask = 3, fg: number, bg: number;
			if (blocks) {
				fg = sample(x + 0.5, y + 0.25);
				bg = sample(x + 0.5, y + 0.75);
			} else {
				colors[0] = sample(x + 0.25, y + 0.25);
				colors[1] = sample(x + 0.75, y + 0.25);
				colors[2] = sample(x + 0.25, y + 0.75);
				colors[3] = sample(x + 0.75, y + 0.75);
				fg = bg = colors[0];
				let best = -1;
				for (const split of splits) {
					let r = 0, g = 0, b = 0, r2 = 0, g2 = 0, b2 = 0, n = 0;
					for (let j = 0; j < 4; j++) {
						const c = colors[j];
						if (split & (1 << j)) { r += c >> 16; g += (c >> 8) & 255; b += c & 255; n++; }
						else { r2 += c >> 16; g2 += (c >> 8) & 255; b2 += c & 255; }
					}
					const m = 4 - n;
					const score = (r * r + g * g + b * b) / n + (r2 * r2 + g2 * g2 + b2 * b2) / m;
					if (score <= best) continue;
					best = score;
					mask = split;
					fg = (Math.round(r / n) << 16) | (Math.round(g / n) << 8) | Math.round(b / n);
					bg = (Math.round(r2 / m) << 16) | (Math.round(g2 / m) << 8) | Math.round(b2 / m);
					if (colors[0] === colors[1] && colors[1] === colors[2] && colors[2] === colors[3]) break;
				}
			}
			if (lastFg !== fg || lastBg !== bg) {
				row += `\x1b[${sgr(fg, theme.depth, false)};${sgr(bg, theme.depth, true)}m`;
				lastFg = fg; lastBg = bg;
			}
			row += glyphs[mask];
		}
		rows[box.row + y] = row + "\x1b[0m" + right;
	}
}

export async function imagePreview(path: string, bytes: Buffer, maxPixels: number, embedded = false): Promise<Preview> {
	const renderer = process.env.OMP_PREVIEW_RENDERER;
	const native = renderer !== "unicode" && renderer !== "blocks" && renderer !== "metadata";
	const name = clean(basename(path));
	let info = `${bytes.length} bytes`, w = 0, h = 0;
	let image: Raster | undefined;
	if (typeof Bun.Image === "function") {
		try {
			const source = new Bun.Image(bytes, { maxPixels });
			const meta = await source.metadata();
			w = meta.width; h = meta.height;
			info = `${meta.format.toUpperCase()} · ${w} × ${h}`;
			if (renderer !== "metadata") image = await decode(source, native, embedded);
		} catch (error) {
			const reason = (error as NodeJS.ErrnoException).code;
			if (reason === "ERR_IMAGE_TOO_MANY_PIXELS") throw new Error(`Image too large (${maxPixels === 12_000_000 ? "12 MP" : `${maxPixels} pixel`} limit)`);
			if (embedded || reason !== "ERR_IMAGE_FORMAT_UNSUPPORTED") throw new Error("Cannot decode image");
		}
	}
	let zoom: number | undefined, contain = 1, cx = 0.5, cy = 0.5;
	let box: Rectangle | undefined, src: Rectangle | undefined;
	let zoomLabel: HoverSpan | undefined;
	function imageAt(row: number, col: number) {
		if (!box || row < box.row || col < box.col || row >= box.row + box.height || col >= box.col + box.width) return;
		return box;
	}
	let placement: SidebarImage[] = [];
	let cache: { width: number; height: number; theme: ExtensionTheme; cw: number; ch: number; rows: string[] } | undefined;
	function pan(x: number, y: number) {
		if (!image || !src) return;
		const dx = src.width / image.width / 2, dy = src.height / image.height / 2;
		cx = Math.max(dx, Math.min(1 - dx, x));
		cy = Math.max(dy, Math.min(1 - dy, y));
	}
	return {
		render(width, height, theme, cell = defaultCell) {
			const { w: cw, h: ch } = cell;
			if (cache?.width === width && cache.height === height && cache.theme === theme && cache.cw === cw && cache.ch === ch) return cache.rows;
			box = undefined;
			zoomLabel = undefined;
			placement = [];
			cache = undefined;
			if (width <= 0 || height <= 0) return [];
			const rows: string[] = Array(height).fill(" ".repeat(width));
			rows[0] = theme.bold(theme.fg("accent", fit(name, width - 1))) + theme.fg("muted", "×");
			if (height < 2) return rows;
			if (!image || (theme.depth !== "truecolor" && theme.depth !== "256" && theme.depth !== "16")) {
				rows[1] = theme.fg("muted", fit("Open image manually", width));
				if (height > 2) rows[2] = theme.fg("dim", fit(info, width));
				return rows;
			}
			const page = Math.max(1, height - 2);
			contain = Math.min(width * cw / w, page * ch / h);
			const scale = zoom ?? contain;
			const cols = Math.min(width, Math.max(1, Math.round(w * scale / cw)));
			const count = Math.min(page, Math.max(1, Math.round(h * scale / ch)));
			box = { col: Math.floor((width - cols) / 2), row: 1 + Math.floor((page - count) / 2), width: cols, height: count };
			const sw = Math.max(1, Math.round(image.width * Math.min(1, width * cw / (w * scale))));
			const sh = Math.max(1, Math.round(image.height * Math.min(1, page * ch / (h * scale))));
			src = { width: sw, height: sh, col: 0, row: 0 };
			pan(cx, cy);
			src.col = Math.round(cx * image.width - sw / 2);
			src.row = Math.round(cy * image.height - sh / 2);
			paint(image, src, box, theme, !quadrants || renderer === "blocks", rows);
			if (height > 2) {
				const label = zoom === undefined ? "Fit" : `${Math.round(scale * 100)}%`;
				// Native graphics cover the body. Highlight the zoom control outside it.
				if (!embedded) zoomLabel = { row: height - 1, from: 0, to: Math.min(label.length, width) };
				rows[height - 1] = theme.fg("dim", fit(`${label} · ${info}`, width));
			}
			cache = { width, height, theme, cw, ch, rows };
			return rows;
		},
		images() {
			if (!placement.length && image?.png && src && box) {
				placement = [{ ...box, png: crop(image, src), pixelWidth: src.width, pixelHeight: src.height }];
			}
			return placement;
		},
		hover: (row, col) => imageAt(row, col) ? zoomLabel : undefined,
		click(row, col) {
			const hit = imageAt(row, col);
			if (!hit) return;
			cx = (col - hit.col + 0.5) / hit.width;
			cy = (row - hit.row + 0.5) / hit.height;
			zoom = zoom === undefined ? 1 : undefined;
			cache = undefined;
		},
		navigate(key) {
			if (!image || !box || !src) return;
			const dx = src.width / image.width / box.width, dy = src.height / image.height / box.height;
			const oldX = cx, oldY = cy, oldZoom = zoom;
			switch (key.toLowerCase()) {
				case "+": case "=": zoom = Math.min(Math.max(1, contain) * 16, (zoom ?? contain) * 1.25); break;
				case "-": zoom = Math.max(Math.min(1, contain) / 16, (zoom ?? contain) / 1.25); break;
				case "0": zoom = undefined; break;
				case "1": zoom = 1; break;
				case "left": pan(cx - dx, cy); break;
				case "right": pan(cx + dx, cy); break;
				case "up": pan(cx, cy - dy); break;
				case "down": pan(cx, cy + dy); break;
				case "pageup": pan(cx, cy - dy * box.height); break;
				case "pagedown": pan(cx, cy + dy * box.height); break;
				case "home": pan(0, 0); break;
				case "end": pan(1, 1); break;
			}
			if (cx !== oldX || cy !== oldY || zoom !== oldZoom) cache = undefined;
		},
	};
}
