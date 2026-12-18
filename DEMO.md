# Demonstration and setup

Run inside `strata/` in PowerShell, using a dedicated Minikube lab. The original application GitHub Actions workflow is on main. Do not run fault injection against other workloads.

## Prerequisites and first-time deployment

Node.js 24.19, Git, Docker Desktop (Linux containers), Minikube and kubectl. From the cloned submission branch:

```powershell
cd strata
npm ci
node scripts/dev-secrets.mjs
minikube start -p strata --driver=docker --memory=2600 --cpus=2 --disk-size=8g
kubectl config use-context strata
foreach ($service in @('auth','metadata','storage','registry','replication')) {
  docker build -f deploy/docker/Dockerfile --build-arg SERVICE=$service --build-arg REVISION=f440bb4 -t "strata/${service}:dev" .
  if ($LASTEXITCODE -ne 0) { throw "Docker build failed: $service" }
  minikube -p strata image load "strata/${service}:dev"
  if ($LASTEXITCODE -ne 0) { throw "Image load failed: $service" }
}
kubectl --context strata apply -f deploy/k8s/namespace.yaml
kubectl --context strata apply -f deploy/monitoring/k8s/namespace.yaml
node scripts/k8s-secrets.mjs | kubectl --context strata apply -f -
kubectl --context strata apply -k deploy/k8s
kubectl --context strata apply -k deploy/monitoring
kubectl --context strata -n strata get pods
kubectl --context strata -n strata-monitoring get pods
```

Wait for all 15 application/database pods and both monitoring pods to be Ready. On the existing lab, start Docker Desktop and run `minikube -p strata start` instead of rebuilding unless necessary. Verify the current context is strata. Never share the generated .env.

## Live demonstration

In terminal 2, open Grafana (read-only anonymous viewer):

```powershell
kubectl --context strata -n strata-monitoring port-forward --address 127.0.0.1 svc/grafana 13000:3000
```

Browse http://127.0.0.1:13000, open Strata distributed storage overview, select Last 15 minutes and refresh every 5 seconds.

In terminal 1:

```powershell
New-Item -ItemType Directory -Force logs | Out-Null
node scripts/k8s-gate.mjs --steps inventory,flow --state logs/demo-state.json
node scripts/k8s-gate.mjs --steps storage-loss --state logs/demo-state.json
node scripts/k8s-gate.mjs --steps scaling --state logs/demo-state.json
node scripts/k8s-gate.mjs --steps monitoring
```

1. Upload a 5 MiB + 17-byte fixture. Show the 201 response and byte-exact download.
2. Show the six chunks (five 1 MiB chunks and one 17-byte chunk), twelve locations and two copies each.
3. Stop storage-2 using the controlled storage-loss step.
4. Show DOWN detection, four repaired chunks and identical SHA-256 while storage-2 is absent; then show rejoin and stale-copy cleanup.
5. During the monitoring step, point out the latency and error spike and the recovery of under-replicated chunks.
6. The monitoring step injects 400 ms latency and 30% errors, then clears the rules and tests a node loss.
7. Show the [successful pipeline](https://github.com/MohamedFawzy2004/strata/actions/runs/50010978075) and [rollback drill](https://github.com/MohamedFawzy2004/strata/actions/runs/50012680190).
8. Explain the authenticated read test during Metadata scaling 2 -> 4 -> 2.

## Extra Kubernetes checks

```powershell
node scripts/k8s-gate.mjs --steps inventory,flow,restart,container-exit,persistence,readiness,scaling,storage-loss
```

The full gate checks automatic restart, PVC persistence, readiness blocking traffic and horizontal scaling. Run separately from the monitoring drill. After an interrupted test, restore the lab:

```powershell
node scripts/k8s-gate.mjs --steps restore,inventory
```

The state file contains test credentials; keep it private. Clean only the demo file when finished with the demonstration:

```powershell
node scripts/k8s-gate.mjs --steps cleanup --state logs/demo-state.json
```

See [application demo runbook](strata/docs/runbooks/demo.md), [local profile](strata/docs/runbooks/local-profile.md) and [monitoring setup](strata/deploy/monitoring/README.md) for more detail.
