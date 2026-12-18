# Kubernetes deployment (Minikube lab)

Namespace `strata`. 11 application pods plus 4 private databases:

| Workload | Kind | Pods | Service | Storage |
| --- | --- | --- | --- | --- |
| auth | Deployment | 2 | ClusterIP `auth:7101` | none |
| metadata | Deployment | 2 | ClusterIP `metadata:7102` | none |
| registry | Deployment | 2 | ClusterIP `registry:7104` | none |
| replication | Deployment | 2 | ClusterIP `replication:7105` | none |
| storage | StatefulSet | 3 | headless `storage` (ordinal DNS `storage-N.storage.strata.svc.cluster.local:7103`) | PVC `data-storage-N` (512Mi) |
| auth-db, metadata-db, registry-db, replication-db | StatefulSet | 1 each | headless `<svc>-db:5432` | PVC `data-<svc>-db-0` (256Mi) |

Files:

- `namespace.yaml`: namespace with Pod Security `restricted` enforced.
- `<service>/deployment.yaml`: the Deployment (two replicas); for `storage`, the StatefulSet (three pods,
  one PVC each). The file keeps the name the assignment asks for.
- `<service>/service.yaml`: the ClusterIP Service; for `storage`, a headless one (`type: ClusterIP` with
  `clusterIP: None`) that gives each node a stable DNS name. A StatefulSet needs this governing Service for
  its `storage-N.storage` names; Metadata and the Registry address one node at a time, so a load-balanced
  virtual IP would have no user.
- `<service>/configmap.yaml`: plain settings.
- `<service>/secret.yaml`: the shape of that service's Secrets, placeholders only. Not applied; see below.
- `<service>/database.yaml`: the private PostgreSQL of auth, metadata, registry and replication.
- `kustomization.yaml`: applies the above (not the Secret templates) and pins image tags.

`node scripts/ci/check-manifests.mjs` fails if a service folder lacks one of the four files or a template
holds anything but `<placeholder>` values.

## Secrets

Secrets are generated from `strata/.env` and piped to kubectl. Nothing is written to disk:

```sh
node scripts/k8s-secrets.mjs | kubectl --context strata apply -f -
```

Each Secret holds only its owner's credentials: its own `DATABASE_URL`, its own `STRATA_SELF_TOKEN`
and the tokens of the callers it accepts. Database passwords live only in the `<svc>-db` Secret and
inside the owner's `DATABASE_URL`.

## Runbook

```sh
# 1. cluster (lab sizing: no global WSL change)
minikube start -p strata --driver=docker --memory=2600 --cpus=2 --disk-size=8g

# 2. images (built on the host from a clean checkout, then loaded into the cluster node)
#    REVISION labels each image with the commit it was built from (org.opencontainers.image.revision).
rev=$(git rev-parse --short HEAD)
for s in auth metadata registry replication storage; do
  docker build -f deploy/docker/Dockerfile --build-arg SERVICE=$s --build-arg REVISION=$rev -t strata/$s:dev .
done
minikube -p strata image load strata/auth:dev strata/metadata:dev strata/registry:dev \
  strata/replication:dev strata/storage:dev postgres:17-alpine

# 3. deploy
kubectl --context strata apply -f deploy/k8s/namespace.yaml
node scripts/k8s-secrets.mjs | kubectl --context strata apply -f -
kubectl --context strata apply -k deploy/k8s

# 4. verify (in-cluster probe pod; see the script header for the fault steps)
node scripts/k8s-gate.mjs
```

## Design notes

- **Probes:** a startup probe and a liveness probe on `/health` (process alive), and a readiness
  probe on `/ready` (own database and required peers only). A service whose database is down
  leaves its Service's endpoints but is not restarted.
- **Graceful shutdown:** on SIGTERM, `/ready` returns 503 for `DRAIN_MS` (5 s; 3 s for Storage)
  while in-flight requests finish. Then the server closes, within the 20 s grace period.
- **Rolling updates:** `maxUnavailable: 0, maxSurge: 1`, so capacity never drops below two pods.
- **Security:** non-root (uid 1000; postgres uid 70), read-only root filesystem for the services,
  all capabilities dropped, no privilege escalation, RuntimeDefault seccomp, and no service-account
  token mounted.
- **Resources:** requests sized for the lab (80Mi/25m per service pod). Memory limits are 256Mi
  (384Mi for Metadata, which buffers uploads up to 32 MiB) and 192Mi for each database.
- **Storage identity:** `NODE_ID` comes from the pod name and `BASE_URL` from its ordinal DNS name.
  Registry's `NODE_URLS` allow-list must match it exactly, or registration is refused.

## Known limitation: one operator token

Metadata, Registry, Replication and Storage verify the same `OPERATOR_TOKEN`. A compromised pod of
any of them reveals a credential that the other three also accept. Auth has no operator endpoints
and does not receive it. A stronger design would store only a hash of the token in each service (verify-only)
or give each service its own operator token.
