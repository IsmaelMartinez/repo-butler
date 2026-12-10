# Herdr cockpit

[herdr](https://herdr.dev) is a terminal workspace manager for coding agents. Repo Butler can turn a herdr session into a portfolio cockpit: one **portfolio** space with the health matrix, governance and monitor panes, and one space per live repo whose sidebar row carries its health.

Everything is read from the same `callTool` answers the MCP server gives (the `repo-butler-data` branch), so the cockpit never disagrees with a briefing.

## Pieces

| Piece | What it does |
|---|---|
| `config/herdr.json` | The layout: the home space's tabs and panes, and the tabs every repo space gets. Repos come **from the portfolio**, so archived, forked and test repos drop out on their own; `exclude` removes others. Checkouts are templated from `${PROJECTS_DIR}` (default `~/projects`), and the file must not name a machine path. |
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
  { type = "command", command = "node ~/projects/repo-butler/scripts/herdr.js status --short", interval_seconds = 300, timeout_seconds = 5 },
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

`watch` remembers the alert-worthy state between polls (tier per repo, critical/high counts, high-priority governance findings). The first poll only records a baseline. When something new appears, such as a tier drop, more high findings or a new high-priority finding, it runs `claude -p` **read-only** on that alert, limited by `--allowedTools` to repo-butler MCP reads and `gh … view/list`. Only then does it raise a herdr notification whose title is the suggested next step and whose body is the summary and confidence. If the analysis fails or times out after 10 minutes, the notification says so. Alerts are analysed one at a time. `--no-analyse` skips the agent.

Sidebar tokens expire after 6 hours (`--ttl-ms`), so a stopped daemon leaves the sidebar blank instead of showing stale health.
