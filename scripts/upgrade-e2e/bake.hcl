# The images of the test, for `docker buildx bake -f docker-bake.hcl -f scripts/upgrade-e2e/bake.hcl upgrade-e2e`.
# They are the published ones, but share the base of the standalone image, which holds every
# bundle. Building one base per image takes many times as long.

target "_platforms" {
  platforms = ["linux/amd64"]
}

target "conduit-builder" {
  contexts = {
    conduit-base = "target:conduit-base-bundle-standalone"
  }
}

target "upgrade-e2e" {
  name = "upgrade-e2e-${service}"
  matrix = {
    service = [
      "conduit",
      "database",
      "router",
      "authentication",
      "authorization",
      "chat",
      "communications",
      "storage",
    ]
  }
  inherits = [service]
  contexts = {
    conduit-base = "target:conduit-base-bundle-standalone"
  }
  tags   = ["conduitplatform/${service}:upgrade-e2e"]
  output = ["type=docker"]
}
