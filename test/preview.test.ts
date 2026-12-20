import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionTheme } from "@oh-my-pi/pi-coding-agent";
import { loadPreview } from "../preview";

const dir = mkdtempSync(join(tmpdir(), "omp-preview-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function fixture(name: string, data: string | Buffer) {
	const path = join(dir, name);
	writeFileSync(path, data);
	return path;
}

const colors: Record<string, number> = { syntaxKeyword: 34, syntaxComment: 32, syntaxNumber: 35, syntaxString: 33 };
const theme = {
	depth: "truecolor", dark: true,
	fg: (key: string, text: string) => colors[key] ? `\x1b[${colors[key]}m${text}\x1b[39m` : text,
	bg: (key: string, text: string) => key === "selectedBg" ? `\x1b[44m${text}\x1b[49m` : text,
	bold: (text: string) => text,
} as ExtensionTheme;

test("one-based location stays centered through resize and highlighted while scrolling", async () => {
	const file = fixture("notes.txt", Array.from({ length: 20 }, (_, i) => `row-${i + 1}\r\n`).join(""));
	const preview = await loadPreview(file, 10);
	const rows = preview.render(20, 6, theme);
	expect(rows[0]).toBe("notes.txt          ×");
	expect(rows[3]).toContain("\x1b[44m10 row-10 ");
	expect(preview.render(20, 8, theme)[4]).toContain("\x1b[44m10 row-10 ");
	preview.navigate("down");
	expect(preview.render(20, 8, theme)[3]).toContain("\x1b[44m10 row-10 ");
	preview.navigate("up");
	preview.navigate("pageup");
	expect(preview.render(20, 8, theme)[1]).toContain(" 1 row-1 ");
	preview.navigate("pagedown");
	expect(preview.render(20, 8, theme)[1]).toContain(" 8 row-8 ");
	preview.navigate("end");
	expect(preview.render(20, 8, theme)[7]).toContain("20 row-20 ");
	preview.navigate("home");
	expect(preview.render(20, 8, theme)[1]).toContain(" 1 row-1 ");
});

test("theme colors code without changing its characters or treating a quoted URL as a comment", async () => {
	const text = 'const url = "https://local"; // note';
	const preview = await loadPreview(fixture("code.ts", text));
	const row = preview.render(48, 2, theme)[1];
	expect(row).toContain("\x1b[34mconst\x1b[39m");
	expect(row).toContain('\x1b[33m"https://local"\x1b[39m');
	expect(row).toContain("\x1b[32m// note");
	expect(Bun.stripANSI(row).trimEnd()).toBe(`1 ${text}`);
});

test("one-cell panning retains complete graphemes and exposes the end of a long row", async () => {
	const preview = await loadPreview(fixture("界界界.txt", "ae\u0301界bcde\u0301f\n界\n"));
	for (let width = 1; width <= 12; width++) {
		const rows = preview.render(width, 5, theme);
		expect(rows[0].endsWith("×")).toBe(true);
		for (const row of rows) expect(Bun.stringWidth(row)).toBe(width);
	}
	expect(preview.render(7, 3, theme)[1]).toBe("1 ae\u0301界b");
	preview.navigate("right");
	expect(preview.render(7, 3, theme)[1]).toBe("1 e\u0301界bc");
	for (let i = 0; i < 8; i++) preview.navigate("right");
	expect(preview.render(7, 3, theme)[1]).toBe("1 bcde\u0301f");
	preview.navigate("left");
	expect(preview.render(7, 3, theme)[1]).toBe("1  bcde\u0301");
});

test("untrusted names and text cannot emit terminal controls or move the close target", async () => {
	const file = fixture("\x1b[2J\n\u202etitle.txt", "\x1b]52;c;QQ==\x07safe\x1b[2J\u009b0m\u2066\ttext\nnext");
	const rows = (await loadPreview(file)).render(40, 3, theme);
	expect(rows[0].at(-1)).toBe("×");
	expect(rows[1]).toContain("safe");
	expect(rows[2]).toContain("next");
	for (const row of rows) {
		expect(row).not.toMatch(/[\x00-\x1f\x7f-\x9f\u202e\u2066]/);
		expect(Bun.stringWidth(row)).toBe(40);
	}
});

test("read failures do not expose the path or file contents", async () => {
	await expect(loadPreview(join(dir, "\x1b[2Jprivate"))).rejects.toThrow(/^File not found$/);
	await expect(loadPreview(dir)).rejects.toThrow(/regular file/);
	await expect(loadPreview(fixture("zero", "abc\0private"))).rejects.toThrow(/Binary/);
	await expect(loadPreview(fixture("invalid", Buffer.from([0xff, 0xfe, 0x61])))).rejects.toThrow(/UTF-8/);
	await expect(loadPreview(fixture("huge", Buffer.alloc(2 * 1024 * 1024 + 1)))).rejects.toThrow(/too large/);
	await expect(loadPreview(fixture("many", "\n".repeat(100_001)))).rejects.toThrow(/Too many lines/);
});

test("PNG renders as bounded color cells, not a terminal image command, and falls back on limited-color terminals", async () => {
	const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
	const preview = await loadPreview(fixture("dot.png", png));
	const rows = preview.render(30, 6, theme);
	expect(rows[1]).toContain("\x1b[38;2;");
	expect(rows[1]).toContain("▀");
	for (const row of rows) {
		expect(Bun.stringWidth(row)).toBe(30);
		expect(row).not.toMatch(/\x1b(?!\[[\d;]*m)/);
	}
	const limited = preview.render(30, 6, { ...theme, depth: "16" });
	expect(limited[1]).toContain("Image preview unavailable");
	expect(limited[2]).toContain("PNG · 1 × 1");
	const oversized = Buffer.from(png);
	oversized.writeUInt32BE(4000, 16);
	oversized.writeUInt32BE(4000, 20);
	await expect(loadPreview(fixture("oversized.png", oversized))).rejects.toThrow(/too large/);
});
