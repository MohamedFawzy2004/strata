# Monitoring: Prometheus and Grafana

One dashboard and one rule file serve two environments. Only the scrape configuration differs.

| Environment | How it runs | Scrape config | Open |
| --- | --- | --- | --- |
| Kubernetes lab (Minikube profile `strata`) | `kubectl apply -k deploy/monitoring`, namespace `strata-monitoring` | `prometheus/k8s.yml`: pod discovery in namespace `strata` | `kubectl -n strata-monitoring port-forward svc/grafana 13000:3000` |
| Local profile (`scripts/dev-up.mjs [--ha]`) | `npm run monitor:up` (Docker Compose, project `strata-monitoring`) | `prometheus/local.yml`: 9 static targets via `host.docker.internal` | <http://127.0.0.1:13001> |

```text
deploy/monitoring/
  kustomization.yaml            Kubernetes entry point (generates the ConfigMaps below)
  k8s/                          namespace, RBAC, Prometheus, Grafana
  compose.yaml                  local entry point
  prometheus/k8s.yml            Kubernetes scrape config
  prometheus/local.yml          local scrape config
  prometheus/rules.yml          recording rules and alerts (shared)
  grafana/provisioning/         datasource and dashboard provider (shared)
  grafana/dashboards/           strata-overview.json (generated, committed)
  grafana/build-dashboard.mjs   generator for the dashboard
```

## Kubernetes lab

```powershell
node scripts/k8s-secrets.mjs | kubectl --context strata apply -f -
```

```powershell
kubectl --context strata apply -k deploy/monitoring
```

```powershell
kubectl --context strata -n strata-monitoring port-forward --address 127.0.0.1 svc/grafana 13000:3000
```

The first command also creates `strata-monitoring/grafana-admin` from `GRAFANA_ADMIN_PASSWORD` in `.env`. Pass
`--app-only` to skip it. Grafana opens read-only for anonymous viewers. That is a lab setting, reachable only
through the local port-forward. Sign in as `admin` to administer it.

- **Discovery:** Prometheus scrapes every pod in namespace `strata` that has `prometheus.io/scrape: "true"`.
  That is the 11 application pods; the databases are not annotated. It scrapes the container port named
  `http` on the path from `prometheus.io/path`. Target labels are `service` (from
  `app.kubernetes.io/name`) and `pod`. `honor_labels: true` keeps each service's own `service` label, which
  has the same value.
- **Least privilege:** the `prometheus` ServiceAccount has one Role in namespace `strata`: `get/list/watch`
  on `pods`. It has no cluster role, cannot read Secrets and has no write verbs. Grafana mounts no token.
- **Pod Security:** the namespace enforces `restricted`. Both pods run as non-root with a read-only root
  filesystem, no capabilities and RuntimeDefault seccomp.
- **Resources:**
  - Prometheus: 128Mi requested, 384Mi limit, a 1Gi PVC, retention of 3 days or 700 MB.
  - Grafana: 128Mi requested, 320Mi limit, emptyDir data. All of Grafana's state comes from files.
  - Grafana starts with `GF_PLUGINS_PREINSTALL_DISABLED`, so it downloads nothing at start-up.
- **Changing config:** the ConfigMaps are generated with a content hash. Changing a rule, the scrape config
  or the dashboard and re-applying rolls the pod.
- **Known log line:** Grafana 12.1.0 logs `plugin table is already registered` at start-up. It comes from
  its built-in table panel and does not affect the dashboard.

## Local profile

```powershell
npm run monitor:up
```

The services bind to `127.0.0.1` on the host. Prometheus runs in Docker and reaches them through
`host.docker.internal`, so nothing is exposed on the LAN. `local.yml` sets the same `service` and `pod`
labels as Kubernetes, so the dashboard works unchanged. Prometheus is at <http://127.0.0.1:19091>.

## Dashboard

`Strata · distributed storage overview` (uid `strata-overview`) has 23 panels in five rows. Probe,
scrape and `/openapi.json` requests are excluded from traffic, latency and error panels.

| Row | Panels |
| --- | --- |
| Service level | availability (targets up), storage nodes UP, under-replicated chunks, requests/s, 5xx ratio, p95 latency |
| Traffic | request rate by service; p50/p95/p99 latency; upload and download outcomes; 4xx/5xx by service |
| Storage and replication | bytes per node; replica distribution; bytes over time; under-replicated and pending cleanup; repairs by result; open replication tasks by state |
| Membership, chaos and recovery | node health (UP/DOWN timeline); chaos rules (ACTIVE timeline); recovery timeline; heartbeats and NodeDown delivery |
| Resources | CPU and RSS per pod; scrape target health per pod |

Annotations mark DOWN transitions (red) and active chaos (amber) on every time series.

Edit `grafana/build-dashboard.mjs`, not the JSON, then run `npm run dashboard:build`. Design rules:

- The categorical palette (cyan, indigo, amber, magenta, green) passed a validator against Grafana's dark
  panel surface `#181b1f`. The checks were lightness band, chroma floor, colour-blind separation of adjacent
  hues (worst ΔE 8.8), normal-vision separation, and 3:1 contrast.
- Colour follows the service or node, never the rank.
- Each state is shown as text plus colour (UP/DOWN, ACTIVE/off), never colour alone.

Each query uses a metric name that the services export. prom-client's default process metrics carry the kit
prefix in front of their own name, for example `strata_process_process_cpu_seconds_total`.

## Alerts

`prometheus/rules.yml` evaluates the following alerts. They are visible at Prometheus `/alerts`. No
Alertmanager is deployed, so nothing is sent anywhere.

| Alert | Condition |
| --- | --- |
| `StrataStorageNodeDown` | a node is DOWN in the Registry |
| `StrataUnderReplicated` | under-replicated chunks above 0 for 2 minutes |
| `StrataTargetDown` | a pod misses scrapes for 1 minute |
| `StrataHighErrorRatio` | more than 5% 5xx responses for 2 minutes |
| `StrataNodeDownUndelivered` | a NodeDown event waits more than 1 minute for delivery |

## Verification

`node scripts/k8s-gate.mjs --steps monitoring` drives real traffic for about 4 minutes and checks that
Prometheus recorded each part of the drill:

- Traffic: uploads of 0.2–1.1 MB, downloads, and deliberate 4xx requests.
- Chaos: two rules for 45 s, 400 ms latency on storage-1 and a 30% error rate on storage-0.
- Node loss: storage-2 is absent for about 60 s.
- Results: injections, the DOWN transition, repairs, and under-replicated chunks back to 0.

The step restores the lab in a `finally` block.
