# ADR-0003: Better Auth with the organization plugin

- Status: Accepted
- Date: 2026-12-09

## Context

Tenants need organizations, invitations and roles (owner, admin, agent_viewer). Auth.js has no organization model.

## Decision

Better Auth 1.7 mounted in apps/api at /api/auth, using our Drizzle tables (users, organizations, memberships, ...). Postgres generates ids (uuidv7). Roles are defined once in @repo/auth/permissions and shared with the web app. New sessions default to the user's oldest organization.

## Consequences

Better Auth connects as app_system (it needs cross-tenant reads such as 'list my organizations'). Observed: a failed switch to a non-member org clears the active org (fails closed; tested).
