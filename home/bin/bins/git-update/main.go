// git-update brings the current branch up to date and offers a rebase onto the default branch.
// It never reports success after a failure and never changes config or refs the user did not ask for.
//
// Run through home/bin/git/executable_git-update. Spec (GITUPDATE-*): tests/git-update_test.ts.
package main

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

type exitCode int

const (
	exitOK exitCode = iota
	exitFailure
	exitUsage
)

func (c exitCode) String() string {
	switch c {
	case exitOK:
		return "ok"
	case exitFailure:
		return "failure"
	case exitUsage:
		return "usage"
	}
	return "exitCode(" + strconv.Itoa(int(c)) + ")"
}

const (
	usage = `usage: git update [-h|--help]

Fetch origin, pull the current branch, fast-forward the local default branch
and offer to rebase onto origin/<default>.
Exit status: 0 ok, 1 failure, 2 usage.`

	remoteName      = "origin"
	localRemote     = "."
	headsPrefix     = "refs/heads/"
	originRefPrefix = "refs/remotes/origin/"
	originHeadRef   = originRefPrefix + "HEAD"
	headName        = "HEAD"
	fetchHead       = "FETCH_HEAD"

	metadataKey      = "GIT_DEFAULT_BRANCH"
	prettyConfigKey  = "pretty.update"
	defaultLogFormat = "%C(yellow)%h%C(blue)%d%C(reset) %s - %C(white)%an %C(green)(%cr)%C(reset)"
	noColorEnv       = "NO_COLOR"
	indentPrefix     = "       "

	colorReset  = "\033[0m"
	colorRed    = "\033[0;31m"
	colorGreen  = "\033[0;32m"
	colorYellow = "\033[0;33m"
)

// Exit statuses with which git answers a yes/no question.
const (
	gitYes = 0
	gitNo  = 1
)

var (
	defaultCandidates = []string{"main", "master"}
	// OSC (ended by BEL or ESC \), then CSI including private parameters, then any stray ESC. GITUPDATE-017
	escapePattern = regexp.MustCompile(`\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b`)
	// Paths inside the git dir that mark an unfinished operation. GITUPDATE-003
	progressMarkers = []struct{ path, reason string }{
		{"rebase-merge", "a rebase is in progress"},
		{"rebase-apply", "a rebase is in progress"},
		{"MERGE_HEAD", "a merge is in progress"},
		{"CHERRY_PICK_HEAD", "a cherry-pick is in progress"},
		{"REVERT_HEAD", "a revert is in progress"},
		{"sequencer", "a cherry-pick or revert is in progress"},
	}
)

// GITUPDATE-017
func useColor(isTTY bool, noColor string) bool { return isTTY && noColor == "" }

// GITUPDATE-014
func isYes(answer string) bool {
	answer = strings.ToLower(strings.TrimSpace(answer))
	return answer == "y" || answer == "yes"
}

// firstCandidate returns the first conventional default branch present on origin. GITUPDATE-012
func firstCandidate(exists func(ref string) (bool, error)) (string, error) {
	for _, name := range defaultCandidates {
		ok, err := exists(originRefPrefix + name)
		if err != nil {
			return "", err
		}
		if ok {
			return name, nil
		}
	}
	return "", nil
}

type result struct {
	stdout   string
	combined string
	code     int
}

// git runs one command. combined is stderr then stdout; err means git did not run to an exit status.
func git(args ...string) (result, error) {
	var stdout, stderr bytes.Buffer
	cmd := exec.Command("git", args...)
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := cmd.Run()
	r := result{stdout: strings.TrimSpace(stdout.String()), combined: strings.TrimSpace(stderr.String() + stdout.String())}
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.Exited() {
		r.code = exit.ExitCode()
		return r, nil
	}
	if err != nil {
		return r, fmt.Errorf("git %s: %w", strings.Join(args, " "), err)
	}
	return r, nil
}

func gitFailed(r result, args []string) error {
	return fmt.Errorf("git %s failed (exit %d):\n%s", strings.Join(args, " "), r.code, r.combined)
}

// output returns git's stdout; any non-zero exit is an error.
func output(args ...string) (string, error) {
	r, err := git(args...)
	if err == nil && r.code != gitYes {
		err = gitFailed(r, args)
	}
	return r.stdout, err
}

// query asks git a yes/no question; any exit status other than 0 or 1 is an error.
func query(args ...string) (string, bool, error) {
	r, err := git(args...)
	if err == nil && r.code != gitYes && r.code != gitNo {
		err = gitFailed(r, args)
	}
	return r.stdout, err == nil && r.code == gitYes, err
}

func refExists(ref string) (bool, error) {
	_, ok, err := query("show-ref", "--verify", "-q", ref)
	return ok, err
}

type ui struct{ color bool }

// plain removes escapes that git, hooks or pretty formats emit when color is off. GITUPDATE-017
func (u ui) plain(text string) string {
	if u.color {
		return text
	}
	return escapePattern.ReplaceAllString(text, "")
}

func (u ui) paint(color, message string) {
	if !u.color {
		fmt.Println(u.plain(message))
		return
	}
	fmt.Println(color + message + colorReset)
}

func (u ui) header(message string)  { fmt.Println("-----> " + message) }
func (u ui) success(message string) { u.paint(colorGreen, message) }
func (u ui) warn(message string)    { u.paint(colorYellow, message) }

func (u ui) show(text string) {
	if text == "" {
		return
	}
	for _, line := range strings.Split(u.plain(text), "\n") {
		fmt.Println(indentPrefix + line)
	}
}

// step runs a git command, shows its output and fails on a non-zero exit. GITUPDATE-004
func (u ui) step(args ...string) error {
	r, err := git(args...)
	if err != nil {
		return err
	}
	u.show(r.combined)
	if r.code != gitYes {
		return fmt.Errorf("git %s failed (exit %d)", strings.Join(args, " "), r.code)
	}
	return nil
}

func inProgress() (string, error) {
	for _, marker := range progressMarkers {
		path, err := output("rev-parse", "--git-path", marker.path)
		if err != nil {
			return "", err
		}
		_, err = os.Stat(path)
		if err == nil {
			return marker.reason, nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
	}
	return "", nil
}

// preflight returns the current branch, or why nothing may be touched. GITUPDATE-003
func preflight() (string, error) {
	r, err := git("rev-parse", "--is-inside-work-tree")
	if err != nil {
		return "", err
	}
	if r.code != gitYes || r.stdout != "true" {
		return "", fmt.Errorf("not inside a git work tree\n%s", r.combined)
	}
	reason, err := inProgress()
	if err != nil {
		return "", err
	}
	if reason != "" {
		return "", fmt.Errorf("%s; finish or abort it first", reason)
	}
	ref, onBranch, err := query("symbolic-ref", "-q", headName)
	if err != nil {
		return "", err
	}
	if !onBranch {
		return "", errors.New("HEAD is detached; check out a branch first")
	}
	return strings.TrimPrefix(ref, headsPrefix), nil
}

// GITUPDATE-010
func (u ui) fetchOrigin() error {
	exists, err := remoteExists(remoteName)
	if err != nil || !exists {
		return err
	}
	u.header("Fetching " + remoteName)
	return u.step("fetch", "--prune", remoteName)
}

func remoteExists(name string) (bool, error) {
	// The URL, not `git remote`: a global remote.<name>.* setting lists a remote that does not exist.
	_, exists, err := query("config", "--get-all", "remote."+name+".url")
	return exists, err
}

// fetchUpstreamRemote refreshes the tracking refs of an upstream on another named remote. GITUPDATE-007
func (u ui) fetchUpstreamRemote(branch string) error {
	name, set, err := query("config", "branch."+branch+".remote")
	if err != nil || !set || name == remoteName || name == localRemote {
		return err
	}
	exists, err := remoteExists(name) // false for a URL used as the remote.
	if err != nil || !exists {
		return err
	}
	u.header("Fetching " + name)
	return u.step("fetch", "--prune", name)
}

// ensureUpstream reports whether the branch has something to pull from.
func (u ui) ensureUpstream(branch string) (bool, error) {
	_, configured, err := query("config", "branch."+branch+".merge")
	if err != nil {
		return false, err
	}
	if configured { // GITUPDATE-007: never changed.
		if err := u.fetchUpstreamRemote(branch); err != nil {
			return false, err
		}
		upstream, err := output("for-each-ref", "--format=%(upstream)", headsPrefix+branch)
		if err != nil || upstream == "" { // e.g. a URL remote: let git pull decide.
			return err == nil, err
		}
		exists, err := refExists(upstream)
		if err == nil && !exists {
			u.warn(fmt.Sprintf("skipped pull: upstream %s is gone", upstream))
		}
		return exists, err
	}
	exists, err := refExists(originRefPrefix + branch)
	if err != nil {
		return false, err
	}
	if !exists { // GITUPDATE-009
		u.warn(fmt.Sprintf("skipped pull: no upstream and no %s/%s", remoteName, branch))
		return false, nil
	}
	u.header(fmt.Sprintf("Setting upstream to %s/%s", remoteName, branch)) // GITUPDATE-008
	return true, u.step("branch", "--set-upstream-to="+originRefPrefix+branch, branch)
}

func stashCount() (int, error) {
	out, err := output("stash", "list", "--format=%H")
	return len(strings.Fields(out)), err
}

func unmergedFiles() ([]string, error) {
	out, err := output("ls-files", "-u", "-z", "--full-name", "--", ":/")
	if err != nil {
		return nil, err
	}
	var files []string
	for _, entry := range strings.Split(out, "\x00") {
		if _, file, ok := strings.Cut(entry, "\t"); ok && !slices.Contains(files, file) {
			files = append(files, file)
		}
	}
	return files, nil
}

// integrate runs a pull or rebase and explains how it stopped. GITUPDATE-004..006
func (u ui) integrate(args ...string) error {
	before, err := stashCount()
	if err != nil {
		return err
	}
	stepErr := u.step(args...)
	after, err := stashCount()
	if err != nil {
		return errors.Join(stepErr, err)
	}
	if after > before { // GITUPDATE-006: git exits 0 even though the restore failed.
		files, err := unmergedFiles()
		if err != nil {
			return errors.Join(stepErr, err)
		}
		return errors.Join(stepErr, fmt.Errorf(
			"restoring your uncommitted changes conflicted\nconflicted files: %s\nyour changes are also kept in stash@{0}; resolve the files, then `git stash drop`",
			strings.Join(files, ", ")))
	}
	if stepErr == nil {
		return nil
	}
	reason, err := inProgress()
	if err != nil {
		return errors.Join(stepErr, err)
	}
	if reason != "" { // GITUPDATE-005
		return fmt.Errorf("%w\nstopped: resolve the conflicts, `git add` them and run `git rebase --continue`, or run `git rebase --abort`", stepErr)
	}
	return stepErr
}

// GITUPDATE-016
func (u ui) listIncoming(from, to string) error {
	revs := from + ".." + to
	count, err := output("rev-list", "--count", revs)
	if err != nil {
		return err
	}
	if count == "0" {
		u.success("Already up to date")
		return nil
	}
	format, set, err := query("config", "--get", prettyConfigKey)
	if err != nil {
		return err
	}
	if !set || format == "" {
		format = defaultLogFormat
	}
	color := "--color=never"
	if u.color {
		color = "--color=always"
	}
	u.header("Changes applied")
	return u.step("log", color, "--graph", "--format="+format, revs)
}

func (u ui) pull() error {
	before, err := output("rev-parse", headName)
	if err != nil {
		return err
	}
	u.header("Pulling current branch")
	if err := u.integrate("pull", "--rebase=merges", "--autostash", "--prune"); err != nil {
		return err
	}
	return u.listIncoming(before, fetchHead)
}

// GITUPDATE-012
func defaultBranch() (string, error) {
	// Stdout only. A non-zero exit means the key (or the git-metadata command) is absent.
	meta, err := git("metadata", "get", metadataKey)
	if err != nil {
		return "", err
	}
	if meta.code == gitYes && meta.stdout != "" && meta.stdout != headName {
		exists, err := refExists(originRefPrefix + meta.stdout)
		if err != nil || exists {
			return meta.stdout, err
		}
	}
	target, symbolic, err := query("symbolic-ref", "-q", originHeadRef)
	if err != nil {
		return "", err
	}
	if symbolic && strings.HasPrefix(target, originRefPrefix) {
		exists, err := refExists(target)
		if err != nil || exists {
			return strings.TrimPrefix(target, originRefPrefix), err
		}
	}
	return firstCandidate(refExists)
}

// GITUPDATE-011, GITUPDATE-015
func (u ui) fastForwardLocal(name string) error {
	local := headsPrefix + name
	// Checked first: fetching into a symref would move its target.
	_, symbolic, err := query("symbolic-ref", "-q", local)
	if err != nil {
		return err
	}
	if symbolic {
		u.warn(fmt.Sprintf("local %s is a symbolic ref; left alone", name))
		return nil
	}
	exists, err := refExists(local)
	if err != nil || !exists {
		return err
	}
	u.header("Fast-forwarding local " + name)
	r, err := git("fetch", ".", originRefPrefix+name+":"+local)
	if err != nil {
		return err
	}
	if r.code != gitYes {
		u.warn(fmt.Sprintf("could not fast-forward local %s:\n%s", name, r.combined))
	}
	return nil
}

// GITUPDATE-013, GITUPDATE-014
func (u ui) offerRebase(name string, stdin io.Reader) error {
	ref := originRefPrefix + name
	short := remoteName + "/" + name
	_, current, err := query("merge-base", "--is-ancestor", ref, headName)
	if err != nil {
		return err
	}
	if current {
		u.success("No rebase needed: HEAD contains " + short)
		return nil
	}
	behind, err := output("rev-list", "--count", headName+".."+ref)
	if err != nil {
		return err
	}
	noun := "commits"
	if behind == "1" {
		noun = "commit"
	}
	u.warn(fmt.Sprintf("HEAD is %s %s behind %s", behind, noun, short))
	fmt.Printf("Rebase onto %s? (y/N): ", short)
	answer, err := bufio.NewReader(stdin).ReadString('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return fmt.Errorf("reading answer: %w", err)
	}
	fmt.Println()
	if !isYes(answer) {
		u.warn("Branch not current with " + short)
		return nil
	}
	if err := u.integrate("rebase", "--autostash", "--rebase-merges", ref); err != nil {
		return err
	}
	u.success("Rebased onto " + short)
	return nil
}

func (u ui) update() error {
	branch, err := preflight()
	if err != nil {
		return err
	}
	if err := u.fetchOrigin(); err != nil {
		return err
	}
	_, born, err := query("rev-parse", "-q", "--verify", headName)
	if err != nil {
		return err
	}
	if !born { // GITUPDATE-009: everything below needs HEAD.
		u.warn("skipped pull: no commits yet")
		return nil
	}
	pullable, err := u.ensureUpstream(branch)
	if err != nil {
		return err
	}
	if pullable {
		if err := u.pull(); err != nil {
			return err
		}
	}
	name, err := defaultBranch()
	if err != nil {
		return err
	}
	if name == "" {
		u.warn("no default branch found on origin; skipped the default-branch steps")
		return nil
	}
	if name != branch {
		if err := u.fastForwardLocal(name); err != nil {
			return err
		}
	}
	return u.offerRebase(name, os.Stdin)
}

func run(args []string) exitCode {
	if len(args) > 0 {
		if len(args) == 1 && (args[0] == "-h" || args[0] == "--help") { // GITUPDATE-001
			fmt.Println(usage)
			return exitOK
		}
		fmt.Fprintln(os.Stderr, usage) // GITUPDATE-002
		return exitUsage
	}
	info, err := os.Stdout.Stat()
	if err != nil {
		fmt.Fprintln(os.Stderr, "git update: stdout:", err)
		return exitFailure
	}
	u := ui{color: useColor(info.Mode()&os.ModeCharDevice != 0, os.Getenv(noColorEnv))}
	if err := u.update(); err != nil {
		message := u.plain("git update: " + strings.TrimSpace(err.Error()))
		if u.color {
			message = colorRed + message + colorReset
		}
		fmt.Fprintln(os.Stderr, message)
		return exitFailure
	}
	return exitOK
}

func main() { os.Exit(int(run(os.Args[1:]))) }
