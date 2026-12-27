# Checking the architecture in CI

`harpoon check` reads the design in `.harpoon/` and reports what is wrong with it. No AI, no network, and it changes
nothing. `fail-on` decides what fails a pull request:

| What the pull request adds | Counts as |
|---|---|
| A broken rule (Project settings → Rules & guidelines) | what you set for the rule |
| Another problem of the kind the app lists | error, warning or note, as in the app |
| Code the diagram links to is moved or deleted | warning |
| A flow over its latency target (modelled at normal load) | warning |
| A threat nobody has decided on (with `--threats`) | error, warning or note, by how serious it is |

With `fail-on: error` (the default) warnings are only reported; use `fail-on: warn` to fail on them too.

## GitHub Actions

```yaml
name: Architecture
on: pull_request
permissions:
  contents: read
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0        # the check needs the point where the branch left main
      - uses: danielmcleod/harpoon@main
        with:
          fail-on: error        # or warn, or none to only report
```

Problems show up as annotations on `.harpoon/project.json`, and the job summary has the full list and what the change
touches. Only problems the branch adds can fail it; older ones are counted, not blamed on it. To be safe against
changes in Harpoon itself, replace `@main` with a commit hash.

## Anywhere else

With Node 24.15 or later and a clone of this repository (`pnpm install` once):

```bash
node path/to/harpoon/src/cli/harpoon.ts check path/to/project --base origin/main
node path/to/harpoon/src/cli/harpoon.ts impact path/to/project --base origin/main --format markdown
```

| Option | What it does |
|---|---|
| `--base <ref>` | Compare with a branch or commit. Without it, every problem counts. |
| `--fail-on error\|warn\|none` | What makes the check fail (default `error`). |
| `--threats` | Include open threats. |
| `--notes`, `--all` | List notes too; list problems the base already had. |
| `--format text\|markdown\|json\|github` | How to print it. |
| `--summary <file>` | Also append the Markdown report to a file. |
| `--repo <id>` | `impact`: read the changes from a linked repository. |
| `--repo-path <id>=<folder>` | Where a linked repository is cloned here. |

Exit codes: `0` passed, `1` failed, `2` could not run.

## The design in one repository, the code in another

Check out both, and tell Harpoon which linked repository the changed code is:

```bash
node harpoon/src/cli/harpoon.ts impact architecture --repo payments --repo-path payments=. --base origin/main
```

Links into repositories that are not checked out are reported as not checked, never as broken.
