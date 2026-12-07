# ADR 0001 — Hexagonal architecture and source layout

- **Status:** Accepted (2026-12-07). Keep it pragmatic: no abstraction without a concrete need.
- **Date:** 2026-12-07
- **Related:** [architecture.md](../architecture.md), CLAUDE.md (architecture rules)

## Context

The project uses a pragmatic hexagonal architecture that combines functional programming with selective object orientation (agreed in Phase 1). The domain is small: 4 use cases sharing one financial model, derived from `orders`. The layout must:
- make the dependency rule easy to follow and to check;
- keep the domain free of Express, Drizzle, `pg` and zod;
- avoid ceremony.

## Options

| Option | Advantages | Costs |
|---|---|---|
| **A. Layer-first** (`domain/`, `application/`, `infrastructure/`, `http/`), with feature folders inside each layer | The dependency rule is visible in the folder tree and easy to enforce with a lint rule. It fits a single shared domain model. | The files of one feature are spread across layers. |
| B. Feature-first (`orders/`, `portfolio/`, …), each with its own layers | One feature lives in one folder. | Portfolio and orders share the same account model, so either the domain is duplicated or a `shared/` folder ends up holding most of it. Many folders for 4 use cases. |
| C. Flat (`services/`, `routes/`, `models/`) | Minimal structure. | Does not express ports or adapters, and the dependency rule cannot be enforced. |

## Decision

Option A.

```
src/
  domain/          pure business logic: entities, value objects, pure functions
  application/     use-case classes and ports (interfaces)
  infrastructure/  output adapters: persistence, logging, config, clock
  http/            input adapters: Express app, routes, controllers, middlewares, zod schemas
  composition-root.ts   manual dependency injection
  main.ts          process entry point
test/
  unit/  integration/  functional/  support/
```

- **Dependency rule:** `http` and `infrastructure` → `application` → `domain`. The domain imports nothing outside itself. The application imports only the domain and its own ports.
- **Enforcement:** an ESLint import-restriction rule (`no-restricted-imports`), so no extra dependency is needed.
- **Style per layer:**
  - Domain entities with invariants are classes (for example `Order`). Calculations are pure functions.
  - Use cases are classes that receive their ports through the constructor.
  - Ports are TypeScript interfaces.
  - Repositories are classes.
  - Routes, controllers and middlewares are functions.

## Consequences

- Each use case is testable with in-memory fakes of its ports.
- `composition-root.ts` is the only place that knows the concrete classes. Tests build their own composition, for example to inject faults.
- The input adapter folder is called `http/`, not `interfaces/`, to avoid confusion with TypeScript interfaces.
