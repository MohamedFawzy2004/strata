# Demonstration

The eight actions of the final demonstration (assignment section 9), run on the Minikube lab. Every command
below is a tested script or a plain `kubectl` call; nothing here is staged or replayed. Each gate step runs
its HTTP checks inside the cluster through the real Services and exits non-zero if a check fails.

Actions 1-4 and 8 run as separate commands that share one test file. The first command creates a disposable
test account, uploads the file and writes the account and file id to `logs/demo-state.json` (`logs/` is
git-ignored; nothing in it is printed). The later commands read it back with `--state`. Without `--state`
those steps stop at once with `needs the test file from "flow"`.

| # | Action | Command | What the audience sees |
| --- | --- | --- | --- |
| 1 | File upload | `node scripts/k8s-gate.mjs --steps inventory,flow --state logs/demo-state.json` | 11 application pods and 4 databases Ready; register 201, upload 201, download byte-exact |
| 2 | Chunk distribution across the 3 nodes | same output, line `6 chunks, 2 replicas each` | each pair names the two Storage ordinals holding a chunk, e.g. `01 12 02 ...` |
| 3 | Node failure | `node scripts/k8s-gate.mjs --steps storage-loss --state logs/demo-state.json` | storage-2 scaled away; Registry records one DOWN transition about 15 s after the last heartbeat |
| 4 | Auto re-replication | same output | NodeDown repairs SUCCEEDED; every affected chunk back on two live nodes; download still byte-exact; storage-2 rejoins with a new epoch and its stale copies are removed |
| 5 | Metrics spike (Grafana) | Grafana dashboard *Strata · distributed storage overview*, during step 6 | request rate, latency percentiles and errors move together on one time axis; under-replicated chunks rise and return to 0 |
| 6 | Chaos injection | `node scripts/k8s-gate.mjs --steps monitoring` | about 4.5 minutes of traffic; 400 ms latency on storage-1 and a 30% error rate on storage-0, then reset; then a node loss. Prometheus confirms each effect and the recovery |
| 7 | CI pipeline run | the latest run of `.github/workflows/pipeline.yml` on GitHub | eight stages: lint, unit, integration, build, push to GHCR, staging deploy, smoke test, release tag |
| 8 | Kubernetes scaling | `node scripts/k8s-gate.mjs --steps scaling --state logs/demo-state.json` | Metadata 2 → 4 → 2 with authenticated reads running throughout and none failing |

## Before the audience arrives

1. Start Docker Desktop from the Start menu (not from a terminal that will be closed).
2. Start the cluster and check it:

   ```sh
   minikube -p strata start
   kubectl --context strata -n strata get pods
   kubectl --context strata -n strata-monitoring get pods
   ```

   Expect 15 pods `1/1 Running` in `strata` (11 application pods, 4 databases) and Prometheus and Grafana in
   `strata-monitoring`.
3. Open Grafana in a second terminal and sign in (the password is in the `grafana-admin` Secret, never on
   screen):

   ```sh
   kubectl --context strata -n strata-monitoring port-forward --address 127.0.0.1 svc/grafana 13000:3000
   ```

   Browse to `http://127.0.0.1:13000`, open the dashboard, set the range to *Last 15 minutes* and refresh
   to 5 s.
4. Wait until the repair queue is quiet. After a cluster restart the Replication Service works through a
   backlog for a few minutes; the gate still passes during it, but the panels are calmer once it is done:

   ```sh
   node scripts/k8s-gate.mjs --steps inventory
   ```

## Short flow (about 10 minutes)

Run actions 1-2, 3-4, 8 and 6 in that order while Grafana stays visible, then show action 7 in the browser.
Action 1 always comes first: it uploads a new file, so a second rehearsal again has chunks on storage-2 to
lose and repair (an old state file would point at a file already moved off storage-2).
Between commands, `kubectl --context strata -n strata get pods -o wide` shows the pod changes as they
happen.

## Extended flow (questions, about 10 more minutes)

| Topic | Command |
| --- | --- |
| Automatic restart | `node scripts/k8s-gate.mjs --steps restart,container-exit --state logs/demo-state.json` |
| Readiness failure blocks traffic | `node scripts/k8s-gate.mjs --steps readiness` |
| Data survives pod recreation (PVCs) | `node scripts/k8s-gate.mjs --steps persistence --state logs/demo-state.json` |
| Everything in one run (about 5 minutes, its own test file) | `node scripts/k8s-gate.mjs` |
| The objects behind it | `kubectl --context strata -n strata get statefulset,deploy,svc,pvc,configmap` |

## If something goes wrong

| Symptom | Recovery |
| --- | --- |
| A pod is not Ready before the demo | `kubectl --context strata -n strata rollout restart deploy/<service>`; wait for `rollout status` |
| A step fails | The gate prints the failing check and its cause, then its `## restore` section scales every workload back to its normal count (Storage 3, Metadata 2, every database 1) and disables any chaos rule before it exits. Re-run `--steps inventory` to show the lab is whole |
| A step was stopped with Ctrl+C | Ctrl+C ends the process before its restore runs. Run `node scripts/k8s-gate.mjs --steps restore,inventory`: it puts the replica counts back, disables chaos rules and checks the lab |
| `needs the test file from "flow"` | Run action 1 again (it writes `logs/demo-state.json`), then repeat the command with `--state logs/demo-state.json` |
| Grafana shows no data | Check the port-forward is still running and the time range covers now |

Faults are limited to the lab namespace. The probe pod the gate uses is a test harness, created and deleted
by the script. After the demonstration, `node scripts/k8s-gate.mjs --steps cleanup --state logs/demo-state.json`
deletes the demo file and checks that every replica left the Storage nodes; then delete `logs/demo-state.json`.
The disposable test account stays in the Auth database (the API has no account deletion).
