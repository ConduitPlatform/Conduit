# Kubernetes setup
Conduit was created with a k8s-first approach. While it can work in docker-swarm, compose and other orchestrators, the main focus is on k8s.

We've included some basic instructions to get you started on a local k8s cluster or a cloud one.

Current setup includes:
- [Minikube](minikube.md)
- [AKS](aks.md)

Embeddings is not part of the standalone image. Helm workload
`install.embeddings.enabled` (charts repo, default `false`) deploys the
process; module convict `enabled` is a separate Core config switch. For a
disabled-by-default embeddings rollout, capability/index readiness, and
rollback (`install.embeddings.enabled=false`, retained vector/index/config/
Redis state), see [embeddings.md](../embeddings.md). No embeddings image is
published until a compatible release tag exists.

## Production notes

- `values.yaml` enables TLS on every ingress and reads the master and gRPC keys from a pre-created Secret
  (`existingSecret`). `values.dev.yaml` uses plain HTTP and is for local clusters only.
- Client IP detection is automatic for ingress controllers on private addresses and for Cloudflare. Set
  `TRUSTED_PROXY_CIDRS` (comma-separated) for load balancers on public IPs, `TRUSTED_PROXY_HOPS` to force fixed-hop
  mode, or `TRUSTED_PROXY_DEFAULTS=false` to trust only `TRUSTED_PROXY_CIDRS`.
- Service images run as uid/gid 1000 (`node`). Volumes for the storage module's local path must be owned by
  `1000:1000` (e.g. `podSecurityContext.fsGroup: 1000`); existing root-owned volumes need a one-time chown.
- Writing functions (functions module) is equivalent to code execution on the functions host; restrict it to
  trusted superadmins.
