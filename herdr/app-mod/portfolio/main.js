// Repo Butler portfolio panel for the Herdr app. Reads `node scripts/herdr.js
// json` from the repo-butler checkout (the same answers the MCP tools give),
// opens a space per repo on click, and every 30 minutes runs `watch --once`,
// which only notifies after a read-only Claude run has suggested a next step.
import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec, spaces, panes, theme, run, notify, home, checking, nextCommand, window } from "herdr";

const SITE_URL = "https://ismaelmartinez.github.io/repo-butler/";
const REFRESH_MS = 5 * 60 * 1000;
const WATCH_MS = 30 * 60 * 1000;
// The app starts outside an interactive shell, so mise's node is not on PATH:
// run through sh with the shims dir first.
const PATH_PREFIX = 'PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:$PATH"';
// Runs a scripts/herdr.js command from the repo-butler checkout, or, while that
// checkout is on a branch without the script, from the herdr worktree.
const butler = (dir, args, options) => exec("sh", ["-c",
  `cd "${dir}" && test -f scripts/herdr.js || cd "$HOME/.herdr/worktrees/repo-butler-herdr"; ${PATH_PREFIX} exec node scripts/herdr.js ${args}`], options);
// Opens a terminal as a split under this panel, in the panel's own space and tab,
// rather than in a background tab. Falls back to a new tab if the pane is gone.
function splitBelow(mod, folder, argv) {
  const mine = panes().filter((p) => p.mod === mod);
  const me = mine.find((p) => p.focused) || mine[0];
  const inFolder = ["sh", "-c", `${PATH_PREFIX}; export PATH; cd "$1" && shift && exec "$@"`, "sh", folder, ...argv];
  if (me) run("pane.split", { pane: me.pane, direction: "down", argv: inFolder });
  else run("tab.new", { folder, argv });
}
const tierColor = (t, tier) => (tier === "gold" ? t.ansi3 : tier === "silver" ? t.muted : tier === "bronze" ? t.ansi5 : t.ansi1);

export default class Portfolio extends View {
  init(_props, cx) {
    this.dir = `${home()}/projects/repo-butler`;
    this.data = null;
    this.error = null;
    this.watching = false;
    this.lastWatch = null;
    this.refreshing = false;
    this.updated = null;
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(REFRESH_MS, (cx) => { if (window()?.visible !== false) this.refresh(cx); });
    cx.timer.every(WATCH_MS, (cx) => this.watch(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "briefing") this.briefing();
        if (c === "refresh") this.refresh(cx);
        cx.notify();
      }
    });
  }

  // Fetches the repo-butler-data branch first: without it the panel only re-reads
  // whatever the last fetch brought, and looks frozen.
  refresh(cx) {
    if (this.refreshing) return;
    this.refreshing = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await butler(this.dir, "json --fetch", { timeout: 120000 });
        if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").pop() || `exit ${r.code}`);
        this.data = JSON.parse(r.stdout);
        this.error = null;
        this.updated = new Date();
      } catch (e) {
        this.error = String(e.message || e);
      }
      this.refreshing = false;
      cx.notify();
    });
  }

  watch(cx) {
    if (this.watching) return;
    this.watching = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await butler(this.dir, "watch --once --json --fetch", { timeout: 600000 });
        const out = JSON.parse(r.stdout || "{}");
        // A failed run is not a check: don't record it as one.
        if (r.code !== 0) throw new Error(out.error || r.stderr.trim().split("\n").pop() || `exit ${r.code}`);
        for (const n of out.notes || []) {
          const space = spaces().find((s) => s.name === n.repo);
          notify({ title: n.title, body: n.body, level: n.analysed ? "info" : "warning", timeout: 0,
            action: space ? { name: "space.select", args: { id: space.id } } : undefined });
        }
        this.lastWatch = new Date();
      } catch (e) {
        this.error = `watch: ${String(e.message || e)}`;
      }
      this.watching = false;
      this.refresh(cx);
    });
  }

  openRepo(name) {
    const space = spaces().find((s) => s.name === name);
    if (space) run("space.select", { id: space.id });
    else run("space.new", { name, folder: `${home()}/projects/${name}` });
  }

  briefing() {
    splitBelow("portfolio", this.dir, ["claude", "/repo-butler"]);
  }

  render() {
    const t = theme();
    const d = this.data;
    const head = (text) => div().pt(10).pb(4).text_size(11.5).font_semibold().text_color(t.muted).child(text);
    const button = (id, label, onClick) => div().id(id).px(8).py(3).rounded(5).border(1).border_color(t.border)
      .text_size(11.5).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(onClick).child(label);

    const header = v_flex().gap(4)
      .child(h_flex().items_center().justify_between()
        .child(div().text_size(14).font_semibold().text_color(t.foreground).child(`Portfolio ${d?.week ?? ""}`))
        .child(h_flex().gap(6)
          .child(button("site", "Website", () => exec("xdg-open", [d?.site || SITE_URL])))
          .child(button("briefing", "Briefing", () => this.briefing()))
          .child(button("refresh", this.refreshing ? "Refreshing…" : "Refresh", (_e, cx) => this.refresh(cx)))))
      .child(div().text_size(12).text_color(t.muted).child(d?.status ?? (this.error ? "" : "loading…")))
      .child(div().text_size(11).text_color(t.dim).child(this.refreshing ? "fetching the latest data…"
        : this.updated ? `updated ${this.updated.toTimeString().slice(0, 5)} · refreshes every 5 min` : ""))
      .when(Boolean(this.error), (el) => el.child(div().text_size(12).text_color(t.ansi1).child(this.error)));

    if (!d) return v_flex().id("root").size_full().bg(t.surface).p(12).child(header);

    const repoRow = (r) => h_flex().id(`repo-${r.name}`).gap(8).py(3).px(4).rounded(4).items_center()
      .hover((s) => s.bg(t.hover)).on_click(() => this.openRepo(r.name)).tooltip(`Open a space for ${r.name}`)
      .child(div().size(8).rounded(4).flex_none().bg(tierColor(t, r.tier)))
      .child(div().w(150).flex_none().truncate().text_color(t.foreground).child(r.name))
      .child(div().flex_1().truncate().text_color(r.token === r.tier ? t.dim : t.muted).child(r.token))
      .child(div().id(`report-${r.name}`).text_color(t.dim).hover((s) => s.text_color(t.accent))
        .tooltip("Open the report page").on_click((_e, cx) => { cx.stop_propagation(); exec("xdg-open", [r.url]); }).child("↗"));

    const findingRow = (f, i) => h_flex().id(`f-${i}`).gap(8).py(2).items_start()
      .child(div().pt(5).flex_none().child(div().size(6).rounded(3).bg(f.priority === "high" ? t.ansi1 : f.priority === "medium" ? t.ansi3 : t.dim)))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_color(t.foreground).child(`${f.repo} · ${f.type}`))
        .child(div().truncate().text_size(11.5).text_color(t.dim).child(f.why)));

    const meter = (c, i) => {
      const share = c.total ? c.compliant / c.total : 0;
      return h_flex().id(`c-${i}`).gap(8).py(2).items_center().tooltip(c.missing.length ? `missing: ${c.missing.join(", ")}` : "all compliant")
        .child(div().w(120).flex_none().truncate().text_color(t.muted).child(c.name))
        .child(div().w(160).flex_none().h(6).rounded(3).bg(t.raised).child(div().h(6).rounded(3).w(Math.round(share * 160)).bg(share === 1 ? t.ansi2 : t.accent)))
        .child(div().w(40).flex_none().text_color(t.muted).child(`${c.compliant}/${c.total}`))
        .child(div().flex_1().truncate().text_size(11.5).text_color(t.dim).child(c.missing.length ? `missing ${c.missing.slice(0, 3).join(", ")}${c.missing.length > 3 ? ", …" : ""}` : ""));
    };

    const watchLine = this.watching ? "looking at new alerts…"
      : this.lastWatch ? `alerts checked ${this.lastWatch.toLocaleTimeString()}` : "alerts checked every 30 min";

    return v_flex().id("root").size_full().bg(t.surface).text_size(12.5).p(12).overflow_y_scrollbar()
      .child(header)
      .child(head(`Repos (${d.repos.length})`))
      .children(d.repos.map(repoRow))
      .child(head(`Findings (${d.findings.length})`))
      .when(d.findings.length === 0, (el) => el.child(div().text_color(t.ansi2).child("none")))
      .children(d.findings.slice(0, 8).map(findingRow))
      .when(d.findings.length > 8, (el) => el.child(div().text_color(t.dim).child(`… ${d.findings.length - 8} more`)))
      .child(head("Campaigns"))
      .children(d.campaigns.map(meter))
      .child(head("Governance"))
      .child(div().text_color(t.muted).child(`${d.prs.length} open governance PRs · ${d.stale.length} stale Dependabot · ${d.watchlist} on the watchlist`))
      .child(div().pt(10).text_size(11).text_color(t.dim).child(`data ${d.data_age_hours ?? "?"}h old · ${watchLine}`));
  }
}
