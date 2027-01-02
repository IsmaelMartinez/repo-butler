# Herdr cockpit

[herdr](https://herdr.dev) is a terminal workspace manager for coding agents. Repo Butler can turn a herdr session into a portfolio cockpit: one **portfolio** space with the health matrix, governance and monitor panes, and one space per live repo whose sidebar row carries its health.

Everything is read from the same `callTool` answers the MCP server gives (the `repo-butler-data` branch), so the cockpit never disagrees with a briefing.

## Pieces

| Piece | What it does |
|---|---|
| `config/herdr.json` | The layout: the home space's tabs and panes, and the tabs every repo space gets. Repos come **from the portfolio**, so archived, forked and test repos drop out on their own; `exclude` removes others. Checkouts are templated from `${PROJECTS_DIR}` (default: the folder holding this checkout), and the file must not name a machine path. |
| `scripts/herdr.js` | The panes (`matrix`, `gaps`, `governance`, `monitor`, `repo <name>`, each with `--every SECONDS`), `status [--short]` for the tab bar, `tokens` for the sidebar, `up` to build the layout, `watch` for alerts, `check` to validate the config. |
| `src/herdr.js` | Pure rendering, config validation, layout planning and alert diffing (tested in `src/herdr.test.js`). |
| `herdr/herdr-plugin.toml` | A herdr plugin: a startup `watch` daemon, actions to build the cockpit and refresh tokens, and a matrix popup. |

## Set up

```bash
herdr plugin link ~/projects/repo-butler/herdr     # once
node scripts/herdr.js up --dry-run                 # see what would be created
node scripts/herdr.js up                           # build it inside a running herdr
```

In `~/.config/herdr/config.toml`:

```toml
[ui.sidebar.spaces]
rows = [["state_icon", "workspace"], ["branch", "git_status"], ["$health"]]

[ui]
tab_bar_right = [
  { type = "command", command = "node ~/projects/repo-butler/scripts/herdr.js status --short", interval_seconds = 300, timeout_seconds = 15 },
  { type = "datetime", format = "%H:%M" },
]

[ui.toast]
delivery = "herdr"

[[keys.command]]
key = "prefix+alt+p"   # prefix+b is herdr's own sidebar toggle
type = "plugin_action"
command = "repo-butler.up"
```

`up` is idempotent: spaces are matched by label, so running it again only adds what is missing.

## Alerts are analysed before they reach you

`watch` remembers the alert-worthy state between polls (tier per repo, critical/high counts, high-priority governance findings). The first poll only records a baseline. When something new appears, such as a tier drop, more high findings or a new high-priority finding, it runs `claude -p` **read-only** on that alert, with `--allowedTools` naming repo-butler MCP reads and `gh … view/list` (how the run is confined is in [ADR-021](decisions/021-unattended-model-runs-in-herdr.md)). Only then does it raise a herdr notification whose title is the suggested next step and whose body is the summary and confidence. If the analysis fails or times out after 10 minutes, the notification says so. Alerts are analysed one at a time. If a notification cannot be shown, the note is kept and later polls retry the notification alone, logging each failure, and give up after 48 tries with the note in the log. A scanner that could not be read neither clears nor re-raises what was last known. `--no-analyse` skips the agent.

Sidebar tokens expire after 6 hours (`--ttl-ms`), so a stopped daemon leaves the sidebar blank instead of showing stale health.

## The Herdr desktop app

The Herdr desktop app (`herdr-app`, with `herdr-core` underneath) is a different program from the terminal herdr. It ignores `config.toml` and the plugin above. Instead it draws native panels called mods. `herdr/app-mod/portfolio/` is the portfolio panel:

- **Data:** it reads `node scripts/herdr.js json`, a single snapshot built from the same `callTool` answers, every 5 minutes. It runs it through `sh` with the mise shims on `PATH`, because the app does not start in an interactive shell.
- **Go gold:** a repo that is not Gold has a **Go gold** button, which opens Claude on `/repo-butler-gold <name>` in a `gold` tab of that repo's space (or shows the tab if it is already open). A repo whose only blocker is an unread scanner has no button. Hover a row to see what blocks it.
- **Private repos:** listed under the public ones with their names in blue. They come from `node scripts/herdr.js private`, which reads GitHub live with your own token every 30 minutes and on **Refresh**. The panel keeps them in memory only: they are never written to disk, the data branch or the website, and they stay out of the status line, sidebar tokens and alerts. The temporary private forks behind draft security advisories are left out. Their ↗ opens GitHub.
- **Repos:** each row shows the health token. Clicking a repo selects its space, or creates one at `<name>` beside the repo-butler checkout. The ↗ link opens the repo's report page.
- **Refresh:** every 5 minutes, or on **Refresh**, the panel fetches the `repo-butler-data` branch and re-reads it (`json --fetch`), and shows when it last updated.
- **Buttons:** **Website** shows the dashboards site in the `butler-site` panel (a `site` tab in the same space), or in the browser if that panel is not installed. **Briefing** opens Claude running `/repo-butler` as a split under the panel, in the same space.
- **Site panel (`butler-site`):** Herdr panels cannot embed a web page, so this one shows a full-page picture of the site taken with a headless Chromium (`shot.mjs`, needs `chromium` or Chrome on PATH, or Chrome in `/Applications` on macOS), with collapsed sections opened and in the app's light or dark look. Tables wider than the pane scroll sideways. Links within the site load in the pane; others, and **Open in browser**, open the browser. A picture is reused for 10 minutes; **Reload** takes a new one at the pane's current width.
- **Scripts:** the panel runs `scripts/herdr.js` from the checkout that `install.sh` was run from (so re-run it if you move the checkout), or from a worktree at `~/.herdr/worktrees/repo-butler-herdr` while that checkout is on a branch without the script.
- **Alerts:** every 30 minutes it runs `node scripts/herdr.js watch --once --json --fetch`. Each run analyses at most one alert, because the app caps `exec` at 10 minutes; any others wait for the next run. Only then does the panel post a notification led by the suggested next step.

Install or update with `herdr/app-mod/install.sh`. The app hot-reloads copied folders, not symlinks. Then open the panel from the palette (**Portfolio panel**) or as a tab: `herdr-app do tab.new --name portfolio --mod portfolio`.
