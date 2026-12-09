# ADR-0002: Fastify for the API

- Status: Accepted
- Date: 2026-12-09

## Context

We need a REST API with OpenAPI docs and fast webhook endpoints. Candidates: Fastify, NestJS.

## Decision

Fastify 5 with fastify-type-provider-zod and @fastify/swagger. Zod schemas validate requests and generate OpenAPI.

## Consequences

No DI container; wiring is explicit function arguments (buildServer(deps)), which also makes tests simple.
