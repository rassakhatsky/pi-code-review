BUN ?= bun

.PHONY: help install lint typecheck test test-fast build pack-check ci clean

help: ## Show this help
	@grep -E '^[a-z-]+:.*?## ' $(MAKEFILE_LIST) | sort | awk 'BEGIN {FS = ":.*?## "}; {printf "  %-10s %s\n", $$1, $$2}'

install: ## Install dependencies
	$(BUN) install --frozen-lockfile

lint: ## Run linter
	$(BUN) run lint

typecheck: ## Run TypeScript check
	$(BUN) run typecheck

test: ## Run tests
	$(BUN) run test

test-fast: ## Run tests with scaled timeouts
	$(BUN) run test:fast

build: typecheck ## Build check (no emit, same as typecheck)

pack-check: ## Verify packed files
	$(BUN) run pack-check

ci: install lint build test-fast ## Run CI steps locally

clean: ## Remove dependencies
	rm -rf node_modules
