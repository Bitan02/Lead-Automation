# ADR-0004: Tenant isolation: RLS plus withTenant()

- Status: Accepted
- Date: 2026-12-09

## Context

One tenant must never read another's data, even after a coding mistake.

## Decision

Every table has row-level security. app_user (used by api and worker) only sees rows where organization_id = current_org_id(), which withTenant() sets per transaction with set_config(..., true). There is no other exported way to query tenant data, and ESLint forbids importing the raw client outside packages/db. Tests discover every table with organization_id and prove isolation.

## Consequences

Each request runs in a transaction. Forgetting withTenant() returns zero rows rather than all rows.
