.DEFAULT_GOAL := help

.PHONY: help setup hooks lint lint-all unit-test test test-debug test-vpn test-git-metadata test-dotslash-pkg

help: ## Show this help
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | sort | awk 'BEGIN {FS = ":.*?## "}; {printf "\033[36m%-20s\033[0m %s\n", $$1, $$2}'

setup: hooks ## Run full local setup
	@echo "Setup complete."

hooks: ## Install prek git hooks
	.hermit/bin/prek install

lint: ## Run prek hooks on staged/changed files
	.hermit/bin/prek run

lint-all: ## Run prek hooks on all files
	.hermit/bin/prek run --all-files

test-vpn: ## Run VPN script blackbox tests
	bun test tests/vpn_test.ts

test-git-metadata: ## Run git-metadata blackbox tests
	bun test tests/git-metadata_test.ts

test-dotslash-pkg: ## Run dotslash-pkg blackbox tests
	bun test tests/dotslash-pkg_test.ts

unit-test: ## Run e2e unit tests
	uv run --project e2e python -m unittest discover -s e2e/src -p 'test_*.py' -v

test: ## Run e2e tests in fresh Tart VM
	uv run --project e2e dotfiles-e2e

test-debug: ## Run e2e tests, keep VM on failure
	uv run --project e2e dotfiles-e2e --keep

.PHONY: test-llm-quota-nudge
test-llm-quota-nudge: ## Run the quota nudge tests with stub CLIs
	@log=$$(mktemp /tmp/llm-quota-nudge-test.XXXXXXXX); \
	  bun test tests/llm-quota-nudge_test.ts > "$$log" 2>&1; rc=$$?; \
	  grep -E '^\(fail\)|^ *[0-9]+ (pass|fail)' "$$log"; \
	  echo "log: $$log (exit $$rc)"; exit $$rc

GIT_UPDATE_LOG ?= $(or $(TMPDIR),/tmp)/git-update-test.log
GIT_UPDATE_SRC := home/bin/bins/git-update

.PHONY: test-git-update
test-git-update: ## git-update vet, Go unit and blackbox tests (full log in GIT_UPDATE_LOG)
	@export GOCACHE="$${GOCACHE:-$$(go env GOCACHE)}"; rc=0; \
	  { go -C $(GIT_UPDATE_SRC) vet ./... || rc=1; \
	    go -C $(GIT_UPDATE_SRC) test ./... || rc=1; \
	    bun test tests/git-update_test.ts || rc=1; } > "$(GIT_UPDATE_LOG)" 2>&1; \
	  grep -E '^\(fail\)|^\(skip\)|^--- FAIL|^FAIL|_test\.go:[0-9]+|^(vet: |\./)' "$(GIT_UPDATE_LOG)" | head -60; \
	  grep -E '^ok |^ *[0-9]+ (pass|fail|skip)' "$(GIT_UPDATE_LOG)"; \
	  echo "log: $(GIT_UPDATE_LOG) (exit $$rc)"; exit $$rc
