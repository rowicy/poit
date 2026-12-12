terraform {
  required_providers {
    cloudflare = {
      source = "cloudflare/cloudflare"
      # 5.24 cannot attach extra Worker modules. 5.25 adds
      # cloudflare_workers_script.files, which is how suzume.wasm is uploaded.
      version = "~> 5.25"
    }
  }

  # State lives in R2 (S3-compatible API), not locally. The endpoint contains
  # the account ID, so it comes from the AWS_ENDPOINT_URL_S3 env var
  # (https://<account_id>.r2.cloudflarestorage.com) instead of being
  # hardcoded. Credentials come from AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY
  # (R2 API token with Object Read and Write on the "tfstate" bucket, from
  # the Cloudflare dashboard's R2 > Manage API tokens - not the same as
  # var.cloudflare_api_token). CI sets all three; see
  # .github/workflows/infra.yml.
  backend "s3" {
    bucket                      = "tfstate"
    key                         = "poit/terraform.tfstate"
    region                      = "auto"
    skip_credentials_validation = true
    skip_metadata_api_check     = true
    skip_region_validation      = true
    skip_requesting_account_id  = true
    skip_s3_checksum            = true
    use_path_style              = true
    use_lockfile                = true
  }
}

provider "cloudflare" {
  api_token = var.cloudflare_api_token
}

locals {
  hostname = "poit.rowicy.com"

  # Resolved by type instead of hardcoding the UUID, so recreating the login
  # method in the dashboard doesn't strand a stale id in the policy below.
  github_idp_id = one([
    for p in data.cloudflare_zero_trust_access_identity_providers.all.result :
    p.id if p.type == "github"
  ])
}

# The GitHub login method itself is created in the Zero Trust dashboard, not
# here: its OAuth app client_secret would otherwise have to live in tfvars, in
# CI secrets and in the R2 state file. Everything that *uses* it stays in
# Terraform.
data "cloudflare_zero_trust_access_identity_providers" "all" {
  account_id = var.cloudflare_account_id
}

resource "cloudflare_r2_bucket" "artifacts" {
  account_id = var.cloudflare_account_id
  name       = "poit-artifacts"
  location   = "apac"
}

resource "cloudflare_workers_kv_namespace" "metadata" {
  account_id = var.cloudflare_account_id
  title      = "poit-metadata"
}

# Non-persisted artifact bodies live under the "ephemeral/" prefix (see
# store.ts) and are deleted here after 90 days, matching the KV metadata's
# expirationTtl and store.ts's DEFAULT_TTL_SECONDS - no cron/list-scan
# needed for either store.
resource "cloudflare_r2_bucket_lifecycle" "artifacts" {
  account_id  = var.cloudflare_account_id
  bucket_name = cloudflare_r2_bucket.artifacts.name

  rules = [{
    id         = "expire-ephemeral"
    enabled    = true
    conditions = { prefix = "ephemeral/" }
    delete_objects_transition = {
      condition = { type = "Age", max_age = 90 * 24 * 60 * 60 }
    }
  }]
}

resource "cloudflare_zero_trust_access_policy" "members_or_cli_allow" {
  account_id = var.cloudflare_account_id
  name       = "allow-rowicy-members-or-cli"
  decision   = "allow"

  include = [
    # Membership of the rowicy GitHub org is the only way in - the previous
    # cloudflare_account_member rule is gone, so inviting someone to the org
    # is now the single place where access is granted. If GitHub auth ever
    # breaks this locks everyone out of the app; recover by editing this
    # policy in the Zero Trust dashboard (the Cloudflare account itself and
    # the R2/KV data behind it are unaffected).
    { github_organization = { identity_provider_id = local.github_idp_id, name = "rowicy" } },
  ]
}

resource "cloudflare_zero_trust_access_policy" "bypass" {
  account_id = var.cloudflare_account_id
  name       = "bypass"
  decision   = "bypass"
  include    = [{ everyone = {} }]
}

# Cloudflare Access path matching is prefix-based, so this single "/"
# application protects the entire domain by default (every path starts with
# "/") - the SPA shell, GET /api/v1/artifacts, and the artifact mutation
# endpoints all fall under it. Keeping this as ONE application (one aud) is
# important: a browser session authenticated against this app satisfies
# every path under it with no further redirect. Splitting mutation endpoints
# into a second Access Application (a separate aud) previously broke the
# SPA's own fetch() calls - Access would silently redirect a same-origin XHR
# through a cross-origin login page, which the browser reports as a plain
# network failure ("Load failed") rather than a readable 401/403.
resource "cloudflare_zero_trust_access_application" "shell" {
  account_id       = var.cloudflare_account_id
  name             = "poit-shell"
  type             = "self_hosted"
  session_duration = "48h"

  # Left unset, Access offers every login method on the account on the
  # "Log in to poit-shell" page - including Cloudflare's own, which is a dead
  # end here (the policy below only includes the rowicy GitHub org, so such a
  # session is always denied) but still looks like a usable choice. Pin it to
  # the one method that can actually succeed.
  allowed_idps = [local.github_idp_id]

  # With exactly one allowed method there is nothing to choose, so skip the
  # picker page and send both the browser and the CLI's login flow straight
  # to GitHub.
  auto_redirect_to_identity = true

  destinations = [
    { uri = "${local.hostname}/" },
  ]

  policies = [
    { id = cloudflare_zero_trust_access_policy.members_or_cli_allow.id, precedence = 1 },
  ]
}

# A more specific prefix overrides the root app above, so this reopens
# /artifact/* (the artifact viewer page and its raw-content endpoint) and
# /assets/* (its JS/CSS) to external users with no login. Privacy for
# private artifacts is still enforced by the Worker itself via the
# CF_Authorization cookie.
resource "cloudflare_zero_trust_access_application" "artifact_public" {
  account_id       = var.cloudflare_account_id
  name             = "poit-artifact-public"
  type             = "self_hosted"
  session_duration = "24h"

  destinations = [
    { uri = "${local.hostname}/artifact" },
    { uri = "${local.hostname}/assets" },
  ]

  policies = [
    { id = cloudflare_zero_trust_access_policy.bypass.id, precedence = 1 },
  ]
}

# The Worker script itself: deployed by Terraform (not `wrangler deploy`) so
# the whole stack - bindings, static assets, routing, schedule - lives in one
# place. Run `pnpm --filter poit-app build` first to produce dist/index.js
# (esbuild-bundled from src/index.ts); `terraform apply` picks up content
# changes via content_sha256.
resource "cloudflare_workers_script" "app" {
  account_id  = var.cloudflare_account_id
  script_name = "poit"

  main_module         = "index.js"
  content_file        = "${path.module}/../apps/app/dist/index.js"
  content_sha256      = filesha256("${path.module}/../apps/app/dist/index.js")
  compatibility_date  = "2026-08-01"
  compatibility_flags = ["nodejs_compat"]

  # esbuild.worker.mjs leaves `import ... from "./suzume.wasm"` in dist/index.js
  # and copies the module beside it. workerd resolves that import against this
  # part name. The provider hashes content_file, so a wasm-only change still
  # plans an update. Build with `pnpm --filter poit-app build` before apply.
  files = {
    "suzume.wasm" = {
      content_file = "${path.module}/../apps/app/dist/suzume.wasm"
      content_type = "application/wasm"
    }
  }

  assets = {
    directory = "${path.module}/../apps/app/public"
    config = {
      not_found_handling = "single-page-application"
      # Allowlist. With single-page-application, a path that is not listed
      # here is answered with index.html and never reaches the Worker. Keep
      # this list identical in apps/app/wrangler.jsonc and
      # apps/app/wrangler.test.jsonc.
      #   /assets/*       missing hashed files (fetchHashedAsset) must not be
      #                   cached as index.html
      #   /api/*          /api/v1/* JSON API
      #   /artifact/*     /json, /raw, and /artifact/raw/<id>; GET /artifact/<id>
      #                   falls through to the SPA document
      #   / and /index.html  requireAuth, then the SPA document
      run_worker_first = ["/", "/index.html", "/api/*", "/artifact/*", "/assets/*"]
      # Unlike wrangler, this provider does not auto-detect a physical
      # public/_headers file - its contents must be passed explicitly here.
      headers = file("${path.module}/../apps/app/public/_headers")
    }
  }

  bindings = [
    { name = "ASSETS", type = "assets" },
    { name = "ARTIFACTS", type = "r2_bucket", bucket_name = cloudflare_r2_bucket.artifacts.name },
    { name = "METADATA", type = "kv_namespace", namespace_id = cloudflare_workers_kv_namespace.metadata.id },
    { name = "CF_ACCESS_TEAM_DOMAIN", type = "plain_text", text = "rowicy" },
    { name = "CF_ACCESS_AUD", type = "secret_text", text = cloudflare_zero_trust_access_application.shell.aud },
  ]
}

resource "cloudflare_workers_cron_trigger" "app" {
  account_id  = var.cloudflare_account_id
  script_name = cloudflare_workers_script.app.script_name
  schedules   = [{ cron = "0 3 * * *" }]
}

resource "cloudflare_workers_custom_domain" "app" {
  account_id = var.cloudflare_account_id
  zone_id    = var.cloudflare_zone_id
  hostname   = local.hostname
  service    = cloudflare_workers_script.app.script_name
}
