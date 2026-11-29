# 0008. The first milestone is for an organization

Status. Accepted on 2026-11-29 by the maintainer.

## Context

ag-os can serve one person on one machine or an organization. Starting with one person would give a demo sooner. The maintainer chose the organization.

## Decision

Sign-in through the identity provider of the organization, roles, admin policy, and the audit log belong to the first milestone. Every row has an org from the first migration.

## Consequences

- The kernel is multi-tenant in its data model from the start, so nothing has to be rebuilt for it.
- The first thing a person can try arrives later than a single-user version would.
- A single-user mode exists only as a development flag on the loopback address.
