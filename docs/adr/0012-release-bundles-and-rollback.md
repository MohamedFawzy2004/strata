# ADR 0012: Release bundles by digest, staging and rollback in one job

- Status: accepted (implemented in 04c50bb)
- Scope: CI/CD (`.github/workflows/pipeline.yml`, `scripts/ci/`)

## Context

Staging runs on an ephemeral GitHub-hosted runner with a fresh Minikube cluster. The runner keeps
nothing between runs, so it cannot remember which version was running before. Two more problems
come from the same setup:

- A mutable tag (`:latest`, `:dev`) can point at different bytes on the next pull, so a "rollback" to
  a tag may not restore the same code.
- `kubectl rollout undo` restores one workload's previous ReplicaSet only. It does not restore the
  other four services, ConfigMaps or probe settings, and a new cluster has no history to undo.

## Decision

1. **A release is a bundle**, not a tag on images. A bundle directory holds:
   - `images.lock.json`: the five images as `ghcr.io/OWNER/strata-SERVICE@sha256:...`.
   - `manifests.yaml`: every non-secret Kubernetes object rendered with those references.
   - `bundle.json`: the commit, a label, and the SHA-256 of both files.

   Secrets are never in a bundle. Their names stay the same across versions.
2. **The last GitHub release is the memory.**
   - Stage 8 attaches `strata-bundle.tar.gz` and `SHA256SUMS` to the release it creates.
   - The next run downloads the latest release's bundle and checks its checksum. That bundle is the
     known-good baseline.
   - On the very first run there is no release, so the baseline is this commit's own digests. It is
     labelled "bootstrap", and if the baseline fails, nothing is tagged.
3. **One job holds one cluster from deploy to rescue.** `scripts/ci/staging.mjs` runs these steps:
   1. Deploy the baseline, smoke it, and seed one file.
   2. Deploy the candidate and wait for real readiness (stage 6).
   3. Smoke the candidate and re-read the seeded file (stage 7).
   4. On any failure, restore the whole baseline bundle (`release.mjs rollback`). Then check that every
      pod's image ID ends with the locked digest, re-read the seeded file byte-exact, and smoke again.
4. **A rescued candidate still fails.** The script exits 1 after a successful rollback. Stage 8 only
   runs after a passing stage 7, so it never tags a rescued or failed candidate. It also refuses drill
   bundles and existing tags.
5. **The drill is harmless by construction.**
   - `--unready metadata` points only the candidate's metadata readiness probe at a path that does not
     exist.
   - With `maxUnavailable: 0`, the old pods keep serving while the new pod never becomes Ready.
   - The other four services really switch to the candidate's digests, so the rollback has to restore
     all five.
6. **StatefulSet rule.** The rollback first re-applies the pod template. If the storage rollout is still
   blocked, it replaces only the pods that are not on the bundle image, one at a time, and keeps their
   PVCs. It never deletes volumes and never resets the cluster.

## Consequences

- A rollback restores code, configuration and probes together, and is verified by digest rather than by
  tag name.
- Each bundle's schema must stay compatible with the previous one: migrations are additive and
  destructive changes wait until the old bundle can no longer be rolled back to. A failed candidate's
  migrations run against the staging database before the rollback.
- The local lab uses the same scripts: `lock-local` records image IDs instead of registry digests. This
  is how the rollback was rehearsed before any remote run.
