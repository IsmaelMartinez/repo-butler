// Repo Butler portfolio panel for the Herdr app. Reads `node scripts/herdr.js
// json` from the repo-butler checkout (the same answers the MCP tools give),
// opens a space per repo on click, and every 30 minutes runs `watch --once`,
// which only notifies after a read-only Claude run has suggested a next step.
import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec, spaces, panes, theme, run, notify, home, checking, nextCommand, window, appHome } from "herdr";
import { CHECKOUT } from "./checkout.js";

const SITE_URL = "https://ismaelmartinez.github.io/repo-butler/";
const REFRESH_MS = 5 * 60 * 1000;
const WATCH_MS = 30 * 60 * 1000;
const PRIVATE_MS = 30 * 60 * 1000; // read live from GitHub, about 12 calls a repo
const GOLD_TAB = "gold";
const OPENING_MS = 10 * 1000;
const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;
// The app starts outside an interactive shell, so mise's node is not on PATH:
// run through sh with the shims dir first.
const PATH_PREFIX = 'PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:$PATH"';
// Runs a scripts/herdr.js command from the repo-butler checkout, or, while that
// checkout is on a branch without the script, from the herdr worktree.
const butler = (dir, args, options) => exec("sh", ["-c",
  `cd "$1" && test -f scripts/herdr.js || cd "$HOME/.herdr/worktrees/repo-butler-herdr"; ${PATH_PREFIX} exec node scripts/herdr.js ${args}`, "sh", dir], options);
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
    this.dir = CHECKOUT ?? `${home()}/projects/repo-butler`;
    this.projects = this.dir.slice(0, this.dir.lastIndexOf("/")); // the other checkouts sit beside it
    this.data = null;
    this.error = null;
    this.watching = false;
    this.lastWatch = null;
    this.refreshing = false;
    this.updated = null;
    this.privateRepos = null; // in memory only: never written anywhere
    this.privateError = null;
    this.readingPrivate = false;
    this.opening = new Map(); // repo -> until when a second "Go gold" click is ignored
    if (checking()) return;
    this.refresh(cx);
    this.refreshPrivate(cx);
    cx.timer.every(PRIVATE_MS, (cx) => { if (window()?.visible !== false) this.refreshPrivate(cx); });
    cx.timer.every(REFRESH_MS, (cx) => { if (window()?.visible !== false) this.refresh(cx); });
    cx.timer.every(WATCH_MS, (cx) => this.watch(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "briefing") this.briefing();
        if (c === "refresh") { this.refresh(cx); this.refreshPrivate(cx); }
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

  // Private repos come from their own command, straight from GitHub with the
  // owner's token. A failed read keeps the last list and says so.
  refreshPrivate(cx) {
    if (this.readingPrivate) return;
    this.readingPrivate = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await butler(this.dir, "private", { timeout: 120000 });
        if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").pop() || `exit ${r.code}`);
        this.privateRepos = JSON.parse(r.stdout).repos;
        this.privateError = null;
      } catch (e) {
        this.privateError = String(e.message || e);
      }
      this.readingPrivate = false;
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
    else run("space.new", { name, folder: `${this.projects}/${name}` });
  }

  showGold(name) {
    const space = spaces().find((s) => s.name === name);
    const tab = space?.tabs.find((t) => t.name === GOLD_TAB);
    if (!tab) return false;
    run("space.select", { id: space.id });
    run("tab.select", { id: tab.id });
    return true;
  }

  // Opens Claude on /repo-butler-gold in a "gold" tab of the repo's own space,
  // or shows that tab if it is already open, so a second click starts nothing.
  // run() does not say when the tab exists, so clicks in between are ignored.
  async goGold(name) {
    if (!REPO_NAME.test(name) || this.showGold(name)) return;
    if ((this.opening.get(name) ?? 0) > Date.now()) return;
    this.opening.set(name, Date.now() + OPENING_MS);
    const checkout = `${this.projects}/${name}`;
    const has = await exec("test", ["-d", checkout]).catch(() => ({ code: 1 }));
    const folder = has.code === 0 ? checkout : this.projects;
    const argv = ["sh", "-c", `${PATH_PREFIX}; export PATH; exec claude "$1"`, "sh", `/repo-butler-gold ${name}`];
    if (this.showGold(name)) return;
    const space = spaces().find((s) => s.name === name);
    if (space) {
      run("space.select", { id: space.id });
      run("tab.new", { space: space.id, name: GOLD_TAB, folder, argv });
    } else run("space.new", { name, folder, tab: GOLD_TAB, argv });
  }

  briefing() {
    splitBelow("portfolio", this.dir, ["claude", "/repo-butler"]);
  }

  // Shows the site in the butler-site panel: its tab if one is open, else a new
  // tab in this space. Without that panel installed, opens the browser.
  website(cx) {
    const open = panes().find((p) => p.mod === "butler-site");
    if (open) return run("tab.select", { id: open.tab });
    cx.spawn(async (cx) => {
      const has = await exec("test", ["-f", `${appHome()}/mods/butler-site/main.js`]).catch(() => ({ code: 1 }));
      if (has.code === 0) run("tab.new", { name: "site", mod: "butler-site" });
      else cx.open_url(this.data?.site || SITE_URL);
    });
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
          .child(button("site", "Website", (_e, cx) => this.website(cx)))
          .child(button("briefing", "Briefing", () => this.briefing()))
          .child(button("refresh", this.refreshing ? "Refreshing…" : "Refresh", (_e, cx) => { this.refresh(cx); this.refreshPrivate(cx); }))))
      .child(div().text_size(12).text_color(t.muted).child(d?.status ?? (this.error ? "" : "loading…")))
      .child(div().text_size(11).text_color(t.dim).child(this.refreshing ? "fetching the latest data…"
        : this.updated ? `updated ${this.updated.toTimeString().slice(0, 5)} · refreshes every 5 min` : ""))
      .when(Boolean(this.error), (el) => el.child(div().text_size(12).text_color(t.ansi1).child(this.error)));

    const repoRow = (r) => h_flex().id(`repo-${r.name}`).gap(8).py(3).px(4).rounded(4).items_center()
      .hover((s) => s.bg(t.hover)).on_click(() => this.openRepo(r.name)).tooltip(r.blockers?.length ? `${r.name} · blocking: ${r.blockers.join(", ")}` : `Open a space for ${r.name}`)
      .child(div().size(8).rounded(4).flex_none().bg(tierColor(t, r.tier)))
      .child(div().w(150).flex_none().truncate().text_color(r.private ? t.ansi4 : t.foreground).child(r.name))
      .child(div().flex_1().truncate().text_color(r.token === r.tier ? t.dim : t.muted).child(r.token))
      .when(Boolean(r.gold), (el) => el.child(div().id(`gold-${r.name}`).flex_none().px(6).rounded(4).border(1).border_color(t.ansi3)
        .text_size(11).text_color(t.ansi3).hover((s) => s.bg(t.raised)).tooltip(`Ask Claude to take ${r.name} to Gold`)
        .on_click((_e, cx) => { cx.stop_propagation(); this.goGold(r.name); }).child("Go gold")))
      .child(div().id(`report-${r.name}`).text_color(t.dim).hover((s) => s.text_color(t.accent))
        .tooltip(r.private ? "Open on GitHub" : "Open the report page").on_click((_e, cx) => { cx.stop_propagation(); cx.open_url(r.url); }).child("↗"));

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

    // A list the script could not read is null: say so, and never show it as zero.
    const notRead = (section) => (el) => el.child(div().text_size(11.5).text_color(t.ansi1).child(`could not read (${d.unread[section]})`));
    const tally = (list, section, label) => {
      const count = Array.isArray(list) ? list.length : list;
      if (count === null) return `${label}: could not read (${d.unread[section]})`;
      return `${count} ${label}${d.unread[section] ? ` (could not read all: ${d.unread[section]})` : ""}`;
    };

    // The private list has its own source, so it shows whether or not the public data loaded.
    const body = v_flex().id("root").size_full().bg(t.surface).text_size(12.5).p(12).overflow_y_scrollbar()
      .child(header)
      .when(Boolean(d), (el) => el.child(head(`Repos (${d.repos?.length ?? "?"})`)).when(Boolean(d.unread.repos), notRead("repos")).children((d.repos ?? []).map(repoRow)))
      .child(head(`Private (${this.privateRepos?.length ?? "…"}) · only shown here`))
      .children((this.privateRepos ?? []).map(repoRow))
      .when(Boolean(this.privateError), (el) => el.child(div().text_size(11.5).text_color(t.ansi1).child(`private repos not read: ${this.privateError}`)))
      .when(!this.privateRepos && !this.privateError, (el) => el.child(div().text_color(t.dim).child("reading from GitHub…")));
    if (!d) return body;

    return body
      .child(head(`Findings (${d.findings?.length ?? "?"})`))
      .when(Boolean(d.unread.findings), notRead("findings"))
      .when(d.findings?.length === 0 && !d.unread.findings, (el) => el.child(div().text_color(t.ansi2).child("none")))
      .children((d.findings ?? []).slice(0, 8).map(findingRow))
      .when(d.findings?.length > 8, (el) => el.child(div().text_color(t.dim).child(`… ${d.findings.length - 8} more`)))
      .child(head("Campaigns"))
      .when(Boolean(d.unread.campaigns), notRead("campaigns"))
      .children((d.campaigns ?? []).map(meter))
      .child(head("Governance"))
      .child(div().text_color(t.muted).child([tally(d.prs, "prs", "open governance PRs"), tally(d.stale, "stale", "stale Dependabot"), tally(d.watchlist, "watchlist", "on the watchlist")].join(" · ")))
      .child(div().pt(10).text_size(11).text_color(t.dim).child(`data ${d.data_age_hours ?? "?"}h old · ${watchLine}`));
  }
}
