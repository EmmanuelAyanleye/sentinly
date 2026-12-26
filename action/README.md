# Sentinly GitHub Action

Runs `npx sentinly check` on every pull request, comments what changed in who can see and do what, and fails the job when anything did. Your workflow starts the app and its test database; the Action only checks the address you give it.

See [the example workflow](../docs/example-workflow.yml).

| Input | Default | What it is |
|---|---|---|
| `url` | | Where your workflow started the app, like `http://localhost:8000`. Must be local. Leave it out when `sentinly.yml` has `start` (what `npx sentinly` writes): Sentinly starts its own copy |
| `config` | `sentinly.yml` | The config file, relative to `working-directory` |
| `working-directory` | `.` | The folder `sentinly.yml` and `sentinly/` are in |
| `version` | `latest` | The Sentinly version to run from npm |
| `command` | | How to run Sentinly instead, like `node dist/cli.js` |
| `comment` | `true` | Comment the changes on the pull request |
| `github-token` | `github.token` | Needs `pull-requests: write` |

Outputs: `exit-code` (0 no changes, 1 changes, 2 couldn't run) and `changes` (how many).

There's one comment per pull request, updated on each run. With no changes and no earlier comment, it stays quiet. From a fork, where the token can't write, the check still runs and fails as usual, with a warning instead of a comment.

The job needs `${...}` values the config reads, like the test super admin, as environment variables: pass them from your repository's secrets.
