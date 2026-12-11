# Repository Guidelines

## Project Structure & Architecture

- `src/` contains strict TypeScript. `bot.ts` owns the command queue and central 20-Hz heartbeat; `state.ts` and `world.ts` manage position, chunks, and coverage. `chunk-worker.ts` decodes chunks off the main thread.
- `pathfinder.ts` provides shared planning for previews and navigation. `terrain.ts` handles collisions; `navigation.ts` handles movement. Keep previews free of movement and position changes.
- `web.ts` contains the HTTP/SSE server and serves the web UI at `/`. The UI lives in `ui/` (Preact, `@preact/signals`, Vite, Tailwind v4, DaisyUI 5, strict TSX); `pnpm build` writes it to `dist/web-ui/`. `src/ui/viewer.js` is the 3D viewer, bundled to `dist/ui/viewer/` by `scripts/build-viewer.cjs`.
- `test/*.test.cjs` contains the Node tests, `ui/**/*.test.tsx` the UI tests (Vitest, happy-dom); `test/fixtures/` holds captured protocol data. `scripts/` contains compatibility, probe, smoke-test, and build helpers. `docs/` contains architecture, compatibility, and publication guidance.
- `patches/` contains required dependency patches. `dist/` and `data/` are generated or local output.

## Build, Test, and Development Commands

Use Node.js 24 and pnpm 11.25.0.

- `pnpm install --frozen-lockfile`: install pinned, patched dependencies.
- `pnpm build`: compile TypeScript into `dist/`.
- `pnpm test`: compile and run the Node.js and UI test suites.
- `pnpm dev:ui`: Vite dev server for `ui/`, forwarding `/api` and `/viewer` to a running bot (`BOT_URL`, default `http://127.0.0.1:3000`).
- `pnpm build` followed by `node --test test/web.test.cjs`: run focused tests.
- Copy `.env.example` to `.env`, then run `node --env-file=.env dist/main.js`. `pnpm start` uses existing environment variables; it does not load `.env`.
- `pnpm check:compatibility`: check dependency/protocol compatibility.
- `docker compose pull`, then `docker compose up -d`: fetch and run the GHCR image selected by `BOT_IMAGE` in `.env`.

## Coding Style & Naming

Use two-space indentation, single quotes, camelCase identifiers, PascalCase classes/types, and descriptive kebab-case filenames. Follow existing semicolon usage. No formatter or linter is configured. Keep bot logic separate from HTTP handlers and reuse the shared planner and terrain model.

## Brain-Readiness Rules

A future LLM/Utility-AI "brain" will drive the bot through a fixed action catalog (plan, milestones and behaviour rules: `docs/GEHIRN.md`). New capabilities must stay pluggable:

- Each capability runs as a job under the shared scheduler and resolves to a structured `JobResult` (`status`, machine-readable `reason`, German `message`, optional `data`); no free-text-only reporting.
- Each capability is registered in the action catalog (name, JSON schema, minimum role, handler) and reached from chat and web through it, never through a private path.
- Each capability emits its relevant state changes as typed events.
- No capability bypasses the rule check; forbidden actions resolve with `reason: 'forbidden'`.
- New modes implement `ModeJob` and register with the `JobScheduler` (`src/jobs.ts`); they end with a `JobResult`. Until the catalog, events or rules exist (milestones M2–M4), build other new capabilities so they can be hooked in without rework: a promise with a structured result and token-based cancellation.

## Testing Guidelines

Tests use `node:test` and `node:assert/strict`. Name files `<module>.test.cjs` and describe observable behavior in test titles. Add focused regressions for changed behavior, especially unknown chunks, stale responses, cancellation, and preview isolation. No percentage coverage threshold is configured. Distinguish automated fixtures from live-server evidence; movement smoke tests move a real player.

## Commit & Pull Request Guidelines

Git history is unavailable in this checkout, so no historical message convention can be confirmed. Use short, imperative commit subjects. PRs should explain the problem, resulting behavior, validation commands, and remaining limits. Link relevant issues and include screenshots for interface changes.

## Security & Configuration

Keep `.env`, filled `config/*.env`, identities, and runtime data local. Version only the corresponding `.example` files. Preserve dependency patches, lockfile consistency, server-key pinning, and signature checks. The unauthenticated interface belongs on a trusted network. Never downgrade the server or world to resolve compatibility issues.
