# omp-sidebar

A persistent project and session tree beside the fullscreen omp transcript. The current conversation stays at the top, with its agents nested beneath it. The highlighted row follows the transcript you're viewing.

![Main session and two running agents](screenshots/overview.png)

![Viewing a running agent without leaving the conversation](screenshots/focused.png)

Captured in a fullscreen terminal using the fork, an isolated demo project and a local scripted model.

## Install

Use [SnakeO/oh-my-pi, branch `feat/extension-sidebar`](https://github.com/SnakeO/oh-my-pi/tree/feat/extension-sidebar). Stock builds without `ctx.ui.setSidebar` cannot draw this column. The plugin has no dependencies to install separately.

With Bun and the fork's [source build prerequisites](https://github.com/SnakeO/oh-my-pi/tree/feat/extension-sidebar#development):

```sh
git clone --branch feat/extension-sidebar https://github.com/SnakeO/oh-my-pi.git
(cd oh-my-pi && bun setup)
cli="$PWD/oh-my-pi/packages/coding-agent/src/cli.ts"
bun "$cli" plugin install github:SnakeO/omp-sidebar
```

Merge these settings into `~/.omp/agent/config.yml` and run `bun "$cli"` from your project:

```yaml
tui:
  screen: fullscreen
  fullscreenMouse: true
```

To try a local copy **instead of** installing it, clone [SnakeO/omp-sidebar](https://github.com/SnakeO/omp-sidebar) and run `bun "$cli" -e "$PWD/omp-sidebar/index.ts"`. Do not load both copies.

The default sidebar takes 32 columns including its divider. omp hides it in inline mode and whenever the transcript would have fewer than 60 columns. Start with a terminal at least 92 columns wide, or use `/sidebar width 24` for an 84-column terminal.

## Right-hand preview

On the dual-sidebar fork, `open_in_omp` takes `{"target":{"type":"file","path":"src/index.ts","line":42}}`. Paths are absolute or relative to the calling thread's working directory. Lines start at 1. The tool opens a read-only view and returns only status, never the file. Use `read` separately to inspect content.

Projects stays on the left. The preview starts at 60 columns on the right (152 total with the default tree and 60 columns of chat). Drag its left edge to resize. Widen the terminal to restore a clipped preview. Click × or use **Ctrl+Alt+F** or `/sidebar preview` to hide or restore it. **Shift+Right** focuses the preview; use arrows, Page Up/Down, Home/End, or the mouse wheel. A virtual scrollbar runs along the right edge when content overflows. The thumb is red at rest and turns blue while you drag it. Click the track to jump. Esc returns to the draft. Override the two keys with `OMP_PREVIEW_TOGGLE_KEY` and `OMP_PREVIEW_FOCUS_KEY`; conflicts are skipped.

Each local thread keeps its latest request and scroll position while the extension runs. Background requests wait until focus before reading the file. This requires a local interactive host with the calling agent registered; disconnected processes and remote paths aren't supported. No request is persisted to disk.

Local regular files only: 2 MiB and 100,000 lines for text; 10 MiB and 12 megapixels for images. Hide the preview before sharing a screen with sensitive files.

Press **Shift+Right** to use the preview keys. **F** expands it to fullscreen on supported builds; Esc returns to the sidebar, then to the composer.

- Markdown renders by default. **R** toggles source, **O** shows the outline, **/** starts a search, Enter finds the match, **N** and **Shift+N** move between matches. Local image references can be previewed; remote images are never fetched automatically.
- JSON is formatted for reading. No file is rewritten.
- Images use omp's negotiated Kitty, iTerm2 or SIXEL graphics support. Multiplexers can limit which protocols are available. **+** and **-** zoom, **0** fits the image, **1** shows actual size, and arrows pan. Click an image to switch between fit and actual size.
- `/sidebar image-info` shows the terminal and negotiated protocol with a preview open. `OMP_PREVIEW_RENDERER=auto` uses native graphics when available; `unicode`, `blocks`, and `metadata` select fallbacks. `OMP_PREVIEW_MAX_BYTES` and `OMP_PREVIEW_MAX_PIXELS` lower the image limits.

## Using the tree

Press **Shift+Left** to cycle through **Projects** (the agent tree), **Messages**, and **hidden**. Press it again to reopen the tree. Click either tab to switch directly. The inverted label is the keyboard cursor; the highlighted project row still marks the transcript you're viewing.

**Messages** lists user turns on the current branch, including scheduled prompts, oldest first. Click a message or press **Enter** to jump to it. Use Up/Down, Home/End, Page Up/Down or the wheel to browse. Double-click **↶** within half a second to open the native rewind choices for that turn. This does not rewind immediately. Child transcripts allow jumps only. On older hosts without message navigation, **Shift+Left** skips Messages.

![Resized sidebar with the keyboard cursor on LoginTests and an unsent draft](screenshots/keyboard.png)

- **Up / Down** move through visible rows, scrolling as needed. **Left** folds an open branch or moves to its parent. **Right** opens a folded branch or moves to its first child.
- Click **✎** beside any session or subagent to rename it without switching conversations. Enter saves, Esc cancels, and submitting an empty name restores the original. You can also use **R** or **F2** on the highlighted row or click **Rename** at the bottom of Projects. Names persist in your OMP profile (`omp-sidebar/names.sqlite`) across restarts and generated title changes. Only the sidebar and its session picker change; use the original agent ID for messages.
- **Enter** acts like clicking the row. It toggles a project, shows more or fewer sessions, or returns to the composer after choosing an agent or an available session. Selecting a saved session never submits `/resume`; confirm it separately.
- **Esc** returns to the composer without choosing. While navigating, typing and pasting leave your draft alone. Clicking or scrolling the sidebar also ends keyboard navigation.

To change the focus key, set `OMP_SIDEBAR_FOCUS_KEY` before starting omp, for example `export OMP_SIDEBAR_FOCUS_KEY=ctrl+alt+y`. A free function key such as `f6` works too; `off` disables keyboard focus. Ordinary typing keys, conflicts with omp or another extension, and the visibility toggle **Ctrl+Alt+B** are not used for focus. The two shortcuts are checked independently.

### Mouse and session controls

- Hover over the divider to reveal the resize grip. If the terminal doesn't report hover, the grip stays in the middle. Drag anywhere on the divider to resize the sidebar from 20 to 60 columns. The transcript keeps at least 60 columns. Hiding and showing the tree preserves its width.
- Projects starts with only the current session and its subagents. Click **See All Sessions** at the bottom to browse saved chats across projects. **Current Session Only** switches back. Switching sessions also resets the view.
- On terminals that report pointer movement, hovering highlights the target without selecting a row, moving keyboard focus or opening a session.
- Click a project to fold it. Click the arrow beside a session or agent to fold just its children. Scroll over the sidebar to move the list. Each project shows its five most recent saved sessions before **+ more**.
- Click a local agent's ID to focus its transcript, or click the current session to return to main. Agent IDs distinguish siblings with the same role. Rows show time since last activity and, where space allows, the agent's state. **live** means running; **done** means its result was accepted. The sidebar never displays raw activity text.
- **●** marks an agent that stopped running outside the focused view. Viewing it clears the mark. **○** means parked; **!** means aborted.
- Click **Pause** beside **×** to pause just that running subagent. Work already in progress can finish: **…** means pausing and **‖** means paused. Click **Resume** to continue the same run or cancel a pending pause. On narrow rows the buttons are **‖** and **▶**. Only controllable subagents show these buttons. Interrupting main with **Esc** leaves its subagents running.
- Each subagent row has **×** at the right. Click **×** twice within half a second to stop that agent, close its session and remove it and its descendants. A single click only arms the confirmation; clicking elsewhere cancels it. Main stays open.
- Click an inactive session from an empty, idle main prompt to fill in `/resume <id>`. Press Enter to confirm. A click never overwrites a draft or submits input. Alternatively, use `/sidebar open` to pick a session. A different project requires confirming the native `/resume` command so omp can switch the working directory safely.
- **Busy** sessions are open or ownership could not be verified. They are excluded from the picker. Before switching, the plugin checks the session file's identity and ownership again. Finish current work, running subagents and queued messages first.

| Command | Action |
| --- | --- |
| `/sidebar` | Toggle the sidebar. Ctrl+Alt+B also works in the composer if the chord is free and your terminal sends it. |
| `/sidebar show` or `/sidebar hide` | Set visibility explicitly. |
| `/sidebar width 28` | Show at the requested width, 20 to 60 columns. |
| `/sidebar open` | Pick an inactive session across projects. |
| `/sidebar rename` | Rename the focused agent or session without switching conversations. |
| `/sidebar refresh` | Refresh saved sessions and ownership, for example after activity in another terminal. |

Visibility and width are local to the running extension. The sidebar uses omp's session picker and live agent registry. Saved history loads on demand, not on startup. The minute timer updates relative times only. Messages shows prompt excerpts; switch tabs or hide the sidebar before screen sharing.

## Test

From the plugin checkout, run `bun test test/sidebar.test.ts`.
