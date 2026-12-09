# ADR-0011: Knowledge base retrieval with Postgres full-text search

- Status: Accepted (implemented in Phase 3)
- Date: 2026-12-09

## Context

get_business_info needs retrieval over a small owner-provided knowledge base.

## Decision

kb_chunks with a generated tsvector column and a GIN index; websearch_to_tsquery, top 4. A short business summary is also part of the prompt.

## Consequences

No embeddings vendor. pgvector can be added behind the same tool later.
