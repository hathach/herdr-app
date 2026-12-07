// The title bar of a detached side panel's own window (my-tabs' companion.sh starts it): the panel's name, its text size,
// Dock and the window buttons; drag it to move the window. The window follows the main window's focused space, tab and pane.
import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { props, theme, shared, setShared, run, exec, focused, window, readTextFile, watchFolder, setWindowTitle, nextCommand, checking } from "herdr";
import { PANELS, focusFile, findRequest } from "./panel-window.js";
import { baseKey, baseSize } from "./part-math.js";

const stop = (_e, cx) => cx.stop_propagation();

export default class PanelWindow extends View {
  init(_props, cx) {
    const { panel, main } = props() ?? {};
    if (!panel || !main || checking()) return;
    setWindowTitle(`${PANELS[panel]?.[0] ?? panel} · Herdr`);
    cx.spawn(async () => { for (;;) { await this.follow(); await watchFolder(`${main}/companion/focus`); } });
    // The find key (keys.json's layout:my-panel) or the main window's, while this window shows the panel.
    cx.spawn(async () => { for (;;) if (await nextCommand() === "find") this.find(); });
  }

  async follow() {
    const { main } = props(), text = await readTextFile(focusFile(main)).catch(() => null);
    if (!text || text === this.followed) return;
    this.followed = text;
    let want;
    try { want = JSON.parse(text); } catch { return; }
    const f = focused();
    try {
      if (want.space && want.space !== f?.space) run("space.select", { id: want.space });
      if (want.tab && want.tab !== f?.tab) run("tab.select", { id: want.tab });
      if (want.pane && want.pane !== f?.pane) run("pane.focus", { pane: want.pane });
    } catch (e) { console.log("follow:", e?.message ?? e); }
  }

  find() {
    const f = focused();
    setShared("panel.find", findRequest(props().panel, f?.space ?? null, f?.tab ?? null));
  }

  // The main window docks the panel and closes this window.
  dock() {
    const { panel, main } = props();
    exec("sh", [`${main}/mods/my-tabs/companion.sh`, "dock", main, panel], { timeout: 15000 })
      .then((r) => { if (r.code !== 0) console.log("dock:", r.stderr || r.stdout); }, (e) => console.log("dock:", e?.message ?? e));
  }

  button(id, label, tip, action, t) {
    return div().id(id).size(24).flex().flex_none().items_center().justify_center().rounded(6).text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_mouse_down("left", stop).on_click(action).tooltip(tip).child(label);
  }

  render() {
    const t = theme(), panel = props()?.panel, w = window();
    const [label, icon] = PANELS[panel] ?? ["Panel", null], textKey = baseKey(panel), size = baseSize(shared(textKey));
    const textStep = (id, text, by) => this.button(id, text, `${label} text ${size}px · parts keep their own offsets`, () => {
      const next = baseSize(size + by);
      if (next !== size) setShared(textKey, next);
    }, t).w(22).text_size(12);
    return h_flex().size_full().px(4).gap(3).items_center().text_size(12.5).text_color(t.muted)
      .when(Boolean(icon), (el) => el.child(svg(icon).size(14).flex_none()))
      .child(div().ml(4).flex_1().min_w(0).truncate().text_color(t.foreground).child(label))
      .child(textStep("text-smaller", "A−", -1)).child(textStep("text-larger", "A+", 1))
      .child(this.button("dock", svg("mods/my-changes/panel-right.svg").size(14), "Dock in the main window's side panel", () => this.dock(), t))
      .when(w?.buttons, (el) => el.child(div().w(6))
        .child(this.button("minimize", "−", "Minimize", () => run("window.minimize"), t))
        .child(this.button("maximize", "□", w.maximized ? "Restore" : "Maximize", () => run("window.maximize"), t))
        .child(this.button("close-window", svg("mods/pane/close.svg").size(13), "Close", () => run("window.close"), t)));
  }
}
