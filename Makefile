# Canonical human/agent interface for OpenReel. Only targets that currently work
# are exposed here; see docs/architecture/repository-structure.md for areas that
# are not implemented yet.

SHELL := /bin/bash
.DEFAULT_GOAL := help

NODE_VERSION := $(shell cat .nvmrc)

# The PDS is a separate Compose file with its own env file, because Compose
# interpolates every service in a file regardless of profile and the PDS declares
# required secrets. 'make up-core' therefore never parses it.
COMPOSE_FULL := docker compose -f compose.yaml -f infra/pds/compose.yaml \
	--env-file .env --env-file infra/pds/.env

.PHONY: help
help: ## Show available targets
	@grep -hE '^[a-zA-Z0-9_-]+:.*?## ' $(MAKEFILE_LIST) \
		| awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-16s\033[0m %s\n", $$1, $$2}'

.PHONY: bootstrap
bootstrap: check-tools ## Install workspace dependencies
	pnpm install --frozen-lockfile
	@test -f .env || { cp .env.example .env; echo "Created .env from .env.example"; }
	@test -f infra/pds/.env || { cp infra/pds/.env.example infra/pds/.env; echo "Created infra/pds/.env"; }

.PHONY: check-tools
check-tools: ## Verify required system prerequisites
	@fail=0; \
	command -v node >/dev/null 2>&1 || { echo "MISSING: node (need $(NODE_VERSION); see .nvmrc)"; fail=1; }; \
	if command -v node >/dev/null 2>&1; then \
		have=$$(node --version | sed 's/^v//'); \
		want=$$(cut -d. -f1 <<< "$(NODE_VERSION)"); \
		[[ "$$(cut -d. -f1 <<< "$$have")" == "$$want" ]] || { echo "WRONG VERSION: node $$have, need $$want.x (run 'nvm use')"; fail=1; }; \
	fi; \
	command -v corepack >/dev/null 2>&1 || { echo "MISSING: corepack (ships with Node; 'npm i -g corepack@latest')"; fail=1; }; \
	command -v docker >/dev/null 2>&1 || { echo "MISSING: docker (needed for 'make up')"; fail=1; }; \
	if ! pnpm --version >/dev/null 2>&1; then \
		echo "BROKEN: corepack cannot activate the pinned pnpm."; \
		echo "  Corepack <=0.29 ships expired npm signing keys and fails to resolve versions."; \
		echo "  Fix with:  npm install -g corepack@latest"; \
		echo "  Or bypass once:  COREPACK_INTEGRITY_KEYS=0 pnpm install --frozen-lockfile"; \
		fail=1; \
	fi; \
	if [[ $$fail -eq 0 ]]; then echo "All required tools present."; else \
		echo ""; echo "Fix the items above, then re-run 'make bootstrap'."; exit 1; fi

.PHONY: check
check: format-check lint typecheck test lex-check ## Run all pre-PR checks

.PHONY: format
format: ## Apply Prettier formatting
	pnpm run format

.PHONY: format-check
format-check: ## Verify Prettier formatting
	pnpm run format-check

.PHONY: lint
# Type-aware ESLint resolves @openreel/service-core through its package.json
# exports, which point at dist/. typecheck and test get that build via turbo's
# ^build dependency; eslint runs at the root, so it needs the build explicitly
# or a fresh clone fails with "type that could not be resolved".
lint: build ## Run ESLint
	pnpm run lint

.PHONY: typecheck
typecheck: ## Typecheck every workspace package
	pnpm run typecheck

.PHONY: test
test: ## Run unit tests across the workspace
	pnpm run test

.PHONY: build
build: ## Compile every workspace package
	pnpm run build

.PHONY: dev
dev: ## Run services in watch mode
	pnpm run dev

.PHONY: lex
lex: ## Validate Lexicons and regenerate packages/lexicons/src/generated
	pnpm --filter @openreel/lexicons run lex

.PHONY: lex-check
lex-check: ## Validate Lexicons and fail if generated bindings are stale
	pnpm --filter @openreel/lexicons run lex:check

.PHONY: up
up: pds-secrets ## Build and start the whole stack, then report status
	$(COMPOSE_FULL) up -d --build
	@$(MAKE) --no-print-directory wait
	@$(MAKE) --no-print-directory status

.PHONY: up-core
up-core: ## Start everything except the PDS (no PDS secrets required)
	docker compose up -d --build
	@echo
	@echo "Started without the PDS, so 'make status' will report it down."
	@echo "Use 'make up' for the full stack."

.PHONY: wait
wait: ## Block until containers finish starting (used by 'make up')
	@for i in $$(seq 1 60); do \
		health=$$($(COMPOSE_FULL) ps --format '{{.Health}}' 2>/dev/null | tr '\n' ' '); \
		case "$$health" in *starting*|"") sleep 2 ;; *) break ;; esac; \
	done

.PHONY: status
status: ## Print local service status (admin page: http://localhost:3003)
	@scripts/status.sh

.PHONY: pds-secrets
pds-secrets: ## Generate local PDS development secrets
	@infra/pds/scripts/generate-secrets.sh

.PHONY: pds-logs
pds-logs: ## Follow PDS logs
	$(COMPOSE_FULL) logs -f pds

.PHONY: demo-pds-event
demo-pds-event: ## Create a sample PDS profile and show it at the backend consumer
	node scripts/demo-pds-event.mjs

.PHONY: seed-videos
seed-videos: ## Upload demo videos to the PDS and wait until they play in the feed
	node scripts/seed-videos.mjs

.PHONY: seed-likes
seed-likes: ## Like the feed's videos from demo accounts so Popular has an order
	node scripts/seed-likes.mjs

.PHONY: migrate-account
migrate-account: ## Move MIGRATE_HANDLE from OLD_PDS_URL to NEW_PDS_URL (run twice: token, then PLC_TOKEN=)
	node scripts/migrate-account.mjs

.PHONY: takedown
takedown: ## Take down SUBJECT (a DID or AT-URI) on the PDS and AppView; REVERSE=1 lifts it
	node scripts/takedown.mjs

.PHONY: delete-account
delete-account: ## DESTRUCTIVE: delete account DID= (CONFIRM= the same DID) on the PDS and wait for the AppView purge
	node scripts/delete-account.mjs

.PHONY: seed-views
seed-views: ## Watch and like a few videos from demo accounts so Trending has an order
	node scripts/seed-views.mjs

.PHONY: smoke
smoke: ## Check a running deployment end to end from outside (PUBLIC_URL, default local)
	node scripts/smoke.mjs

.PHONY: e2e-upload
e2e-upload: ## Post one clip and time it through indexing, transcoding, and playback
	node scripts/e2e-upload.mjs

# System checks from the testing plan (docs/testing/README.md). The stalled
# case and pds2 drive local containers, so they are for 'make up' only.
.PHONY: e2e-upload-stalled
e2e-upload-stalled: ## Local: stop the media worker, post a clip, and pass only if it never becomes playable
	$(COMPOSE_FULL) stop media
	E2E_EXPECT_UNPLAYABLE=1 E2E_TIMEOUT_SECONDS=$${E2E_TIMEOUT_SECONDS:-60} node scripts/e2e-upload.mjs; \
		status=$$?; $(COMPOSE_FULL) start media; exit $$status

.PHONY: perf-upload
perf-upload: ## Time upload/processing/total for 3 s and 30 s clips, with 0 and 3 queued (PERF_OUT)
	node scripts/perf-upload.mjs

.PHONY: interop
interop: ## Write video.post records with a plain XRPC client and check indexing (PDS2_URL: second PDS)
	node scripts/interop.mjs

PDS2_COMPOSE := $(COMPOSE_FULL) -f scripts/interop/pds2.compose.yaml

.PHONY: pds2-up
pds2-up: ## Local: start a throwaway second PDS on 127.0.0.1:PDS2_PORT (default 3010) for 'make interop'
	PDS2_JWT_SECRET=$$(openssl rand -hex 16) PDS2_ADMIN_PASSWORD=$$(openssl rand -hex 16) \
	PDS2_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX=$$(openssl ecparam -name secp256k1 -genkey -noout -outform DER \
		| tail -c +8 | head -c 32 | xxd -p -c 32) \
	$(PDS2_COMPOSE) up -d --wait pds2

.PHONY: pds2-down
pds2-down: ## Local: remove the second PDS and its data
	PDS2_JWT_SECRET=unused PDS2_ADMIN_PASSWORD=unused PDS2_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX=unused \
	$(PDS2_COMPOSE) rm -sfv pds2

.PHONY: down
# --remove-orphans also removes the PDS, which is defined in infra/pds and so is
# an orphan relative to compose.yaml alone. Without it the PDS survives.
down: ## Stop every container in the project, keep volumes
	docker compose down --remove-orphans

# Python classifier (services/classifier, ADR-0013). Separate from 'check'
# because it needs uv (https://docs.astral.sh/uv/) rather than pnpm; CI runs
# it as its own job. Tests that need the exported model or TEST_DATABASE_URL
# skip without them.
CLASSIFIER_UV := cd services/classifier && uv

.PHONY: classifier-check
classifier-check: ## Lint, format-check, and test the Python classifier (needs uv)
	@command -v uv >/dev/null 2>&1 || { echo "MISSING: uv (https://docs.astral.sh/uv/)"; exit 1; }
	$(CLASSIFIER_UV) sync --frozen
	$(CLASSIFIER_UV) run ruff check .
	$(CLASSIFIER_UV) run ruff format --check .
	$(CLASSIFIER_UV) run pytest

.PHONY: classifier-format
classifier-format: ## Apply Ruff formatting and fixes to the classifier
	$(CLASSIFIER_UV) run ruff format .
	$(CLASSIFIER_UV) run ruff check --fix .

.PHONY: classifier-model
classifier-model: ## Export the classifier's ONNX model to services/classifier/.models (downloads PyTorch)
	$(CLASSIFIER_UV) sync --frozen --group export
	$(CLASSIFIER_UV) run python scripts/export_model.py .models

# AWS CDK app (infra/, ADR-0007). Synth needs no credentials; diff reads the
# deployed stacks, so it uses the AWS profile in the environment (AWS_PROFILE).
# Deploying is a human step; see infra/README.md.
.PHONY: infra-synth
infra-synth: ## Synthesize the AWS CDK app into infra/cdk.out (no AWS access)
	pnpm --filter @openreel/infra run synth

.PHONY: infra-diff
infra-diff: ## Compare the AWS CDK app with what is deployed (needs AWS_PROFILE)
	pnpm --filter @openreel/infra run diff

# Backups of the AWS host (#111): run on the host through SSM with the
# operator's credentials (AWS_PROFILE). infra/README.md has the procedure.
.PHONY: aws-plc-token
aws-plc-token: ## Print the PLC token the AWS PDS issued to DID= for migrate-account (needs AWS_PROFILE)
	infra/scripts/host-run.sh infra/aws/scripts/plc-token.sh DID=$(DID) SERVICE=$(or $(SERVICE),pds)

.PHONY: aws-reports
aws-reports: ## List the newest user reports Ozone received on AWS (LIMIT=25; needs AWS_PROFILE)
	infra/scripts/host-run.sh infra/aws/scripts/reports.sh LIMIT=$(or $(LIMIT),25)

.PHONY: aws-backup
aws-backup: ## Back up the AWS host's PDS, PLC, and AppView data to S3 (needs AWS_PROFILE)
	infra/scripts/host-run.sh infra/aws/scripts/backup.sh \
		BACKUP_PREFIX=dev/$$(date -u +%Y-%m-%dT%H%M%SZ)

.PHONY: aws-restore
aws-restore: ## DESTRUCTIVE: replace the AWS host's data with BACKUP=<prefix> (needs AWS_PROFILE)
	@test -n "$(BACKUP)" || { echo "usage: make aws-restore BACKUP=dev/<timestamp>" >&2; exit 1; }
	@read -r -p "Replace every account and post on the AWS host with $(BACKUP)? Type the prefix to confirm: " answer; \
		test "$$answer" = "$(BACKUP)" || { echo "Not confirmed." >&2; exit 1; }
	infra/scripts/host-run.sh infra/aws/scripts/restore.sh BACKUP_PREFIX=$(BACKUP)

# Database migrations (packages/db, ADR-0003). Migrations are an explicit step,
# not run at service or container start. DATABASE_URL is taken from the
# environment, else .env, else derived from the POSTGRES_* values so it always
# matches the Compose database from the host side.
ifndef DATABASE_URL
DATABASE_URL := $(shell set -a; [[ -f .env ]] && . ./.env; echo "$${DATABASE_URL:-postgres://$${POSTGRES_USER:-openreel}:$${POSTGRES_PASSWORD:-openreel_dev}@localhost:$${POSTGRES_PORT:-5432}/$${POSTGRES_DB:-openreel}}")
endif
export DATABASE_URL

.PHONY: db-migrate
db-migrate: db-build ## Apply pending database migrations (DATABASE_URL)
	node packages/db/dist/cli.js migrate

.PHONY: db-status
db-status: db-build ## List database migrations and whether each is applied
	node packages/db/dist/cli.js status

.PHONY: db-reset
db-reset: db-build ## DESTRUCTIVE: drop all tables via down migrations, re-apply (local only)
	node packages/db/dist/cli.js reset

.PHONY: db-build
db-build:
	@pnpm --filter @openreel/db run build >/dev/null

.PHONY: clean
clean: ## Remove build output and caches
	rm -rf .turbo services/*/dist services/*/.turbo infra/cdk.out
