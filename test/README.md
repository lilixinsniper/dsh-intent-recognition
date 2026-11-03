# Tests

All suites load `lib/index.js` directly (run `pnpm build` first) with a mock
Cordis context — no DSH install needed.

## With PostgreSQL (127.0.0.1:54329, pgvector)

    node test/smoke.mjs        # full five-layer pipeline, advanced edition (db `dsh_intent`)
    node test/basic-mode.mjs   # basic-edition lifecycle: local CRUD/predict/Excel,
                               # upgrade migration, idempotent re-migration, downgrade
                               # (creates its own db `dsh_intent_basic`)

smoke.mjs serves the management API on port 18081 and runs the pipeline against
mock model endpoints on 18082. Edit the DSN at the top of each file if your
PostgreSQL lives elsewhere.

## Without any database

    node test/connection.mjs       # edition resolution: basic fallback, advanced-degraded
                                   # 503 guard, downgrade self-recovery
    node test/cordis-load.mjs      # real Cordis host integration (tools, routing, prompts)
    node test/client-contract.mjs  # client bundle slot-registration contract
