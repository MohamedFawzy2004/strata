# STRATA | Distributed file storage

**TypeScript · Kubernetes · PostgreSQL · Prometheus · Grafana**

[Architecture](docs/diagrams/README.md) · [Run locally](#run-locally) · [Failure drills](docs/runbooks/failure-drills.md) · [Verification evidence](docs/evidence/README.md)

Strata is a distributed file store built as five REST services. Uploaded files are split into 1 MiB chunks,
and each chunk is stored on two of three Storage nodes and verified by SHA-256. When a node stops sending
heartbeats, the system notices within about 15 seconds and copies its chunks to the remaining nodes. A file
can still be downloaded while one node is down.

It is an individual course project for Parallel and Distributed Systems. It runs on one machine, either as
local processes or in a single-node Minikube cluster.

## Services

| Service | Port | Owns | Role |
| --- | --- | --- | --- |
| Auth | 7101 | PostgreSQL `auth` | users, Argon2id passwords, JWT access tokens, rotating refresh tokens, login throttle |
| Metadata | 7102 | PostgreSQL `metadata` | files, chunk catalog, replica locations; entry point for upload, download and delete |
| Storage ×3 | 7103 (k8s), 7110–7112 (local) | SQLite catalog + data volume per node | stores and serves chunk bytes, verifies digests, registers and heartbeats |
| Registry | 7104 | PostgreSQL `registry` | node membership, failure detection, NodeDown events through an outbox |
| Replication | 7105 | PostgreSQL `replication` | placement, repair tasks with leases, integrity scans |

Kubernetes runs 2/2/3/2/2 application pods (Auth, Metadata, Storage, Registry, Replication) and one private
database per PostgreSQL owner. Services communicate only over REST. The diagrams are in
[docs/diagrams](docs/diagrams/README.md), and the design decisions in [docs/adr](docs/adr/README.md).

The API has 24 business operations and 15 common operations (`/health`, `/ready` and `/metrics` on each of
the five services), listed in [contracts/operations.json](contracts/operations.json). One extra internal
route, **X01** (`GET /internal/chunks`, ADR 0003), is an extension and is always reported separately. Each
service's OpenAPI 3.1 document is in [contracts/openapi](contracts/openapi). Captured request and response
examples are in [docs/api/examples.md](docs/api/examples.md).

## Requirements

- Node.js 24.19 (TypeScript runs directly with type stripping; there is no build step)
- Docker (for the four local PostgreSQL containers)
- For the cluster: Minikube and kubectl ([deploy/k8s/README.md](deploy/k8s/README.md))

On Windows, if the project path contains `&`, the npm `.cmd` shims fail. The scripts call
`node node_modules/...` directly, so use `node scripts/<name>.mjs` or `npm run` as shown below.

## Run locally

```sh
npm ci
node scripts/dev-secrets.mjs      # writes strata/.env (git-ignored); never prints values
npm run dev:db:up                 # four private PostgreSQL containers
node scripts/doctor.mjs           # read-only check of the prerequisites
node scripts/dev-up.mjs           # 7 processes; --ha adds a second Registry and Replication (9)
```

Logs are written to `logs/<name>.log`. `node scripts/dev-down.mjs` stops exactly the processes it started,
and `npm run dev:db:down` stops the databases. [docs/runbooks/local-profile.md](docs/runbooks/local-profile.md)
covers ports, troubleshooting and resets.

## Test

| Command | What it checks | Needs |
| --- | --- | --- |
| `npm run typecheck` | `tsc --noEmit` across all workspaces | nothing |
| `npm run lint` | 7 project rules, including service boundaries (imports, SQL, databases) and LF formatting | nothing |
| `npm run ci:static` | workflow policy (35 checks), manifests and the static API drift check (38 checks) | nothing |
| `npm run routes:check` | every OpenAPI document against the 40 frozen operations | nothing (`--live` uses the profile) |
| `npm test` | unit tests of the shared kit and all five services (92), each against disposable databases | `dev:db:up` |
| `npm run test:integration` | tokens and refresh, node registration and epoch fencing, upload and byte-exact download, placement, ownership, chaos, controlled 503, integrity scan, delete and cleanup (14) | running profile |
| `npm run test:contract` | all 40 operations on a success and a failure path, each response validated against the OpenAPI (16) | running profile |
| `node --test --test-concurrency=1 "tests/recovery/**/*.test.ts"` | storage-2 loss: detection, repair, availability, cleanup (4) | running profile |
| `npm run schema:check` | live tables and constraints of the four PostgreSQL databases and the three Storage catalogs | running profile |
| `node scripts/gate-ops.mjs --break replication` | one database down makes only its service unready, then it recovers | running profile |

In Kubernetes, `node scripts/k8s-gate.mjs` runs the cluster checks from a probe pod inside the cluster
(workloads, data path, restarts, scaling, storage loss).

## Deploy and operate

- Kubernetes (Minikube lab): [deploy/k8s/README.md](deploy/k8s/README.md)
- Monitoring (Prometheus and Grafana, 23 panels, alerts): [deploy/monitoring/README.md](deploy/monitoring/README.md)
- CI/CD (eight stages, release bundles by digest, staging rollback): [docs/ci.md](docs/ci.md)
- Failure drills: [docs/runbooks/failure-drills.md](docs/runbooks/failure-drills.md)
- Security controls and open findings: [SECURITY.md](SECURITY.md)

## Status and evidence

[docs/evidence/README.md](docs/evidence/README.md) lists what has been verified, at which commit, and what a
single-node cluster cannot prove. The documented v1.0.0 release pipeline ran on GitHub Actions; see the evidence above for the recorded run, rollback rehearsal and commit-specific lab results. This is a single-machine educational deployment, not a production availability claim.

## Layout

```text
services/<name>/   src, migrations, test (one directory per service)
packages/kit/      shared HTTP envelope, guards, metrics, config (no domain logic)
contracts/         operations.json and the OpenAPI documents
deploy/            compose (local DBs), docker (one Dockerfile), k8s, monitoring
scripts/           local profile, gates, checks, CI helpers
tests/             integration, contract, recovery (live profile)
docs/              adr, api, diagrams, runbooks, evidence, ci.md
```
