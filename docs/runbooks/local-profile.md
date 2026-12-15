# Local profile

Seven Node processes against four PostgreSQL containers. Everything binds to 127.0.0.1.

| Process | Port | Log |
| --- | --- | --- |
| auth | 7101 | `logs/auth.log` |
| metadata | 7102 | `logs/metadata.log` |
| registry | 7104 | `logs/registry.log` |
| replication | 7105 | `logs/replication.log` |
| storage-1, storage-2, storage-3 | 7110, 7111, 7112 | `logs/storage-N.log` |
| PostgreSQL auth, metadata, registry, replication | 55441, 55442, 55444, 55445 | `docker compose logs` |

Storage data lives in `data/storage-N/` (a `catalog.sqlite` plus chunk files). `data/` and `logs/` are
git-ignored.

## Start

```sh
node scripts/dev-secrets.mjs   # once; keeps an existing .env and only adds missing names
npm run dev:db:up
node scripts/doctor.mjs        # explains anything that would stop the profile from starting
node scripts/dev-up.mjs        # --ha: also a second Registry and Replication; --only auth,metadata: a subset
```

Check it:

```sh
curl -s http://127.0.0.1:7102/ready            # 200 with {"success":true,...}
node scripts/routes-check.mjs --live           # 40 operations, problems=0
```

A service answers 503 `NOT_READY` until its migrations are applied (ADR 0006). Storage nodes appear UP in
`GET /nodes` (Registry) a few seconds after they start.

## Stop

```sh
node scripts/dev-down.mjs      # stops only the PIDs in logs/dev-pids.json
npm run dev:db:down            # stops the containers and keeps their volumes
```

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `Missing AUTH_DB_PASSWORD; run node scripts/dev-secrets.mjs` | No `.env`. Run the command. |
| `ECONNREFUSED 127.0.0.1:5544x` | The databases are not running. Start Docker, then `npm run dev:db:up`. |
| `EADDRINUSE` on restart | A previous process is still exiting. Wait a few seconds, or run `dev-down` first. |
| npm scripts fail with a path error on Windows | The npm `.cmd` shims break on paths with `&`. Run `node scripts/<name>.mjs` directly. |
| Uploads get 503 `BUSY` | Per-pod transfer limit (16) or per-user limit (4) reached. Retry after `Retry-After`. See `SECURITY.md`. |
| Uploads get 503 `INSUFFICIENT_NODES` | Fewer than two Storage nodes are UP. Check `logs/storage-N.log` and `GET /nodes`. |

## Reset

Stop the profile, then delete `data/storage-*` to empty the Storage nodes. To reset a database, use the
unit-test pattern (disposable databases) instead of editing the shared one. Removing the compose volumes
deletes every local user and file, so do it deliberately.
