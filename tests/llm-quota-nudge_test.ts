import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

const script = join(import.meta.dir, "../home/bin/executable_llm-quota-nudge");
const prompt = "Reply with only OK. Do not use tools.";

// WHEN given a provider, the CLI SHALL send one headless prompt using its lightweight
// default (NUDGE-001) or the supplied model (NUDGE-002).
// WHEN given invalid arguments, the CLI SHALL print usage and exit 2 (NUDGE-003).
// WHEN the provider exits, the CLI SHALL report its response and exit status (NUDGE-004).
// WHEN launched with an absolute Bun path, the CLI SHALL work even if Bun is absent from PATH (NUDGE-005).
// WHEN invoked with all, the CLI SHALL nudge each provider once with its default
// model, wait for all three, and return a nonzero status if any fails (NUDGE-006).
function run(args: string[], exitCode = 0, explicitBun = false, failProvider = "") {
  const bin = mkdtempSync(join(tmpdir(), "quota-nudge-test-"));
  try {
    for (const provider of ["claude", "codex", "agy"]) {
      // TODO: replace these fakes with authenticated CLIs for a live quota check.
      writeFileSync(
        join(bin, provider),
        '#!/bin/sh\nprovider=${0##*/}\nprintf "%s\\n" "$provider" "$@"\n' +
          'if [ -z "$NUDGE_TEST_FAIL_PROVIDER" ] || [ "$provider" = "$NUDGE_TEST_FAIL_PROVIDER" ]; then exit "$NUDGE_TEST_EXIT"; fi\n',
        { mode: 0o755 },
      );
    }
    const command = explicitBun ? [process.execPath, "run", script] : [script];
    const path = explicitBun ? bin : [bin, dirname(process.execPath)].join(delimiter);
    const result = Bun.spawnSync([...command, ...args], {
      cwd: bin,
      env: {
        ...process.env, PATH: path, NUDGE_TEST_EXIT: String(exitCode),
        NUDGE_TEST_FAIL_PROVIDER: failProvider,
      },
    });
    return {
      code: result.exitCode,
      args: result.stdout.toString().trim().split("\n"),
      stderr: result.stderr.toString(),
    };
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

test.each([
  ["claude", "--print", "haiku"],
  ["codex", "exec", "gpt-6-luna"],
  ["agy", "--print", "gemini-4-hydrogen-low"],
])("NUDGE-001 %s sends one headless prompt using its lightweight default", (provider, headless, model) => {
  const result = run([provider]);
  expect(result.code).toBe(0);
  expect(result.args[0]).toBe(provider);
  expect(result.args).toContain(headless);
  expect(result.args[result.args.indexOf("--model") + 1]).toBe(model);
  expect(result.args.filter((arg) => arg === prompt)).toHaveLength(1);
});

test("NUDGE-002 accepts a model override", () => {
  const result = run(["agy", "custom-model"]);
  expect(result.code).toBe(0);
  expect(result.args[result.args.indexOf("--model") + 1]).toBe("custom-model");
});

test.each([[], ["unknown"], ["claude", ""], ["all", "custom-model"]])("NUDGE-003 rejects invalid arguments %j", (...args: string[]) => {
  const result = run(args);
  expect(result.code).toBe(2);
  expect(result.args).toEqual([""]);
  expect(result.stderr).toContain("Usage:");
});

test("NUDGE-004 preserves provider failures", () => {
  const result = run(["codex"], 42);
  expect(result.code).toBe(42);
  expect(result.args[0]).toBe("codex");
});

test("NUDGE-005 accepts an absolute Bun launcher with a scheduler PATH", () => {
  const result = run(["agy"], 0, true);
  expect(result.code).toBe(0);
  expect(result.args[0]).toBe("agy");
});

test("NUDGE-006 all sends one request to each provider using its default model", () => {
  const result = run(["all"], 0, true);
  expect(result.code).toBe(0);
  for (const provider of ["claude", "codex", "agy"]) {
    expect(result.args.filter((arg) => arg === provider)).toHaveLength(1);
  }
  expect(result.args).toContain("haiku");
  expect(result.args).toContain("gpt-6-luna");
  expect(result.args).toContain("gemini-4-hydrogen-low");
  expect(result.args.filter((arg) => arg === prompt)).toHaveLength(3);
});

test("NUDGE-006 all completes the other nudges when Claude fails", () => {
  const result = run(["all"], 42, false, "claude");
  expect(result.code).toBe(42);
  expect(result.args).toContain("codex");
  expect(result.args).toContain("agy");
  expect(result.stderr).toContain("claude exited with status 42");
});
