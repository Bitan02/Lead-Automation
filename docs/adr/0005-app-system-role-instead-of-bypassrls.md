# ADR-0005: app_system role with explicit policies instead of BYPASSRLS

- Status: Accepted
- Date: 2026-12-09

## Context

Some work is cross-tenant by nature: routing an inbound SMS to its tenant, the outbox relay, the scheduler sweep, Better Auth. Managed Postgres hosts (Neon, Supabase) may not allow granting BYPASSRLS, and SECURITY DEFINER functions spread privileged SQL around.

## Decision

A separate login role app_system with an explicit permissive policy on every table. It is used only through withSystem(), for scans that then switch to withTenant() per row. Supersedes the SECURITY DEFINER lookup in the Phase 0 plan.

## Consequences

Works on any Postgres host. The system connection must stay confined to a few call sites; code review and lint enforce this.
