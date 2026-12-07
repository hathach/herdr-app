// Modified from Herdr's shipped `tabs` mod (Apache-2.0): Issues, PRs and Git side panel buttons; side panels detach into
// their own windows.
import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { BASE, baseKey, baseSize } from "./part-math.js";
import { WINDOWS, PANELS, focusFile, findRequest, isDetached, withEntry, companionLayout, companionShared } from "./panel-window.js";
import { spaces, panes, run, openOverlay, theme, window, shared, setShared, layout, settings, focused, nextCommand, exec, appHome, readTextFile, writeTextFile, notify, checking } from "herdr";

// A detached panel's window answers a few seconds after it starts; until then a poll doesn't count it closed.
const POLL_MS = 3000, STARTING_MS = 20000;
const companion = (args) => exec("sh", [`${appHome()}/mods/my-tabs/companion.sh`, ...args], { timeout: 15000 });

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The shared setting lists only Herdr's own panels; ours count whenever the panel stack has them.
function enabledPanels(body) {
  const children = body?.children?.map(c => c.id) ?? [];
  return [...(shared("workspace.panels") ?? ["files", "changes"]), "issues", "prs", "git"].filter(id => children.includes(id));
}

export default class Tabs extends View {
  init(_props, cx) {
    this.pressed = null;
    this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}");
    // Detached panels whose window answers, and when this copy started each window (0 once it answered).
    this.running = new Set(); this.started = {};
    cx.spawn(async () => {
      for (;;) {
        const [verb, panel] = (await nextCommand()).split("=");
        if (verb === "find") this.find();
        else if (verb === "dock" && PANELS[panel]) this.dock(panel);
      }
    });
    if (!checking()) cx.timer.every(POLL_MS, (cx) => this.poll(cx));
  }

  // The find key: shows the side panel (its current child, else Files) and asks that panel, for this space and tab,
  // to open its find row. A panel copy started by this show still sees the request.
  // With the side panel closed, an open detached panel's window finds instead.
  find() {
    const root = layout(), body = find(root, "panel-body"), space = spaces().find(p => p.active), f = focused();
    const enabled = enabledPanels(body), windows = shared(WINDOWS), docked = enabled.filter(id => !isDetached(windows, id));
    const away = find(root, "panel")?.hidden !== false && enabled.find(id => this.running.has(id));
    if (away) { companion(["do", appHome(), away, "my-panel-window.find"]); return; }
    const target = [body?.active, "files", docked[0]].find(id => docked.includes(id));
    if (!target || !space) return;
    this.space = space.id; this.pending = { want: target, until: Date.now() + 1000 };
    this.panels[space.id] = target; localStorage.setItem("panels", JSON.stringify(this.panels));
    run("layout.select", { stack: "panel-body", child: target }); run("layout.show", { id: "panel" });
    setShared("panel.find", findRequest(target, space.id, f?.tab ?? null));
  }

  // The side panel is remembered per space: switching shows that space's choice
  // (closed if it never had one), and opening or closing it records it.
  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null, want = enabled.includes(stored) && !isDetached(shared(WINDOWS), stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) { run("layout.select", { stack: "panel-body", child: want }); run("layout.show", { id: "panel" }); }
          else run("layout.hide", { id: "panel" });
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  // Resolves whether the window started; a failure says why.
  async launch(id) {
    const node = find(layout(), id);
    if (!node) return false;
    this.started[id] = Date.now();
    const r = await this.inOrder(id, ["open", appHome(), id, JSON.stringify(companionLayout(node, id, appHome())), JSON.stringify(companionShared(shared, id))])
      .catch((e) => ({ code: -1, stderr: e?.message ?? String(e) }));
    if (r.code === 0) { this.publishFocus(); return true; }
    delete this.started[id];
    setShared(WINDOWS, withEntry(shared(WINDOWS), id, { open: false }));
    notify({ title: `Can't open the ${PANELS[id][0]} window`, body: (r.stderr || r.stdout || "").trim(), level: "error" });
    return false;
  }

  closeWindow(id) {
    this.running.delete(id); delete this.started[id];
    return this.inOrder(id, ["close", appHome(), id]).catch(() => null);
  }

  // A panel's opens and closes run one after another, so a close never overtakes the open before it.
  inOrder(id, args) {
    const run = (this.ops?.[id] ?? Promise.resolve()).then(() => companion(args));
    this.ops = { ...this.ops, [id]: run.catch(() => null) };
    return run;
  }

  // Quitting closes the panels' windows too; they stay open in shared state, so the next start opens them again.
  async close() {
    for (const id of Object.keys(PANELS)) if (this.windowUp(id)) this.closeWindow(id);
    await Promise.all(Object.values(this.ops ?? {}));
  }

  async detach(id) {
    setShared(WINDOWS, withEntry(shared(WINDOWS), id, { detached: true, open: true }));
    run("layout.hide", { id: "panel" });
    if (!(await this.launch(id))) this.dock(id);
  }

  dock(id) {
    setShared(WINDOWS, withEntry(shared(WINDOWS), id, { detached: false, open: false }));
    this.closeWindow(id);
    run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" });
  }

  toggleWindow(id) {
    const open = !this.windowUp(id);
    setShared(WINDOWS, withEntry(shared(WINDOWS), id, { open }));
    if (open) this.launch(id); else this.closeWindow(id);
  }

  starting(id) { return Date.now() - (this.started[id] ?? 0) < STARTING_MS; }
  windowUp(id) { return this.running.has(id) || this.starting(id); }
  wanted(id) { const entry = shared(WINDOWS)?.[id]; return entry?.detached === true && entry.open === true; }

  // Shared state decides which windows are up. A wanted one that doesn't answer starts if this copy never started it
  // (a restart, a layout switch back) and otherwise counts as closed by its own window; one that answers unwanted
  // closes.
  poll(cx) {
    const ids = Object.keys(PANELS).filter(id => this.wanted(id) || this.windowUp(id));
    if (this.polling || !window()?.visible || (!ids.length && !this.running.size)) return;
    this.polling = true;
    cx.spawn(async (cx) => {
      try {
        const r = ids.length ? await companion(["running", appHome(), ...ids]) : { stdout: "" };
        const running = new Set(r.stdout.split("\n").filter(id => ids.includes(id)));
        for (const id of ids) {
          if (running.has(id)) {
            if (!this.wanted(id)) { running.delete(id); this.closeWindow(id); } else this.started[id] = 0;
          } else if (!this.wanted(id) || this.starting(id)) continue;
          else if (this.started[id] === undefined) this.launch(id);
          else setShared(WINDOWS, withEntry(shared(WINDOWS), id, { open: false }));
        }
        const changed = running.size !== this.running.size || [...running].some(id => !this.running.has(id));
        this.running = running;
        if (changed) cx.notify();
      } catch (e) { console.log("poll:", e?.message ?? e); } finally { this.polling = false; }
    });
  }

  // The main window's focused space, tab and pane, for the panel windows to follow. It is the file's only writer, so
  // what it wrote last is what the file holds; it reads the file after a failed write.
  publishFocus() {
    const f = focused(), text = JSON.stringify({ space: f?.space ?? null, tab: f?.tab ?? null, pane: f?.pane ?? null });
    if (text === this.focusText) return;
    this.focusText = text;
    const path = focusFile(appHome());
    this.focusWrite = (this.focusWrite ?? Promise.resolve()).then(async () => {
      await writeTextFile(path, text, this.focusWritten ?? await readTextFile(path));
      this.focusWritten = text;
    }).catch((e) => { this.focusText = this.focusWritten = undefined; console.log("focus:", e?.message ?? e); });
  }

  render() {
    const t = theme();
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const item = (c, i) => {
      const program = panes().find(p => p.tab === c.id && p.program?.agent)?.program ?? panes().find(p => p.tab === c.id)?.program;
      const name = /^tb\d+$/.test(c.name) ? program?.name ?? "Terminal" : c.name;
      return h_flex().id(`tab-${c.id}`).h(29).px(10).gap(7).rounded(7).items_center().flex_none().text_size(12.8)
        .border(1).border_color(c.active ? t.border : t.chrome).bg(c.active ? t.raised : t.chrome).text_color(c.active ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover))
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = i; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from !== null && from !== i) run("tab.move", { id: shown[from].id, index: space.tabs.findIndex(x => x.id === c.id) + 1 });
          else run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(program?.icon), el => el.child(program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14)))
        .child(div().max_w(170).truncate().child(c.zoomed ? `${name} Z` : name))
        .when(c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(c.status === "blocked" || c.status === "done", el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active, el => el.child(div().id(`close-${c.id}`).text_color(t.dim).on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(12))));
    };
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(10, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 10;
    const panel = find(root, "panel"), body = find(root, "panel-body");
    const enabled = enabledPanels(body), windows = shared(WINDOWS);
    this.syncPanel(space, panel, body, enabled);
    if (this.running.size || Object.keys(this.started).length) this.publishFocus();
    const panelShown = Boolean(panel && !panel.hidden);
    // A detached panel's button opens and closes its window.
    const panelButton = (id, label, icon) => {
      const away = isDetached(windows, id), on = away ? this.windowUp(id) : panelShown && body?.active === id;
      return h_flex().id(`panel-${id}`).h(26).px(8).gap(5).flex_none().items_center().rounded(6)
        .text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click(() => {
          if (away) this.toggleWindow(id);
          else if (on) run("layout.hide", { id: "panel" });
          else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
        }).child(svg(icon).size(14)).child(label)
        .when(away, el => el.tooltip(`${label} has its own window · ${on ? "close" : "open"} it`).child(svg("mods/my-tabs/detach.svg").size(11).text_color(t.dim)));
    };
    const textKey = baseKey(body?.active), textSize = baseSize(shared(textKey));
    const textStep = (id, label, by) => button(id, label, () => {
      const now = baseSize(shared(textKey)), next = Math.min(BASE.max, Math.max(BASE.min, now + by));
      if (next !== now) setShared(textKey, next);
    })
      .w(22).text_size(12).tooltip(`${PANELS[body?.active]?.[0] ?? "Panel"} text ${textSize}px · parts keep their own offsets`);
    return h_flex().size_full().min_w(0).px(10).pl(lightsPadding).gap(3).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .on_mouse_up("left", () => { this.pressed = null; })
      .on_scroll_wheel(e => { if (Math.abs(e.delta.y) >= 1) run(e.delta.y > 0 ? "tab.prev" : "tab.next"); })
      .child(h_flex().id("tab-scroll").flex_1().min_w(0).h_full().items_center().gap(3).overflow_x_scrollbar().children(shown.map(item)))
      .child(button("tab-new", "+", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 })))
      .children(Object.keys(PANELS).filter(id => enabled.includes(id)).map(id => panelButton(id, ...PANELS[id])))
      .when(panelShown, el => el.child(h_flex().mx(4)
        .child(button("panel-detach", svg("mods/my-tabs/detach.svg").size(14), () => this.detach(body.active)).tooltip(`Detach ${PANELS[body?.active]?.[0] ?? "the panel"} into its own window`))
        .child(textStep("panel-text-smaller", "A−", -1)).child(textStep("panel-text-larger", "A+", 1))))
      .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/my-tabs/win-min.svg").size(16) : "−", () => run("window.minimize")))
        .child(button("maximize", w.platform === "windows" ? svg(`mods/my-tabs/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
        .child(button("close-window", w.platform === "windows" ? svg("mods/my-tabs/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), () => run("window.close"))));
  }
}
