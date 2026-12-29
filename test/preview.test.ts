import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ExtensionSidebar, ExtensionTheme, ExtensionUiHost } from "@oh-my-pi/pi-coding-agent";
import { FilePane } from "../file-pane";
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

async function paneFor(path: string) {
	let sidebar: ExtensionSidebar | undefined, renders = 0;
	const host = {
		size: () => ({ columns: 160, rows: 6 }),
		requestRender() { renders++; },
	} as ExtensionUiHost;
	const ui: Pick<ExtensionContext["ui"], "setSidebar"> = {
		setSidebar(_, factory) {
			sidebar = factory?.(host, {
				...theme,
				fg: (key, text) => key === "error" ? `\x1b[31m${text}\x1b[39m` : theme.fg(key, text),
				inverse: text => `\x1b[7m${text}\x1b[27m`,
			});
		},
	};
	const ctx = { sessionManager: { getSessionId: () => "test" }, ui } as ExtensionContext;
	const pane = new FilePane({} as ExtensionAPI, ctx, () => 0);
	await pane.open({ agent: "Main", session: "test", path });
	return {
		pane,
		rows: (width = 60) => sidebar!.render(width, 6),
		mouse: (row: number, col: number, kind: "move" | "click" | "release" | "leave" = "move") =>
			sidebar!.onMouse!({ row, col, kind }),
		renders: () => renders,
		mounted: () => !!sidebar,
		[Symbol.dispose]() { pane.dispose(); },
	};
}

test("hover only paints visible controls and leaves the thumb's drag state independent", async () => {
	using t = await paneFor(fixture("rail.md", Array.from({ length: 40 }, (_, i) => `item ${i}`).join("\n")));
	const before = t.rows();
	t.mouse(2, 14);
	expect(t.renders()).toBe(0);
	t.mouse(0, 58);
	expect(t.rows()[0]).toContain("\x1b[7m\x1b[31m×");
	t.mouse(3, 59);
	const track = t.rows();
	expect(track[0]).toBe(before[0]);
	expect(track[1]).toBe(before[1]);
	expect(track[3]).toEndWith("\x1b[7m│\x1b[27m");
	t.mouse(1, 59);
	expect(t.rows()[1]).toEndWith("\x1b[31m█\x1b[39m");
	t.mouse(1, 59, "click");
	t.mouse(4, 47);
	const dragged = t.rows();
	expect(dragged[4]).toEndWith("█");
	expect(dragged[1]).not.toContain("item 0");
	t.mouse(4, 47, "release");
	expect(t.rows()[4]).toEndWith("\x1b[31m┃\x1b[39m");
	t.pane.navigate("/");
	expect(t.rows()[0]).toContain("/█");
	t.mouse(0, 58);
	t.mouse(0, 58, "click");
	expect(t.rows()[0]).not.toContain("×");
	t.pane.navigate("escape");
	t.pane.navigate("f");
	t.rows(160);
	t.mouse(0, 158);
	expect(t.rows(160)[0]).toContain("\x1b[7m\x1b[31m×");
	t.mouse(0, 158, "click");
	expect(t.mounted()).toBe(false);
});

test("link and outline hover use displayed cells, leave cached rows intact and never change keyboard selection", async () => {
	using t = await paneFor(fixture("links.md", "界 [jump](#second) [web](https://example.org)\n# First\ntext\n# Second\nend"));
	const before = t.rows();
	t.mouse(1, 3);
	expect(t.rows()).toEqual(before);
	t.mouse(1, 4);
	const link = t.rows()[1];
	expect(link).toContain("\x1b[7m");
	expect(Bun.stripANSI(link)).toBe(Bun.stripANSI(before[1]));
	expect(link).toContain("\x1b]8;;https://example.org");
	const count = t.renders();
	t.mouse(1, 7);
	expect(t.renders()).toBe(count);
	t.mouse(1, 8);
	expect(t.rows()).toEqual(before);
	t.mouse(1, 9);
	expect(t.rows()[1]).toMatch(/\x1b\[7m.*https:\/\/example.org.*web.*\x1b\[27m/);
	t.mouse(-1, -1, "leave");
	expect(t.rows()).toEqual(before);
	t.pane.navigate("o");
	const outline = t.rows();
	t.mouse(2, 54);
	const hot = t.rows();
	expect(hot[1]).toBe(outline[1]);
	expect(hot[2]).toContain("\x1b[7m");
	expect(hot[2]).toContain("Second");
	for (const row of hot) expect(Bun.stringWidth(row)).toBe(60);
	t.pane.navigate("enter");
	expect(t.rows().find(row => row.includes("\x1b[44m"))).toContain("First");
});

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

test("JSON formatting preserves duplicate keys, exact integers, strings and source locations", async () => {
	const file = fixture("data.json", '{"id":9007199254740993,"id":{},\n"text":"a, } \\"b\\"", "items":[1,true]}');
	const preview = await loadPreview(file, 2);
	const rows = preview.render(40, 11, theme);
	expect(rows[4]).toContain("\x1b[44m");
	expect(rows[4]).toContain("\x1b[33m");
	expect(rows.slice(1, 10).map(row => Bun.stripANSI(row).trimEnd())).toEqual([
		"1 {", '2   "id": 9007199254740993,', '3   "id": {},', '4   "text": "a, } \\"b\\"",',
		'5   "items": [', "6     1,", "7     true", "8   ]", "9 }",
	]);
	const invalid = await loadPreview(fixture("broken.json", '{"id":null,}'));
	expect(Bun.stripANSI(invalid.render(30, 2, theme)[1]).trim()).toBe('1 {"id":null,}');
});

// A vertical red/blue split and four different corners, respectively.
const split = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAwPCfAUIBABvyA/3MQfc+AAAAAElFTkSuQmCC", "base64");
const corners = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP4z8DAwPAfhP7/ZwAAHu8E/Gj7YDYAAAAASUVORK5CYII=", "base64");

async function configured(name: string, value: string, path: string) {
	const previous = process.env[name];
	process.env[name] = value;
	try { return await loadPreview(path); }
	finally {
		if (previous === undefined) delete process.env[name];
		else process.env[name] = previous;
	}
}

test("image hover highlights zoom only inside the placement and leaves the pixels unchanged", async () => {
	using t = await paneFor(fixture("hover.png", corners));
	const idle = t.rows();
	t.mouse(1, 1);
	expect(t.rows()).toEqual(idle);
	t.mouse(2, 30);
	const hovered = t.rows();
	expect(hovered.slice(0, -1)).toEqual(idle.slice(0, -1));
	expect(hovered[5]).toContain("\x1b[7mFit\x1b[27m");
	expect(Bun.stringWidth(hovered[5])).toBe(60);
	t.mouse(-1, -1, "leave");
	expect(t.rows()).toEqual(idle);
	t.mouse(2, 30, "click");
	expect(t.rows()[5]).toContain("100%");
});

test("adaptive quadrant colors match the pixels, with explicit half-block and metadata overrides", async () => {
	const path = fixture("split.png", split);
	const cell = { w: 8, h: 8 };
	const preview = await configured("OMP_PREVIEW_RENDERER", "unicode", path);
	const unicode = preview.render(1, 3, theme, cell);
	expect(unicode[1]).toContain("\x1b[38;2;255;0;0;48;2;0;0;255m▌");
	expect(preview.images!()).toEqual([]);
	const indexed = preview.render(1, 3, { ...theme, depth: "256" }, cell);
	expect(indexed[1]).toContain("\x1b[38;5;196;48;5;21m▌");
	const limited = preview.render(1, 3, { ...theme, depth: "16" }, cell);
	expect(limited[1]).toContain("\x1b[91;104m▌");
	const blocks = await configured("OMP_PREVIEW_RENDERER", "blocks", path);
	expect(blocks.render(1, 3, theme, cell)[1]).toContain("▀");
	expect(blocks.images!()).toEqual([]);
	const meta = await configured("OMP_PREVIEW_RENDERER", "metadata", path);
	const rows = meta.render(32, 4, theme);
	expect(rows[1]).toContain("Open image manually");
	expect(rows[2]).toContain("PNG · 2 × 2");
	expect(meta.images!()).toEqual([]);
});

test("native fit, 1:1, zoom, pan and wheel share bounded geometry and safe text fallback", async () => {
	const png = await new Bun.Image(corners).resize(320, 320).png().buffer();
	const preview = await configured("OMP_PREVIEW_RENDERER", "auto", fixture("photo", png));
	const rows = preview.render(24, 10, theme);
	for (const row of rows) {
		expect(Bun.stringWidth(row)).toBe(24);
		expect(row).not.toMatch(/\x1b(?!\[[\d;]*m)/);
	}
	const fit = preview.images!()[0];
	expect(fit).toMatchObject({ row: 1, col: 4, width: 16, height: 8, pixelWidth: 320, pixelHeight: 320 });
	expect(await new Bun.Image(fit.png).metadata()).toMatchObject({ format: "png", width: 320, height: 320 });
	expect(preview.images!()[0].png).toBe(fit.png);
	preview.click!(1, 1);
	expect(preview.render(24, 10, theme)).toBe(rows);
	preview.click!(5, 12);
	expect(preview.render(24, 10, theme)[9]).toContain("100%");
	const actual = preview.images!()[0];
	expect(actual).toMatchObject({ row: 1, col: 0, width: 24, height: 8, pixelWidth: 192, pixelHeight: 128 });
	expect(await new Bun.Image(actual.png).metadata()).toMatchObject({ width: 192, height: 128 });
	function move(key: string) {
		preview.navigate(key);
		preview.render(24, 10, theme);
		return preview.images!()[0];
	}
	const right = move("right");
	expect(right.png).not.toEqual(actual.png);
	expect(move("down").png).not.toEqual(right.png);
	expect(move("up").png).toEqual(right.png);
	expect(move("left").png).toEqual(actual.png);
	expect(move("+").pixelWidth).toBeLessThan(actual.pixelWidth);
	expect(move("-").pixelWidth).toBe(actual.pixelWidth);
	expect(move("0").png).toBe(fit.png);
	expect(move("1").pixelHeight).toBe(actual.pixelHeight);
	preview.click!(1, 0);
	preview.render(24, 10, theme, { w: 10, h: 10 });
	expect(preview.images!()[0]).toMatchObject({ col: 8, width: 8, height: 8 });
	preview.render(24, 1, theme);
	expect(preview.images!()).toEqual([]);
});

test("Markdown resolves local image bytes through the same capped renderer without nesting documents", async () => {
	fixture("example.png", split);
	fixture("not-an-image.png", "![recurse](not-an-image.png)");
	const path = fixture("illustrated.MARKDOWN", "![sky](example.png)\n\n![bad](not-an-image.png)");
	const view = await configured("OMP_PREVIEW_RENDERER", "auto", path);
	view.render(24, 30, theme);
	expect(view.images!()).toHaveLength(1);
	expect(view.images!()[0]).toMatchObject({ pixelWidth: 2, pixelHeight: 2 });
	const limited = await configured("OMP_PREVIEW_MAX_BYTES", "16", path);
	limited.render(24, 30, theme);
	expect(limited.images!()).toEqual([]);
});

test("image byte, pixel and output caps are independent of text limits and cannot be raised", async () => {
	const large = await new Bun.Image(split).resize(2200, 300, { fit: "fill" }).png({ compressionLevel: 0 }).buffer();
	expect(large.length).toBeGreaterThan(2 * 1024 * 1024);
	const path = fixture("large", large);
	const preview = await configured("OMP_PREVIEW_RENDERER", "auto", path);
	preview.render(32, 16, theme);
	expect(preview.images!()[0].pixelWidth).toBeLessThanOrEqual(2048);
	await expect(configured("OMP_PREVIEW_MAX_BYTES", "100", path)).rejects.toThrow(/too large/);
	await expect(configured("OMP_PREVIEW_MAX_PIXELS", "500", path)).rejects.toThrow(/too large/);
	const huge = fixture("huge.png", Buffer.alloc(10 * 1024 * 1024 + 1));
	await expect(configured("OMP_PREVIEW_MAX_BYTES", "99999999", huge)).rejects.toThrow(/too large/);
	const oversized = Buffer.from(split);
	oversized.writeUInt32BE(4000, 16);
	oversized.writeUInt32BE(4000, 20);
	await expect(configured("OMP_PREVIEW_MAX_PIXELS", "20000000", fixture("oversized.png", oversized))).rejects.toThrow(/too large/);
});
