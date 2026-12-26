# Home Assistant integration activity

**<https://farmio.github.io/ha-integration-activity/>** – updated every night

A report on how much each integration in `home-assistant/core` changed between the
monthly releases (since 2020.12) or, optionally, patch releases, measured in commits or changed lines (LOC).

## Run it locally

### Create / update the data

The data is not part of this repository, so create it first. This only needs
Python ≥ 3.9 and git:

```bash
python3 update_data.py
```

This clones `home-assistant/core` once (several hundred MB) to `.cache/core.git` and updates that
clone on later runs. If you already have a full core clone, use it instead:

```bash
python3 update_data.py --repo path/to/core --fetch
```

`--fetch` first gets new release tags and the current `dev` from GitHub into that clone. `dev`
is stored in its own ref (`refs/ha-integration-activity/dev`); branches and the working tree
stay untouched. Without `--fetch` the clone is only read.

The result is `web/data.json`. Processed releases are kept in `.cache/ranges/`, so an update
only processes new releases.

### View

```bash
python3 -m http.server 8321 --bind 127.0.0.1 --directory web
```

Then open <http://localhost:8321>. The current selection is stored in the URL, so you can
bookmark it.

## Publishing

The workflow in `.github/workflows/pages.yml` builds the data every night and publishes `web/` to
GitHub Pages. It can also be started by hand in the Actions tab. GitHub pauses scheduled
workflows after 60 days without activity in the repository; they can be re-enabled there.

## What is counted

- **Range "From → To"**: everything added after the start release, up to and including the
  end release. Changes from patch releases (e.g. 2026.11.2) count towards the next monthly
  release.
- **Patch releases**: this option makes every patch release its own step. Otherwise
  patches of the latest monthly release count towards the unreleased step after it.
- **Unreleased changes**: the last step is the current `dev` ("To dev" compares it with the
  latest release). While a beta of the next release exists, the newest one is a step before it.
- **Backports** exist twice in the history (dev + patch release). They are matched by PR
  number and counted once, in the first release that contains them.
- **Bulk commits** that change more than 10 integrations at once are hidden by default. You
  can change this in the UI.
- **LOC** = added + deleted lines of all files in `homeassistant/components/<domain>/`,
  except `translations/`. "Include tests" adds `tests/components/<domain>/`; snapshots and
  fixtures are left out of the line counts.
- **Renamed files** only count with the lines that changed along the way. Pure renames
  without content changes do not count at all, not even as a commit. Git detects a rename
  from 50% identical content; below that it is treated as deleted + new.
- Renamed integrations show up as one removed and one new integration.
- There was no 2022.1, so 2022.2 covers two months.
- Virtual integrations (references without code) are not included.

## License

[MIT](LICENSE)
