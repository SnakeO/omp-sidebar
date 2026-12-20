import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { ExtensionTheme } from "@oh-my-pi/pi-coding-agent";
import { markdownPreview } from "../markdown";
import { loadPreview } from "../preview";

const root = mkdtempSync(join(tmpdir(), "omp-markdown-"));
const dir = join(root, "docs");
mkdirSync(dir);
afterAll(() => rmSync(root, { recursive: true, force: true }));
const file = join(dir, "example.md");
const theme = {
	depth: "truecolor", dark: true,
	fg: (_: string, text: string) => text,
	bg: (_: string, text: string) => `\x1b[44m${text}\x1b[49m`,
	bold: (text: string) => text,
} as ExtensionTheme;
const plain = (rows: string[]) => rows.map(row => Bun.stripANSI(row).trimEnd());

function document(source: string, line?: number) {
	return markdownPreview(file, source.split("\n"), line, async () => { throw new Error("Unavailable"); });
}

test("Markdown routing defaults to a formatted document and preserves source in raw mode", async () => {
	const text = ["# Hello **world**", "- [x] task", "  - nested", "> [!WARNING]", "> *careful* ~~old~~ `new`",
		"| Name | Result |", "|---|---|", "| Jill | Pass |", "```js", "const x = 2;", "```"].join("\n");
	writeFileSync(file, text);
	const view = await loadPreview(file);
	const rows = view.render(42, 22, theme);
	const body = plain(rows).join("\n");
	expect(body).toContain("Hello world");
	expect(body).not.toMatch(/\*careful\*|~~old~~|`new`|\[!WARNING\]|\[x\]/);
	expect(body).toMatch(/task\n +• nested/);
	expect(body).toContain("WARNING");
	expect(body).toMatch(/│ Jill +│ Pass +│/);
	expect(body).toContain("const x = 2;");
	view.navigate("R");
	expect(plain(view.render(42, 22, theme))[1]).toContain("1 # Hello **world**");
});

test("the host receives whole fences and tables; resize reflows and scroll never re-renders a diagram", async () => {
	const view = await document("First paragraph\n```mermaid\nflowchart LR\nA --> B\n```\n|A|B|\n|-|-|\n|1|2|\nafter");
	const widths: number[] = [];
	const host = { ...theme, renderMarkdown(source: string, width: number) {
		if (source.startsWith("```mermaid")) {
			expect(source).toBe("```mermaid\nflowchart LR\nA --> B\n```");
			widths.push(width);
			return ["A ───▶ B"];
		}
		if (source.startsWith("|A|")) return source.includes("|1|2|") ? ["A B", "1 2"] : [];
		return [source];
	} };
	expect(plain(view.render(36, 5, host)).slice(1)).toEqual(["First paragraph", "A ───▶ B", "A B", "1 2"]);
	view.navigate("down");
	expect(plain(view.render(36, 5, host))[4]).toBe("after");
	view.render(20, 5, host);
	expect(widths).toEqual([36, 20]);
});

test("a location inside a collapsed diagram selects the diagram, then its original raw line", async () => {
	const view = await document("start\n```mermaid\ngraph TD\nA --> B\n```\nend", 4);
	const host = { ...theme, renderMarkdown: (source: string) => [source.includes("mermaid") ? "diagram" : source] };
	expect(view.render(30, 5, host)[2]).toContain("\x1b[44mdiagram");
	view.navigate("r");
	expect(view.render(30, 5, host).find(row => row.includes("\x1b[44m"))).toContain("4 A --> B");
});

test("source line remains selected across wrapping, raw mode and a fenced-code pan", async () => {
	const view = await document("# Intro\nA paragraph that wraps several times as the pane narrows.\n```ts\nconst veryLongName = 42;\n```\nnext\nlast", 4);
	for (const width of [30, 13]) {
		const rows = view.render(width, 6, theme);
		expect(rows[3]).toContain("\x1b[44m");
		expect(plain(rows)[3]).toContain("const");
		for (const row of rows) expect(Bun.stringWidth(row)).toBe(width);
	}
	for (let i = 0; i < 25; i++) view.navigate("right");
	expect(plain(view.render(13, 6, theme))[3]).toContain("42;");
	view.navigate("r");
	const raw = view.render(32, 6, theme);
	expect(raw[3]).toContain("\x1b[44m4 const veryLongName = 42;");
	view.navigate("r");
	expect(view.render(32, 6, theme)[3]).toContain("\x1b[44m");
});

test("outline follows document headings, not code, and both mouse and keyboard jump to source", async () => {
	const view = await document("# Intro\n~~~md\n# Fake\n~~~\n## Second\nbody\nLast heading\n============\nend");
	view.navigate("O");
	const headings = plain(view.render(30, 6, theme));
	expect(headings.slice(1, 4)).toEqual(["1 Intro", "5   Second", "7 Last heading"]);
	view.click!(2, 8);
	expect(view.render(30, 6, theme)[3]).toContain("Second");
	view.navigate("o");
	view.navigate("down");
	view.navigate("enter");
	view.navigate("R");
	expect(view.render(30, 6, theme).find(row => row.includes("\x1b[44m"))).toContain("7 Last heading");
});

test("search cycles forward and backward by source location, even across modes", async () => {
	const view = await document("a\n**First needle**\nb\nc\nd\nSecond NEEDLE\nend");
	view.search!("needle");
	expect(plain(view.render(30, 4, theme))[2]).toBe("First needle");
	view.navigate("n");
	expect(plain(view.render(30, 4, theme))[2]).toBe("Second NEEDLE");
	view.navigate("R");
	view.navigate("N");
	expect(plain(view.render(30, 4, theme))[2]).toBe("2 **First needle**");
	view.navigate("shift+n");
	expect(plain(view.render(30, 4, theme))[2]).toBe("6 Second NEEDLE");
	view.search!("missing");
	expect(plain(view.render(30, 4, theme))[0]).toContain("0/0");
});

test("only safe web URLs leave the pane; heading hits follow their actual displayed cells", async () => {
	const view = await document("界 [jump](#destination) [web](https://example.org)\n[bad](javascript:alert(1)) [private](file:///etc/passwd)\n\x1b]52;c;QQ==\x07third\nfourth\n# Destination\nend");
	const rows = view.render(46, 5, theme);
	expect(rows[1]).toContain("\x1b]8;;https://example.org");
	expect(rows.join("")).not.toMatch(/\x1b\]52|javascript:|file:|#destination/);
	view.click!(1, 1);
	expect(plain(view.render(46, 5, theme))[1]).toContain("jump");
	view.click!(1, 4);
	expect(view.render(46, 5, theme).find(row => row.includes("\x1b[44m"))).toContain("Destination");
});

test("local embeds use the image body and cell metrics, shift with scrolling, and disappear when clipped", async () => {
	writeFileSync(join(dir, "a b.png"), "png");
	const calls: string[] = [];
	const cell = { w: 8, h: 17 };
	const view = await markdownPreview(file, ["![dot](a%20b.png)", "after", "last"], undefined, async path => {
		calls.push(basename(path));
		return {
			render(_width, height, _theme, metrics) {
				expect(metrics).toEqual(cell);
				return ["nested header", ...Array(height - 2).fill("pixels"), "metadata"];
			},
			navigate() {},
			images: () => [{ row: 1, col: 1, width: 2, height: 3, png: new Uint8Array([1]), pixelWidth: 4, pixelHeight: 5 }],
		};
	});
	expect(calls).toEqual(["a b.png"]);
	expect(plain(view.render(24, 5, theme, cell)).slice(2)).toEqual(["pixels", "pixels", "pixels"]);
	expect(view.images!()[0]).toMatchObject({ row: 2, col: 1, height: 3 });
	view.navigate("wheeldown");
	view.render(24, 5, theme, cell);
	expect(view.images!()[0].row).toBe(1);
	view.navigate("down");
	view.render(24, 5, theme, cell);
	expect(view.images!()).toEqual([]);
	view.navigate("home");
	view.navigate("R");
	view.render(24, 5, theme, cell);
	expect(view.images!()).toEqual([]);
});


test("Markdown cannot fetch remote images, follow escaping symlinks, read arbitrary files or exhaust decode budgets", async () => {
	writeFileSync(join(root, "outside.png"), "private");
	symlinkSync(join(root, "outside.png"), join(dir, "link.png"));
	writeFileSync(join(dir, "secrets.txt"), "private");
	const requests = ["https://example.com/image.png", "//example.com/foo.png", "file:///outside.png", join(root, "outside.png"),
		"../outside.png", "%2e%2e%2Foutside.png", "link.png", "secrets.txt", "missing.png", "huge.png", "broken.png", "ok.png", "ok.png", "two.png", "three.png", "four.png"];
	for (const name of ["huge.png", "broken.png", "ok.png", "two.png", "three.png", "four.png"]) writeFileSync(join(dir, name), "x");
	truncateSync(join(dir, "huge.png"), 11 * 1024 * 1024);
	const calls: string[] = [];
	const view = await markdownPreview(file, ["```", "![no](four.png)", "```", "`![no](four.png)`", ...requests.map(name => `![alt](${name})`)], undefined, async path => {
		calls.push(basename(path));
		if (path.endsWith("broken.png")) throw new Error("bad image");
		return { render: () => ["header", "pixels", "footer"], navigate() {} };
	});
	expect(calls).toEqual(["broken.png", "ok.png", "two.png", "three.png"]);
	expect(plain(view.render(32, 30, theme)).join("\n")).toContain("pixels");
});
