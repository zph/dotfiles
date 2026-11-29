// Blackbox tests for home/bin/git/executable_git-update (`git update`).
// Goal: `git update` never reports success after a failure and never changes repo config or refs the user did not ask for.
// Interface: `git update [-h|--help]`; exit 0 ok, 1 failure, 2 usage.
//
// EARS spec
// GITUPDATE-001: WHEN given -h or --help, git-update SHALL print usage, exit 0 and change nothing.
// GITUPDATE-002: WHEN given any other argument, git-update SHALL print usage on stderr, exit 2 and change nothing.
// GITUPDATE-003: IF not in a work tree, HEAD is detached, or a rebase, merge, cherry-pick or revert is in progress,
//   THEN git-update SHALL give a plain reason, exit 1 and change nothing.
// GITUPDATE-004: IF a fetch, pull or rebase fails, THEN git-update SHALL show git's output, exit non-zero and print
//   no success message (except GITUPDATE-011).
// GITUPDATE-005: IF a pull or rebase stops on a conflict, THEN git-update SHALL print how to continue or abort and exit 1.
// GITUPDATE-006: IF restoring the autostash conflicts (the stash count grew), THEN git-update SHALL mention both the
//   conflicted files and the stash entry and exit 1.
// GITUPDATE-007: An existing upstream SHALL never be changed and SHALL be pulled from. WHEN the configured upstream is
//   gone, git-update SHALL leave it unchanged and skip the pull, even IF origin/<branch> exists. WHEN the upstream is on
//   another named remote, git-update SHALL `git fetch --prune <remote>` before judging it.
// GITUPDATE-008: WHEN there is no upstream and origin/<branch> exists, git-update SHALL set it and pull. Only exit 1
//   from `git config branch.<b>.merge` means unset; other codes SHALL be errors.
// GITUPDATE-009: WHEN there is no usable upstream or origin/<branch>, git-update SHALL say the pull was skipped and
//   continue to the default-branch check. WHEN there are no commits yet, git-update SHALL say the pull was skipped,
//   change nothing beyond the origin fetch and exit 0.
// GITUPDATE-010: git-update SHALL run `git fetch --prune origin`, on the default branch too, and SHALL skip it IF
//   there is no origin.
// GITUPDATE-011: WHILE not on <default>, git-update SHALL fast-forward local <default> from origin/<default> and SHALL
//   never create it. IF git refuses, THEN git-update SHALL warn with git's reason and continue.
// GITUPDATE-012: <default> SHALL come from `git metadata get GIT_DEFAULT_BRANCH` (stdout only, only if origin/<v>
//   exists), then refs/remotes/origin/HEAD (only if its target exists), then exactly origin/main, then origin/master.
//   IF none, THEN git-update SHALL warn, skip the default-branch steps and exit 0.
// GITUPDATE-013: WHEN origin/<default> is an ancestor of HEAD, git-update SHALL report that no rebase is needed.
// GITUPDATE-014: Otherwise git-update SHALL say how many commits behind HEAD is and prompt. WHEN answered y or yes, it
//   SHALL rebase with `--autostash --rebase-merges`; else (including EOF) it SHALL leave HEAD, warn and exit 0.
// GITUPDATE-015: git-update SHALL never create, change or delete a master/main symref.
// GITUPDATE-016: WHEN there are no incoming commits, git-update SHALL say "Already up to date"; else it SHALL list them
//   (using the `pretty.update` format if set).
// GITUPDATE-017: IF stdout is not a tty or NO_COLOR is set, THEN git-update SHALL print no ANSI escapes.
// GITUPDATE-018: The wrapper SHALL work from any directory, pass args and exit status, and run git in the caller's directory.
//
// Every run uses throwaway repos, HOME, git config and binary cache; PATH starts with a stub `git-metadata`.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const WRAPPER = resolve(import.meta.dir, "../home/bin/git/executable_git-update");
const SPAWN_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = 90_000;
const WARMUP_TIMEOUT_MS = 180_000;
const EXIT_OK = 0;
const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;
const ANSI = "\x1b[";
const SUCCESS_TEXT = /already up to date|no rebase needed|complete|rebased onto/i;

// Captured before any HOME override, so the wrapper's `go build` stays fast.
function goEnv(name: string): string {
  const fromEnv = process.env[name];
  if (fromEnv) return fromEnv;
  const p = Bun.spawnSync(["go", "env", name], { timeout: SPAWN_TIMEOUT_MS });
  if (p.exitCode !== 0) throw new Error(`go env ${name}: ${p.stderr}`);
  return p.stdout.toString().trim();
}
const GOCACHE = goEnv("GOCACHE");
const GOMODCACHE = goEnv("GOMODCACHE");
const TOOL_PATH = [...new Set([dirname(Bun.which("go")!), dirname(Bun.which("git")!), "/usr/bin", "/bin"])].join(":");

let root: string; // per test
let shared: string; // binary cache, per file
let env: Record<string, string>;

function makeEnv(dir: string): Record<string, string> {
  return {
    PATH: `${join(dir, "stub")}:${TOOL_PATH}`,
    HOME: join(dir, "home"),
    XDG_CACHE_HOME: join(shared, "cache"),
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(dir, "gitconfig"),
    GOCACHE,
    GOMODCACHE,
    GOTOOLCHAIN: "local",
  };
}

const GITCONFIG = `[user]
\tname = Test
\temail = test@example.invalid
[init]
\tdefaultBranch = main
[remote "origin"]
\tfollowRemoteHEAD = never
`;

function stubMetadata(body: string) {
  const p = join(root, "stub", "git-metadata");
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
}

function setup(dir: string) {
  for (const d of ["stub", "home"]) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, "gitconfig"), GITCONFIG);
}

beforeAll(() => {
  shared = realpathSync(mkdtempSync(join(tmpdir(), "gitupdate-shared-")));
  setup(shared);
  // Warm the Go build cache once.
  Bun.spawnSync(["bash", WRAPPER, "--help"], { cwd: shared, env: makeEnv(shared), timeout: WARMUP_TIMEOUT_MS });
}, WARMUP_TIMEOUT_MS);

afterAll(() => rmSync(shared, { recursive: true, force: true }));

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "gitupdate-")));
  setup(root);
  env = makeEnv(root);
  stubMetadata("exit 1");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync(["git", ...args], { cwd, env, timeout: SPAWN_TIMEOUT_MS });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")} in ${cwd}: ${p.stderr}`);
  return p.stdout.toString().trim();
}

function gitRc(cwd: string, ...args: string[]): number {
  return Bun.spawnSync(["git", ...args], { cwd, env, timeout: SPAWN_TIMEOUT_MS }).exitCode;
}

async function update(cwd: string, args: string[] = [], opts: { stdin?: string; env?: Record<string, string>; script?: string } = {}) {
  const p = Bun.spawn(["bash", opts.script ?? WRAPPER, ...args], {
    cwd,
    env: { ...env, ...opts.env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    timeout: SPAWN_TIMEOUT_MS,
  });
  if (opts.stdin !== undefined) p.stdin.write(opts.stdin);
  p.stdin.end();
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, stdout, stderr, out: stdout + stderr };
}

function commit(repo: string, file: string, content: string, message = `change ${file}`): string {
  writeFileSync(join(repo, file), content);
  git(repo, "add", file);
  git(repo, "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

// origin (bare), `other` (someone else's clone) and `work` (the clone under test).
function fixture(defaultBranch = "main") {
  const origin = join(root, "origin.git");
  const other = join(root, "other");
  const work = join(root, "work");
  git(root, "init", "-q", "--bare", "-b", defaultBranch, origin);
  git(root, "clone", "-q", origin, other);
  git(other, "symbolic-ref", "HEAD", `refs/heads/${defaultBranch}`);
  commit(other, "file.txt", "base\n", "base");
  git(other, "push", "-q", "-u", "origin", defaultBranch);
  git(root, "clone", "-q", origin, work);
  return { origin, other, work };
}

function pushFromOther(other: string, branch: string, file: string, content: string, message?: string): string {
  git(other, "checkout", "-q", branch);
  const sha = commit(other, file, content, message);
  git(other, "push", "-q", "origin", branch);
  return sha;
}

const head = (repo: string, ref = "HEAD") => git(repo, "rev-parse", ref);
const snapshot = (repo: string) =>
  [git(repo, "for-each-ref"), git(repo, "config", "--list", "--local"), head(repo), git(repo, "rev-parse", "--abbrev-ref", "HEAD")].join("\n--\n");

const t = (name: string, fn: () => Promise<void>) => test(name, fn, TEST_TIMEOUT_MS);

describe("arguments", () => {
  for (const flag of ["-h", "--help"]) {
    t(`GITUPDATE-001: ${flag} prints usage, exits 0, changes nothing`, async () => {
      const { other, work } = fixture();
      pushFromOther(other, "main", "a.txt", "a\n");
      const before = snapshot(work);
      const r = await update(work, [flag]);
      expect(r.code).toBe(EXIT_OK);
      expect(r.stdout.toLowerCase()).toContain("usage");
      expect(snapshot(work)).toBe(before);
    });
  }

  for (const args of [["--bogus"], ["main"], ["--help", "x"]]) {
    t(`GITUPDATE-002: ${args.join(" ")} prints usage to stderr, exits 2, changes nothing`, async () => {
      const { other, work } = fixture();
      pushFromOther(other, "main", "a.txt", "a\n");
      const before = snapshot(work);
      const r = await update(work, args);
      expect(r.code).toBe(EXIT_USAGE);
      expect(r.stderr.toLowerCase()).toContain("usage");
      expect(r.stdout).toBe("");
      expect(snapshot(work)).toBe(before);
    });
  }
});

describe("preflight", () => {
  t("GITUPDATE-003: outside a work tree", async () => {
    const dir = join(root, "plain");
    mkdirSync(dir);
    const r = await update(dir, [], { env: { GIT_CEILING_DIRECTORIES: root } });
    expect(r.code).toBe(EXIT_FAILURE);
    expect(r.out).toContain("not inside a git work tree");
  });

  t("GITUPDATE-003: inside the .git directory", async () => {
    const { work } = fixture();
    const before = snapshot(work);
    const r = await update(join(work, ".git"));
    expect(r.code).toBe(EXIT_FAILURE);
    expect(r.out).toContain("not inside a git work tree");
    expect(snapshot(work)).toBe(before);
  });

  t("GITUPDATE-003: detached HEAD", async () => {
    const { work } = fixture();
    git(work, "checkout", "-q", "--detach");
    const before = snapshot(work);
    const r = await update(work);
    expect(r.code).toBe(EXIT_FAILURE);
    expect(r.out).toContain("detached");
    expect(snapshot(work)).toBe(before);
  });

  t("GITUPDATE-003: stopped rebase", async () => {
    const { work } = fixture();
    git(work, "checkout", "-q", "-b", "feat");
    commit(work, "file.txt", "feat\n");
    git(work, "checkout", "-q", "main");
    commit(work, "file.txt", "main\n");
    expect(gitRc(work, "rebase", "main", "feat")).not.toBe(0);
    const before = git(work, "for-each-ref");
    const r = await update(work);
    expect(r.code).toBe(EXIT_FAILURE);
    expect(r.out).toContain("rebase is in progress");
    expect(git(work, "for-each-ref")).toBe(before);
  });

  const markers: [string, string][] = [
    ["MERGE_HEAD", "merge is in progress"],
    ["CHERRY_PICK_HEAD", "cherry-pick"],
    ["REVERT_HEAD", "revert"],
    ["sequencer", "in progress"],
  ];
  for (const [marker, reason] of markers) {
    t(`GITUPDATE-003: ${marker} present`, async () => {
      const { other, work } = fixture();
      pushFromOther(other, "main", "a.txt", "a\n");
      const path = join(work, ".git", marker);
      if (marker === "sequencer") mkdirSync(path);
      else writeFileSync(path, `${head(work)}\n`);
      const before = snapshot(work);
      const r = await update(work);
      expect(r.code).toBe(EXIT_FAILURE);
      expect(r.out).toContain(reason);
      expect(snapshot(work)).toBe(before);
    });
  }
});

describe("failures", () => {
  t("GITUPDATE-004: failed fetch shows git output, exits non-zero, no success text", async () => {
    const { work } = fixture();
    git(work, "remote", "set-url", "origin", join(root, "missing.git"));
    const r = await update(work);
    expect(r.code).toBe(EXIT_FAILURE);
    expect(r.out).toContain("missing.git");
    expect(r.out).not.toMatch(SUCCESS_TEXT);
  });

  t("GITUPDATE-004: pull that git refuses", async () => {
    const { other, work } = fixture();
    pushFromOther(other, "main", "a.txt", "a\n");
    writeFileSync(join(work, "a.txt"), "untracked\n");
    const r = await update(work);
    expect(r.code).toBe(EXIT_FAILURE);
    expect(r.out).toContain("would be overwritten");
    expect(r.out).not.toMatch(SUCCESS_TEXT);
  });

  t("GITUPDATE-004: failed fetch of a non-origin upstream remote", async () => {
    const { origin, work } = fixture();
    git(work, "remote", "add", "up", origin);
    git(work, "fetch", "-q", "up");
    git(work, "branch", "-q", "-u", "up/main");
    git(work, "remote", "set-url", "up", join(root, "gone.git"));
    const r = await update(work);
    expect(r.code).toBe(EXIT_FAILURE);
    expect(r.out).toContain("gone.git");
    expect(r.out).not.toMatch(SUCCESS_TEXT);
  });

  t("GITUPDATE-004: failed rebase", async () => {
    const { other, work } = fixture();
    git(work, "checkout", "-q", "-b", "feat");
    commit(work, "mine.txt", "mine\n");
    pushFromOther(other, "main", "a.txt", "a\n");
    const hook = join(work, ".git", "hooks", "pre-rebase");
    writeFileSync(hook, "#!/bin/sh\necho hook-refused >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const r = await update(work, [], { stdin: "y\n" });
    expect(r.code).toBe(EXIT_FAILURE);
    expect(r.out).toContain("hook-refused");
    expect(r.out).not.toMatch(SUCCESS_TEXT);
  });

  t("GITUPDATE-005: conflicting pull prints continue/abort and exits 1", async () => {
    const { other, work } = fixture();
    commit(work, "file.txt", "mine\n");
    pushFromOther(other, "main", "file.txt", "theirs\n");
    const r = await update(work);
    expect(r.code).toBe(EXIT_FAILURE);
    expect(r.out).toContain("git rebase --continue");
    expect(r.out).toContain("git rebase --abort");
    expect(r.out).not.toMatch(SUCCESS_TEXT);
  });

  t("GITUPDATE-005: conflicting rebase onto default prints continue/abort", async () => {
    const { other, work } = fixture();
    git(work, "checkout", "-q", "-b", "feat");
    commit(work, "file.txt", "mine\n");
    pushFromOther(other, "main", "file.txt", "theirs\n");
    const r = await update(work, [], { stdin: "y\n" });
    expect(r.code).toBe(EXIT_FAILURE);
    expect(r.out).toContain("git rebase --continue");
    expect(r.out).toContain("git rebase --abort");
  });

  t("GITUPDATE-006: autostash conflict after pull keeps stash, exits 1", async () => {
    const { other, work } = fixture();
    pushFromOther(other, "main", "file.txt", "theirs\n");
    writeFileSync(join(work, "file.txt"), "dirty\n");
    const r = await update(work);
    expect(r.code).toBe(EXIT_FAILURE);
    expect(r.out).toContain("stash@{0}");
    expect(r.out).toContain("file.txt");
    expect(r.out).not.toMatch(SUCCESS_TEXT);
    expect(git(work, "stash", "list")).not.toBe("");
  });

  t("GITUPDATE-006: autostash conflict after rebase keeps stash, exits 1", async () => {
    const { other, work } = fixture();
    git(work, "checkout", "-q", "-b", "feat");
    pushFromOther(other, "main", "file.txt", "theirs\n");
    writeFileSync(join(work, "file.txt"), "dirty\n");
    const r = await update(work, [], { stdin: "y\n" });
    expect(r.code).toBe(EXIT_FAILURE);
    expect(r.out).toContain("stash@{0}");
    expect(r.out).toContain("file.txt");
    expect(r.out).not.toMatch(/rebased onto/i);
    expect(git(work, "stash", "list")).not.toBe("");
  });
});

describe("existing stash", () => {
  t("GITUPDATE-006: conflicted files are named when run from a subdirectory", async () => {
    const { other, work } = fixture();
    pushFromOther(other, "main", "file.txt", "theirs\n");
    writeFileSync(join(work, "file.txt"), "dirty\n");
    mkdirSync(join(work, "sub"));
    const r = await update(join(work, "sub"));
    expect(r.code).toBe(EXIT_FAILURE);
    expect(r.out).toContain("conflicted files: file.txt");
  });


  t("GITUPDATE-006: a pre-existing stash is not reported as an autostash conflict", async () => {
    const { other, work } = fixture();
    writeFileSync(join(work, "file.txt"), "stashed\n");
    git(work, "stash", "push", "-q");
    pushFromOther(other, "main", "a.txt", "a\n");
    const r = await update(work);
    expect(r.code).toBe(EXIT_OK);
    expect(r.out).not.toContain("stash@{0}");
  });
});

describe("upstream", () => {
  t("GITUPDATE-007: upstream on another remote is kept and pulled", async () => {
    const { origin, work } = fixture();
    const up = join(root, "up.git");
    const upWork = join(root, "upwork");
    git(root, "clone", "-q", "--bare", origin, up);
    git(root, "clone", "-q", up, upWork);
    git(work, "remote", "add", "up", up);
    git(work, "fetch", "-q", "up");
    git(work, "branch", "-q", "-u", "up/main");
    const sha = pushFromOther(upWork, "main", "up.txt", "up\n");
    const config = git(work, "config", "--list", "--local");
    const r = await update(work);
    expect(r.code).toBe(EXIT_OK);
    expect(head(work)).toBe(sha);
    expect(git(work, "config", "--list", "--local")).toBe(config);
  });

  t("GITUPDATE-007: local-branch upstream (.) is kept and pulled", async () => {
    const { work } = fixture();
    git(work, "checkout", "-q", "-b", "base2");
    git(work, "checkout", "-q", "-b", "feat", "--track", "base2");
    git(work, "checkout", "-q", "base2");
    const sha = commit(work, "local.txt", "local\n");
    git(work, "checkout", "-q", "feat");
    const config = git(work, "config", "--list", "--local");
    const r = await update(work);
    expect(r.code).toBe(EXIT_OK);
    expect(head(work)).toBe(sha);
    expect(git(work, "config", "--list", "--local")).toBe(config);
  });

  // origin plus a second bare remote "up" (not yet fetched) and a clone that pushes to it.
  function secondRemote() {
    const f = fixture();
    const up = join(root, "up.git");
    const upWork = join(root, "upwork");
    git(root, "clone", "-q", "--bare", f.origin, up);
    git(root, "clone", "-q", up, upWork);
    git(f.work, "remote", "add", "up", up);
    return { ...f, up, upWork };
  }

  t("GITUPDATE-007: a never-fetched upstream on another remote is pulled", async () => {
    const { work, upWork } = secondRemote();
    git(work, "config", "branch.main.remote", "up");
    const sha = pushFromOther(upWork, "main", "up.txt", "up\n");
    const r = await update(work);
    expect(r.code).toBe(EXIT_OK);
    expect(head(work)).toBe(sha);
  });

  t("GITUPDATE-007: an upstream deleted on another remote is reported gone and skipped", async () => {
    const { work, upWork } = secondRemote();
    git(upWork, "push", "-q", "origin", "main:old");
    git(work, "fetch", "-q", "up");
    git(work, "branch", "-q", "-u", "up/old");
    git(upWork, "push", "-q", "origin", "--delete", "old");
    const config = git(work, "config", "--list", "--local");
    const r = await update(work);
    expect(r.code).toBe(EXIT_OK);
    expect(r.out).toContain("skipped pull");
    expect(r.out).toContain("gone");
    expect(git(work, "config", "--list", "--local")).toBe(config);
  });

  const unbornState = (repo: string) => [git(repo, "config", "--list", "--local"), git(repo, "for-each-ref", "refs/heads"), git(repo, "symbolic-ref", "HEAD")].join("\n--\n");

  t("GITUPDATE-009: clone of an empty repo skips the pull and exits 0", async () => {
    const origin = join(root, "empty.git");
    const work = join(root, "work");
    git(root, "init", "-q", "--bare", "-b", "main", origin);
    git(root, "clone", "-q", origin, work);
    const before = unbornState(work);
    const r = await update(work);
    expect(r.code).toBe(EXIT_OK);
    expect(r.out).toContain("skipped pull: no commits yet");
    expect(unbornState(work)).toBe(before);
  });

  t("GITUPDATE-009: unborn branch with origin/main fetches only and exits 0", async () => {
    const { origin } = fixture();
    const work = join(root, "fresh");
    git(root, "init", "-q", "-b", "main", work);
    git(work, "remote", "add", "origin", origin);
    const before = unbornState(work);
    const r = await update(work);
    expect(r.code).toBe(EXIT_OK);
    expect(r.out).toContain("skipped pull: no commits yet");
    expect(unbornState(work)).toBe(before);
    expect(gitRc(work, "show-ref", "--verify", "-q", "refs/remotes/origin/main")).toBe(0);
  });

  t("GITUPDATE-008: no upstream and origin/<branch> exists: set it and pull", async () => {
    const { other, work } = fixture();
    git(other, "checkout", "-q", "-b", "feat");
    git(other, "push", "-q", "origin", "feat");
    git(work, "fetch", "-q");
    git(work, "checkout", "-q", "--no-track", "-b", "feat", "origin/feat");
    const sha = pushFromOther(other, "feat", "f.txt", "f\n");
    const r = await update(work);
    expect(r.code).toBe(EXIT_OK);
    expect(git(work, "config", "branch.feat.remote")).toBe("origin");
    expect(git(work, "config", "branch.feat.merge")).toBe("refs/heads/feat");
    expect(head(work)).toBe(sha);
  });

  t("GITUPDATE-009: no upstream and no origin/<branch> skips pull, still checks default", async () => {
    const { work } = fixture();
    git(work, "checkout", "-q", "-b", "feat");
    const r = await update(work);
    expect(r.code).toBe(EXIT_OK);
    expect(r.out).toContain("skipped pull");
    expect(r.out).toContain("No rebase needed");
    expect(gitRc(work, "config", "branch.feat.merge")).toBe(1);
  });

  t("GITUPDATE-007: upstream gone after prune is left unchanged even if origin/<branch> exists", async () => {
    const { other, work } = fixture();
    git(other, "checkout", "-q", "-b", "feat");
    git(other, "push", "-q", "origin", "feat");
    git(other, "push", "-q", "origin", "feat:old");
    git(work, "fetch", "-q");
    git(work, "checkout", "-q", "--no-track", "-b", "feat", "origin/feat");
    git(work, "branch", "-q", "-u", "origin/old");
    git(other, "push", "-q", "origin", "--delete", "old");
    const config = git(work, "config", "--list", "--local");
    const r = await update(work);
    expect(r.code).toBe(EXIT_OK);
    expect(r.out).toContain("skipped pull");
    expect(r.out).toContain("gone");
    expect(r.out).not.toContain("Already up to date");
    expect(r.out).toContain("No rebase needed");
    expect(git(work, "config", "--list", "--local")).toBe(config);
  });

  t("GITUPDATE-008: a git config error other than exit 1 is a failure, not 'unset'", async () => {
    const { other, work } = fixture();
    git(other, "push", "-q", "origin", "main:feat");
    git(work, "fetch", "-q");
    git(work, "checkout", "-q", "--no-track", "-b", "feat", "origin/feat");
    const before = snapshot(work);
    const stub = join(root, "stub", "git");
    writeFileSync(stub, `#!/bin/sh
case "$*" in *"config branch.feat.merge"*) echo config-broken >&2; exit 3;; esac
exec '${Bun.which("git")}' "$@"
`);
    chmodSync(stub, 0o755);
    const r = await update(work);
    rmSync(stub);
    expect(r.code).toBe(EXIT_FAILURE);
    expect(r.out).toContain("config-broken");
    expect(snapshot(work)).toBe(before);
  });

  t("GITUPDATE-010: without an origin the fetch is skipped", async () => {
    const { work } = fixture();
    git(work, "remote", "remove", "origin");
    const r = await update(work);
    expect(r.code).toBe(EXIT_OK);
    expect(r.out).toContain("skipped pull");
    expect(r.out).toContain("no default branch found");
  });

  for (const branch of ["main", "feat"]) {
    t(`GITUPDATE-010: fetch prunes deleted branches when on ${branch}`, async () => {
      const { other, work } = fixture();
      git(other, "push", "-q", "origin", "main:doomed");
      git(work, "fetch", "-q");
      if (branch !== "main") git(work, "checkout", "-q", "-b", branch);
      else {
        // A local upstream: `git pull --prune` never contacts origin.
        git(work, "branch", "-q", "base");
        git(work, "branch", "-q", "-u", "base");
      }
      git(other, "push", "-q", "origin", "--delete", "doomed");
      const r = await update(work);
      expect(r.code).toBe(EXIT_OK);
      expect(gitRc(work, "show-ref", "--verify", "-q", "refs/remotes/origin/doomed")).toBe(1);
    });
  }
});

describe("local default branch", () => {
  function behindFeature() {
    const f = fixture();
    git(f.work, "checkout", "-q", "-b", "feat");
    const sha = pushFromOther(f.other, "main", "a.txt", "a\n");
    return { ...f, sha };
  }

  t("GITUPDATE-011: fast-forwards local default", async () => {
    const { work, sha } = behindFeature();
    const r = await update(work, [], { stdin: "n\n" });
    expect(r.code).toBe(EXIT_OK);
    expect(head(work, "refs/heads/main")).toBe(sha);
  });

  t("GITUPDATE-011: diverged default warns with git's reason and continues", async () => {
    const { work } = behindFeature();
    git(work, "checkout", "-q", "main");
    const mine = commit(work, "mine.txt", "mine\n");
    git(work, "checkout", "-q", "feat");
    const r = await update(work, [], { stdin: "n\n" });
    expect(r.code).toBe(EXIT_OK);
    expect(r.out).toContain("could not fast-forward local main:");
    expect(r.out).toContain("non-fast-forward");
    expect(r.out).toContain("1 commit behind origin/main");
    expect(head(work, "refs/heads/main")).toBe(mine);
  });

  t("GITUPDATE-011: default checked out in another worktree warns and continues", async () => {
    const { work } = behindFeature();
    git(work, "worktree", "add", "-q", join(root, "wt"), "main");
    const before = head(work, "refs/heads/main");
    const r = await update(work, [], { stdin: "n\n" });
    expect(r.code).toBe(EXIT_OK);
    expect(r.out).toContain("could not fast-forward local main:");
    expect(r.out).toContain("checked out");
    expect(head(work, "refs/heads/main")).toBe(before);
  });

  t("GITUPDATE-011: a missing local default is not created", async () => {
    const { work } = behindFeature();
    git(work, "branch", "-q", "-D", "main");
    const r = await update(work, [], { stdin: "n\n" });
    expect(r.code).toBe(EXIT_OK);
    expect(gitRc(work, "show-ref", "--verify", "-q", "refs/heads/main")).toBe(1);
  });
});

describe("default branch resolution", () => {
  // origin has main (origin/HEAD) and trunk; trunk is one commit ahead of main.
  function twoTrunks() {
    const f = fixture();
    git(f.other, "checkout", "-q", "-b", "trunk");
    commit(f.other, "t.txt", "t\n");
    git(f.other, "push", "-q", "origin", "trunk");
    git(f.work, "fetch", "-q");
    git(f.work, "checkout", "-q", "-b", "feat", "--no-track", "origin/main");
    return f;
  }

  t("GITUPDATE-012: git metadata value wins when it exists on origin", async () => {
    const { work } = twoTrunks();
    stubMetadata('[ "$1 $2" = "get GIT_DEFAULT_BRANCH" ] || exit 1\necho trunk');
    const r = await update(work, [], { stdin: "n\n" });
    expect(r.code).toBe(EXIT_OK);
    expect(r.out).toContain("1 commit behind origin/trunk");
  });

  t("GITUPDATE-012: git metadata stderr is not part of the value", async () => {
    const { work } = twoTrunks();
    stubMetadata("echo noise >&2\necho trunk");
    const r = await update(work, [], { stdin: "n\n" });
    expect(r.code).toBe(EXIT_OK);
    expect(r.out).toContain("1 commit behind origin/trunk");
  });

  for (const [label, body] of [
    ["a value of HEAD", "echo HEAD"],
    ["a value not on origin", "echo nope"],
    ["a revision expression", "echo 'trunk~0'"],
    ["a failing lookup with stdout", "echo trunk\nexit 1"],
  ]) {
    t(`GITUPDATE-012: ${label} falls through to origin/HEAD`, async () => {
      const { work } = twoTrunks();
      stubMetadata(body);
      const r = await update(work);
      expect(r.code).toBe(EXIT_OK);
      expect(r.out).toContain("No rebase needed");
      expect(r.out).toContain("origin/main");
    });
  }

  t("GITUPDATE-012: dangling origin/HEAD falls back to main", async () => {
    const { work } = fixture();
    git(work, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/dangling");
    git(work, "checkout", "-q", "-b", "feat");
    const r = await update(work);
    expect(r.code).toBe(EXIT_OK);
    expect(r.out).toContain("origin/main");
  });

  for (const only of ["main", "master"]) {
    t(`GITUPDATE-012: no origin/HEAD finds origin/${only}`, async () => {
      const { work } = fixture(only);
      gitRc(work, "remote", "set-head", "origin", "--delete");
      git(work, "checkout", "-q", "-b", "feat");
      const r = await update(work);
      expect(r.code).toBe(EXIT_OK);
      expect(r.out).toContain(`origin/${only}`);
      expect(gitRc(work, "symbolic-ref", "-q", "refs/remotes/origin/HEAD")).not.toBe(0);
    });
  }

  t("GITUPDATE-012: no default found warns and exits 0", async () => {
    const { other, work } = fixture("trunk");
    git(other, "push", "-q", "origin", "trunk:maintenance");
    gitRc(work, "remote", "set-head", "origin", "--delete");
    const r = await update(work);
    expect(r.code).toBe(EXIT_OK);
    expect(r.out).toContain("no default branch found");
  });
});

describe("rebase check", () => {
  t("GITUPDATE-013: ahead of default needs no rebase", async () => {
    const { work } = fixture();
    git(work, "checkout", "-q", "-b", "feat");
    const sha = commit(work, "mine.txt", "mine\n");
    const r = await update(work);
    expect(r.code).toBe(EXIT_OK);
    expect(r.out).toContain("No rebase needed");
    expect(head(work)).toBe(sha);
  });

  function behindByTwo() {
    const f = fixture();
    git(f.work, "checkout", "-q", "-b", "feat");
    commit(f.work, "mine.txt", "mine\n");
    pushFromOther(f.other, "main", "a.txt", "a\n");
    pushFromOther(f.other, "main", "b.txt", "b\n");
    return { ...f, before: head(f.work) };
  }

  for (const answer of ["y\n", "YES\n"]) {
    t(`GITUPDATE-014: ${answer.trim()} rebases with autostash`, async () => {
      const { work } = behindByTwo();
      writeFileSync(join(work, "mine.txt"), "dirty\n");
      const r = await update(work, [], { stdin: answer });
      expect(r.code).toBe(EXIT_OK);
      expect(r.out).toContain("2 commits behind origin/main");
      expect(gitRc(work, "merge-base", "--is-ancestor", "origin/main", "HEAD")).toBe(0);
      expect(readFileSync(join(work, "mine.txt"), "utf8")).toBe("dirty\n");
    });
  }

  for (const [label, stdin] of [["n", "n\n"], ["EOF", undefined], ["empty line", "\n"]] as const) {
    t(`GITUPDATE-014: ${label} leaves HEAD unchanged, warns, exits 0`, async () => {
      const { work, before } = behindByTwo();
      const r = await update(work, [], { stdin });
      expect(r.code).toBe(EXIT_OK);
      expect(r.out).toContain("2 commits behind origin/main");
      expect(r.out).toContain("not current with origin/main");
      expect(head(work)).toBe(before);
    });
  }

  t("GITUPDATE-014: rebase keeps merge commits", async () => {
    const { work } = behindByTwo();
    git(work, "checkout", "-q", "-b", "side");
    commit(work, "side.txt", "side\n");
    git(work, "checkout", "-q", "feat");
    git(work, "merge", "-q", "--no-ff", "-m", "merge side", "side");
    const r = await update(work, [], { stdin: "y\n" });
    expect(r.code).toBe(EXIT_OK);
    expect(git(work, "rev-list", "--merges", "--count", "origin/main..HEAD")).toBe("1");
  });
});

describe("no alias symrefs", () => {
  for (const [def, alias] of [["main", "master"], ["master", "main"]]) {
    t(`GITUPDATE-015: default ${def} creates no ${alias} alias`, async () => {
      const { work } = fixture(def);
      const r = await update(work);
      expect(r.code).toBe(EXIT_OK);
      expect(gitRc(work, "show-ref", "--verify", "-q", `refs/heads/${alias}`)).toBe(1);
      expect(gitRc(work, "symbolic-ref", "-q", `refs/heads/${alias}`)).not.toBe(0);
    });
  }

  t("GITUPDATE-015: a leftover alias symref is not changed or written through", async () => {
    const { other, work } = fixture();
    git(work, "branch", "-q", "-m", "main", "master");
    git(work, "branch", "-q", "--unset-upstream");
    git(work, "symbolic-ref", "refs/heads/main", "refs/heads/master");
    pushFromOther(other, "main", "a.txt", "a\n");
    const before = head(work);
    const r = await update(work, [], { stdin: "n\n" });
    expect(r.code).toBe(EXIT_OK);
    expect(head(work)).toBe(before);
    expect(git(work, "symbolic-ref", "refs/heads/main")).toBe("refs/heads/master");
  });
});

describe("report", () => {
  t("GITUPDATE-016: nothing new prints Already up to date", async () => {
    const { work } = fixture();
    commit(work, "mine.txt", "mine\n");
    const r = await update(work);
    expect(r.code).toBe(EXIT_OK);
    expect(r.stdout).toContain("Already up to date");
  });

  t("GITUPDATE-016: incoming commits are listed", async () => {
    const { other, work } = fixture();
    pushFromOther(other, "main", "a.txt", "a\n", "incoming-one");
    pushFromOther(other, "main", "b.txt", "b\n", "incoming-two");
    commit(work, "mine.txt", "mine\n", "local-only");
    const r = await update(work);
    expect(r.code).toBe(EXIT_OK);
    expect(r.stdout).toContain("incoming-one");
    expect(r.stdout).toContain("incoming-two");
    expect(r.stdout).not.toContain("local-only");
  });

  t("GITUPDATE-016: pretty.update format is used", async () => {
    const { other, work } = fixture();
    git(work, "config", "pretty.update", "%s|MARK");
    pushFromOther(other, "main", "a.txt", "a\n", "incoming-one");
    const r = await update(work);
    expect(r.code).toBe(EXIT_OK);
    expect(r.stdout).toContain("incoming-one|MARK");
  });

  for (const [label, extra] of [["piped stdout", {}], ["NO_COLOR", { NO_COLOR: "1" }]] as const) {
    t(`GITUPDATE-017: no ANSI escapes with ${label}, even with color=always config`, async () => {
      const { other, work } = fixture();
      writeFileSync(join(root, "gitconfig"), `${GITCONFIG}[color]\n\tui = always\n\tdiff = always\n\tbranch = always\n`);
      git(work, "checkout", "-q", "-b", "feat");
      git(work, "branch", "-q", "-u", "origin/main");
      commit(work, "mine.txt", "mine\n");
      pushFromOther(other, "main", "a.txt", "a\n", "incoming-one");
      const r = await update(work, [], { env: extra });
      expect(r.code).toBe(EXIT_OK);
      expect(r.stdout).toContain("incoming-one");
      expect(r.out).not.toContain(ANSI);
    });
  }
});

describe("color placeholders", () => {
  t("GITUPDATE-017: pretty.update color placeholders emit no ANSI when piped", async () => {
    const { other, work } = fixture();
    git(work, "config", "pretty.update", "%Cred%s%Creset %C(always,blue)x%C(reset)");
    pushFromOther(other, "main", "a.txt", "a\n", "incoming-one");
    const r = await update(work);
    expect(r.code).toBe(EXIT_OK);
    expect(r.stdout).toContain("incoming-one");
    expect(r.out).not.toContain(ANSI);
  });
});

describe("non-SGR escapes", () => {
  t("GITUPDATE-017: OSC and private CSI sequences leave no ESC byte when piped", async () => {
    const { other, work } = fixture();
    git(work, "config", "pretty.update", "%x1b]0;title%x07%x1b]8;;http://x.invalid%x1b\\%s%x1b]8;;%x1b\\%x1b[?25l%x1b[>4;2m");
    pushFromOther(other, "main", "a.txt", "a\n", "incoming-one");
    const r = await update(work);
    expect(r.code).toBe(EXIT_OK);
    expect(r.stdout).toContain("incoming-one");
    expect(r.stdout).not.toContain("\x1b");
    expect(r.stdout).not.toContain("title");
    expect(r.stdout).not.toContain("x.invalid");
  });
});

describe("wrapper", () => {
  t("GITUPDATE-018: works inside a newer Go module under a go.work, in the caller's directory", async () => {
    const { other, work } = fixture();
    const sha = pushFromOther(other, "main", "a.txt", "a\n");
    writeFileSync(join(root, "go.work"), "go 1.99\n");
    const sub = join(work, "sub");
    mkdirSync(sub);
    writeFileSync(join(sub, "go.mod"), "module example.invalid/x\n\ngo 1.99\n");
    const r = await update(sub);
    expect(r.code).toBe(EXIT_OK);
    expect(head(work)).toBe(sha);
  });

  t("GITUPDATE-018: passes through args and exit status, ignoring Go build env", async () => {
    const r = await update(root, ["--bogus"], { env: { GOFLAGS: "-nonsense", GOOS: "plan9", GOARCH: "386" } });
    expect(r.code).toBe(EXIT_USAGE);
    expect(r.stderr.toLowerCase()).toContain("usage");
  });

  t("GITUPDATE-018: persisted `go env -w` settings do not break the build", async () => {
    const goenv = join(root, "goenv");
    writeFileSync(goenv, "GOOS=plan9\nGOARCH=386\nGOFLAGS=-nonsense\n");
    const r = await update(root, ["--bogus"], { env: { GOENV: goenv } });
    expect(r.code).toBe(EXIT_USAGE);
    expect(r.stderr.toLowerCase()).toContain("usage");
  });

  t("GITUPDATE-018: GIT_DIR from the caller does not break the build", async () => {
    const r = await update(root, ["--help"], { env: { GIT_DIR: join(root, "nowhere") } });
    expect(r.code).toBe(EXIT_OK);
  });

  t("GITUPDATE-018: resolves its source through a symlink and builds into XDG_CACHE_HOME", async () => {
    const link = join(root, "stub", "git-update");
    symlinkSync(WRAPPER, link);
    const r = await update(root, ["--help"], { script: link, env: { XDG_CACHE_HOME: join(root, "xdg") } });
    expect(r.code).toBe(EXIT_OK);
    expect(existsSync(join(root, "xdg", "git-update", "git-update"))).toBe(true);
  });
});
