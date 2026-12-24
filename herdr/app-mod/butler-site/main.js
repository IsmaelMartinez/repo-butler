// The Repo Butler website inside a Herdr pane. Mods cannot embed a web view, so
// shot.mjs takes a full-page picture with a headless Chromium and this panel
// shows it, scrollable, with the page's links laid over it: links within the
// site load in the pane, the rest open in the browser.
import { View, div, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec, theme, themes, settings, appHome, checking, nextCommand, readTextFile, window } from "herdr";

const HOME_URL = "https://ismaelmartinez.github.io/repo-butler/";
const REFRESH_MS = 30 * 60 * 1000;
// A picture this recent is shown as it is: the panel starts over whenever its tab
// is shown again, and should not start a browser each time.
const FRESH_MS = 10 * 60 * 1000;
// How often to look for a change between the app's light and dark look.
const SCHEME_MS = 2000;
const PATH_PREFIX = 'PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:$PATH"';
const MOD = "mods/butler-site";
// The site has a light and a dark look: ask for the one that matches the app's theme.
const scheme = () => (themes().find((t) => t.name === settings().theme)?.light === false ? "dark" : "light");
const prefix = (url, look) => `${appHome()}/${MOD}/shots/${slug(url)}-${look}`;
// Strip paths as image() wants them: relative to the app's folder.
const adopt = (page) => ({ ...page, at: new Date(page.at), tiles: page.tiles.map((t) => ({ ...t, path: t.file.slice(appHome().length + 1) })) });
const slug = (url) => url.replace(/^https?:\/\//, "").replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").slice(0, 80) || "page";

export default class ButlerSite extends View {
  init(props, cx) {
    this.url = props?.url || HOME_URL;
    this.back = [];
    this.page = null;
    this.error = null;
    this.loading = false;
    this.checked = false;
    this.width = 0;
    this.scheme = null;
    if (checking()) return;
    this.scheme = scheme();
    this.cached(cx);
    cx.timer.every(REFRESH_MS, (cx) => { if (window()?.visible !== false) this.load(cx); });
    cx.timer.every(SCHEME_MS, (cx) => {
      if (scheme() === this.scheme) return;
      this.scheme = scheme();
      this.error = null;
      this.cached(cx);
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "reload") this.load(cx);
        cx.notify();
      }
    });
  }

  // Whether the picture is of this page in this look. One in the other look stays up
  // until its replacement is ready.
  current() {
    return this.page?.url === this.url && this.page.scheme === this.scheme;
  }

  // Shows the last picture of this page straight away, and takes a new one only
  // if that one is missing or old.
  cached(cx) {
    const { url, scheme: look } = this;
    this.checked = false;
    cx.spawn(async (cx) => {
      const text = await readTextFile(`${prefix(url, look)}.json`).catch(() => null);
      if (url !== this.url || look !== this.scheme) return;
      if (text && !this.current()) {
        try { this.page = adopt(JSON.parse(text)); } catch { /* take a new one */ }
      }
      this.checked = true;
      this.start(cx);
      cx.notify();
    });
  }

  // Waits for both the pane's width and the look at the saved picture.
  start(cx) {
    if (!this.checked || !this.width) return;
    if (!this.current() || Date.now() - this.page.at.getTime() > FRESH_MS) this.load(cx);
  }

  // Pictures are taken at the pane's width, so the page lays out for this pane.
  load(cx) {
    if (this.loading || !this.width) return;
    this.loading = true;
    cx.notify();
    const { url, scheme: look } = this;
    const width = Math.max(480, Math.min(1600, Math.round(this.width)));
    cx.spawn(async (cx) => {
      try {
        const r = await exec("sh", ["-c", `${PATH_PREFIX} exec node "$1" "$2" "$3" "$4" "$5"`, "sh",
          `${appHome()}/${MOD}/shot.mjs`, url, prefix(url, look), String(width), look], { timeout: 60000 });
        if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").pop() || `exit ${r.code}`);
        const page = adopt(JSON.parse(r.stdout));
        if (url === this.url && look === this.scheme) { this.page = page; this.error = null; }
      } catch (e) {
        if (url === this.url && look === this.scheme) this.error = String(e.message || e);
      }
      this.loading = false;
      if (url !== this.url || look !== this.scheme) this.start(cx);
      cx.notify();
    });
  }

  go(url, cx) {
    if (url === this.url) return;
    this.back.push(this.url);
    this.show(url, cx);
  }

  show(url, cx) {
    this.url = url;
    this.error = null;
    this.cached(cx);
    cx.notify();
  }

  follow(link, cx) {
    const target = link.href.split("#")[0];
    if (target.startsWith(HOME_URL)) {
      if (target !== this.url) this.go(target, cx);
    } else exec("xdg-open", [link.href]);
  }

  render() {
    const t = theme();
    const p = this.page?.url === this.url ? this.page : null;
    const button = (id, label, onClick, on = true) => div().id(id).px(8).py(3).rounded(5).border(1).border_color(t.border)
      .text_size(11.5).text_color(on ? t.muted : t.dim).when(on, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(onClick))
      .child(label);

    const bar = h_flex().flex_none().gap(6).px(10).py(6).items_center().border_b(1).border_color(t.border)
      .child(button("back", "←", (_e, cx) => this.show(this.back.pop(), cx), this.back.length > 0))
      .child(button("home", "Home", (_e, cx) => this.go(HOME_URL, cx), this.url !== HOME_URL))
      .child(button("reload", this.loading ? "Loading…" : "Reload", (_e, cx) => this.load(cx)))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim)
        .child(this.error ? "" : `${this.url.replace(/^https?:\/\//, "")}${p ? ` · ${p.at.toTimeString().slice(0, 5)}` : ""}`))
      .child(button("open", "Open in browser ↗", () => exec("xdg-open", [this.url])));

    const root = v_flex().id("root").size_full().bg(t.surface)
      .on_size_change((size, cx) => {
        const first = !this.width;
        // Reported in window pixels; everything here is laid out in logical ones.
        this.width = size.width / (Number(settings().zoom) || 1);
        if (first) this.start(cx);
        cx.notify();
      })
      .child(bar)
      .when(Boolean(this.error), (el) => el.child(div().p(12).text_size(12).text_color(t.ansi1).child(`Could not load the page: ${this.error}`)));

    if (!p) return root.child(div().p(12).text_size(12).text_color(t.muted).child(this.error ? "" : "taking a picture of the page…"));

    // The page is scaled to the pane; Reload takes a new picture at the new width. A
    // table wider than the page makes the picture wider too: scroll sideways for it.
    const k = this.width ? this.width / (p.layout ?? p.width) : 1;
    const sheet = div().relative().flex_none().w(Math.round(p.width * k)).h(Math.round(p.height * k))
      .children(p.tiles.map((tile) => image(tile.path).absolute().left(0).top(Math.round(tile.y * k))
        .w(Math.round(p.width * k)).h(Math.ceil(tile.h * k))))
      .children(p.links.map((l, i) => div().id(`link-${i}`).absolute().left(Math.round(l.x * k)).top(Math.round(l.y * k))
        .w(Math.ceil(l.w * k)).h(Math.ceil(l.h * k)).rounded(3).cursor_pointer()
        .hover((s) => s.bg(t.hover)).tooltip(l.href).on_click((_e, cx) => this.follow(l, cx))));

    // Its own id for each page, so a link opens at the top and not where the last page was.
    return root.child(div().id(`page-${slug(this.url)}`).flex_1().min_h(0).overflow_scrollbar().child(sheet));
  }
}
