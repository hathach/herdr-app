// A detached side panel lives in its own OS window, a second herdr-app (my-tabs' companion.sh): shared
// `panel.windows` holds each panel's { detached, open }, my-tabs starts and polls the windows, and my-panel-window
// draws their title bar. Every copy of this file is kept identical.
export const WINDOWS = "panel.windows";
// Each side panel's text size is shared `panel.text_size.<panel>` (part-math.js), px at zoom 1; the panel mods scale from it.
export const PANELS = { files: ["Files", "mods/files/file.svg"], changes: ["Changes", "mods/changes/changes.svg"],
  issues: ["Issues", "mods/my-github/issues.svg"], prs: ["PRs", "mods/my-github/prs.svg"], git: ["Git", "mods/workspace-chrome/git-branch.svg"] };
// Where the main window writes its focused space, tab and pane for the companions to follow.
export const focusFile = (main) => `${main}/companion/focus/focus.json`;

// The find key's request (`panel.find`), which a panel's copies showing that space and tab take up.
export const findRequest = (panel, space, tab) => ({ id: `${Date.now()}.${Math.random()}`, panel, space, tab, at: Date.now() });

export const isDetached = (windows, panel) => windows?.[panel]?.detached === true;
export const withEntry = (windows, panel, change) => ({ ...(windows ?? {}), [panel]: { ...(windows?.[panel] ?? {}), ...change } });

// The panel's subtree from the main layout under a title bar. It keeps the side panel's `panel` and `panel-body` ids and
// its own, which the panel mods read to know they are shown.
export function companionLayout(node, panel, main) {
  const { hidden, size, ...body } = node;
  // Its title bar is the window's (GNOME draws none on Wayland), dragged to move it.
  return { id: "root", type: "column", title: `Panel: ${PANELS[panel]?.[0] ?? panel}`, titlebar: "none", background: "canvas", padding: [4, 8], children: [
    { id: "panel-title", type: "block", size: { px: 32 }, window_drag: true, content: { mod: "my-panel-window", props: { panel, main } } },
    { id: "panel", type: "column", children: [{ id: "panel-body", type: "stack", active: panel, children: [body] }] }] };
}

// A new companion's shared state: shown on its layout, past the welcome, with the panel's text size and repo choices.
export function companionShared(get, panel) {
  const keys = ["workspace.panels", "my-github.spaces", `panel.text_size.${panel}`];
  return { layout: "my-panel", "frame.welcomed": "finished", ...Object.fromEntries(keys.map((k) => [k, get(k)]).filter(([, v]) => v != null)) };
}
