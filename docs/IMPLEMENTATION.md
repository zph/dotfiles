# Implementation notes

## LLM quota nudge

Run `~/bin/llm-quota-nudge all` to nudge all three providers once per scheduled invocation.
The script uses Bun (`brew install bun`). With a minimal scheduler PATH, invoke it as
`/opt/homebrew/bin/bun run ~/bin/llm-quota-nudge all`.
For a single provider, pass `claude`, `codex`, or `agy` with an optional model override.
Each nudge uses the selected CLI's current login and sends one short headless prompt.
The `all` command attempts every provider in order and returns the first failure status.
Defaults are Haiku, GPT-6 Luna at low effort, and Gemini 4 Hydrogen Low.
Run `make test-llm-quota-nudge` for the CLI checks (NUDGE-001..006).

## git update

`home/bin/git/executable_git-update` builds `home/bin/bins/git-update` (Go, stdlib, one file) into
`${XDG_CACHE_HOME:-~/.cache}/git-update/` and runs it in the caller's directory.
Spec GITUPDATE-001..018 is in the header of `tests/git-update_test.ts`; run `make test-git-update`.

- Order: preflight, `fetch --prune origin`, pull, fast-forward local default, offer rebase.
- An existing upstream is never rewritten; the master/main alias symrefs are no longer created
  (ones created earlier are left in place and never written through).
- An upstream on another named remote is fetched (`--prune`) first; an unborn branch stops after the origin fetch.
- `git metadata get` creates `.com.xargs.io/env` in the repository (accepted).
- Use `git update -h`: git itself handles `git update --help` by looking for a man page.
