.PHONY: setup build up down restart upgrade logs status shell clean dev typecheck test keys

setup:
	@if [ ! -f .env ]; then \
		cp env.example .env; \
		echo "Created .env from env.example -- edit it before running 'make up'"; \
	else \
		echo ".env already exists"; \
	fi

# Generate two random keys (PLAID_ENCRYPTION_KEY + LINK_SESSION_SECRET).
# Stdout, not .env, so you can decide where to put them.
keys:
	@echo "PLAID_ENCRYPTION_KEY=$$(openssl rand -hex 32)"
	@echo "LINK_SESSION_SECRET=$$(openssl rand -hex 32)"
	@echo "MCP_BEARER_TOKEN=$$(openssl rand -hex 32)"

build:
	docker compose build

up:
	docker compose up -d

down:
	docker compose down

restart: down up

upgrade:
	git pull
	docker compose build --pull
	docker compose up -d

logs:
	docker compose logs -f

status:
	docker compose ps

shell:
	docker compose exec plaid-mcp sh

clean:
	docker compose down -v

dev:
	npm run dev

typecheck:
	npm run typecheck

test:
	npm test
