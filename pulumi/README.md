# Pulumi Infrastructure

This directory contains Infrastructure as Code (IaC) for deploying the Open-Inspect system using
Pulumi with TypeScript.

> **Important**: This system is designed for **single-tenant deployment only**. All users share the
> same GitHub App credentials and can access any repository the App is installed on.

---

## Overview

Pulumi manages the same infrastructure as the Terraform setup, but uses TypeScript and
[Pulumi ESC](https://www.pulumi.com/docs/esc/) for secrets management instead of `terraform.tfvars`.

| Provider       | Purpose                          | What Pulumi Creates                                  |
| -------------- | -------------------------------- | ---------------------------------------------------- |
| **Cloudflare** | Control plane, session state     | Workers, KV namespaces, Durable Objects, D1 Database |
| **Vercel**     | Web application                  | Project, environment variables, deployment           |
| **Modal**      | Sandbox execution infrastructure | App deployment, secrets, volumes                     |

Several resources are managed via Terraform module bridge (`pulumi package add terraform-module`),
which runs OpenTofu under the hood. The Vercel deployment uses the native `@pulumiverse/vercel`
provider.

---

## Prerequisites

### Required Accounts

| Service                                          | Purpose                   |
| ------------------------------------------------ | ------------------------- |
| [Pulumi](https://app.pulumi.com)                 | State backend + ESC       |
| [Cloudflare](https://dash.cloudflare.com)        | Control plane hosting     |
| [Vercel](https://vercel.com)                     | Web application hosting   |
| [Modal](https://modal.com)                       | Sandbox infrastructure    |
| [GitHub](https://github.com/settings/developers) | OAuth + repository access |
| [Anthropic](https://console.anthropic.com)       | Claude API                |
| [Slack](https://api.slack.com/apps) _(optional)_ | Slack bot integration     |

### Required Tools

```bash
# Pulumi CLI
brew install pulumi

# Node.js (22+)
brew install node@22

# Python 3.12+ and Modal CLI
pip install modal
```

---

## Step 1: Gather Credentials

Follow Steps 2-5 from the [Terraform Getting Started guide](../docs/GETTING_STARTED.md) to create
and collect credentials for Cloudflare, Vercel, Modal, GitHub, Anthropic, and (optionally) Slack.

You do **not** need the Cloudflare R2 bucket or `backend.tfvars` — Pulumi uses its own managed state
backend.

---

## Step 2: Create a Pulumi ESC Environment

Pulumi ESC centralizes all configuration and secrets in one place. Create an environment that the
stack will reference.

```bash
pulumi esc env init <your-org>/open-inspect-prod
```

Then set the environment contents. You can edit it interactively:

```bash
pulumi esc env edit <your-org>/open-inspect-prod
```

Paste the following YAML, replacing placeholder values with your actual credentials:

```yaml
values:
  pulumiConfig:
    # Cloudflare
    cloudflare:apiToken:
      fn::secret: "your-cloudflare-api-token"
    open-inspect:cloudflareAccountId: "your-cloudflare-account-id"
    open-inspect:cloudflareWorkerSubdomain: "your-workers-subdomain"

    # Vercel
    open-inspect:vercelTeamId: "team_xxxxx"

    # Modal
    open-inspect:modalTokenId:
      fn::secret: "ak-xxxxx"
    open-inspect:modalTokenSecret:
      fn::secret: "as-xxxxx"
    open-inspect:modalWorkspace: "your-modal-workspace"

    # GitHub OAuth
    open-inspect:githubClientId: "Iv1.abc123..."
    open-inspect:githubClientSecret:
      fn::secret: "your-client-secret"

    # GitHub App
    open-inspect:githubAppId: "123456"
    open-inspect:githubAppInstallationId: "12345678"
    open-inspect:githubAppPrivateKey:
      fn::secret: |
        -----BEGIN PRIVATE KEY-----
        ... your PKCS#8 key ...
        -----END PRIVATE KEY-----

    # Slack (leave empty strings to disable)
    open-inspect:slackBotToken:
      fn::secret: ""
    open-inspect:slackSigningSecret:
      fn::secret: ""

    # API Keys
    open-inspect:anthropicApiKey:
      fn::secret: "sk-ant-..."

    # Security Secrets (generate with: openssl rand -base64 32)
    open-inspect:tokenEncryptionKey:
      fn::secret: "your-generated-value"
    open-inspect:repoSecretsEncryptionKey:
      fn::secret: "your-generated-value"
    open-inspect:internalCallbackSecret:
      fn::secret: "your-generated-value"
    open-inspect:nextauthSecret:
      fn::secret: "your-generated-value"
    open-inspect:modalApiSecret:
      fn::secret: "your-generated-hex-value" # use: openssl rand -hex 32

    # Deployment
    open-inspect:deploymentName: "your-unique-name"

    # Access Control
    open-inspect:allowedUsers: "your-github-username"
    open-inspect:allowedEmailDomains: ""

  # Environment variables for TF bridge providers (Vercel, Cloudflare)
  environmentVariables:
    VERCEL_API_TOKEN: "your-vercel-api-token"
    CLOUDFLARE_API_TOKEN: "your-cloudflare-api-token"
```

### Key points about ESC

- `pulumiConfig` maps values to Pulumi stack config (what `config.require()` reads).
- `environmentVariables` exports actual environment variables during `pulumi up`. The TF bridge
  providers (used for Vercel project, Cloudflare workers) read credentials from env vars, not Pulumi
  config.
- `fn::secret` marks a value as encrypted in the ESC store.

---

## Step 3: Create and Configure the Stack

```bash
cd pulumi

# Install dependencies
npm install

# Login to Pulumi (if not already)
pulumi login

# Create the stack
pulumi stack init <your-org>/open-inspect/dev

# Attach the ESC environment
pulumi config env add <your-org>/open-inspect-prod
```

This creates `Pulumi.dev.yaml` pointing to your ESC environment:

```yaml
environment:
  - <your-org>/open-inspect-prod
```

All config values come from ESC — you should not need to set any values directly on the stack.

---

## Step 4: Build Workers

Pulumi references the built worker bundles, so build them before deploying:

```bash
# From the repository root
npm install
npm run build -w @open-inspect/shared
npm run build -w @open-inspect/control-plane -w @open-inspect/slack-bot
```

---

## Step 5: Deploy

A single command handles everything — fresh installs and updates alike:

```bash
cd pulumi

# Preview changes
pulumi env run <your-org>/open-inspect-prod -- npm run preview

# Deploy
pulumi env run <your-org>/open-inspect-prod -- npm run deploy

# Destroy (if needed)
pulumi env run <your-org>/open-inspect-prod -- npm run destroy
```

The `pulumi env run` wrapper injects the ESC environment variables before running the command.

Under the hood, `automation/deploy.ts` uses the Pulumi Automation API. On a fresh install it detects
that the Cloudflare Workers don't exist yet and automatically runs a two-phase deploy (first without
Durable Object / service bindings, then with them enabled). On subsequent runs it deploys in a
single pass. You never need to toggle config flags manually.

### What gets created

On a fresh deploy, expect these resources:

| Resource                 | Count | Notes                                    |
| ------------------------ | ----- | ---------------------------------------- |
| Cloudflare KV namespaces | 2     | Session index, Slack state               |
| Cloudflare D1 database   | 1     | Main database + migrations               |
| Cloudflare Workers       | 2     | Control plane, Slack bot                 |
| Vercel project           | 1     | Web app with env vars (TF module)        |
| Vercel deployment        | 1     | Production deployment (native provider)  |
| Vercel provider          | 1     | `@pulumiverse/vercel` native provider    |
| Modal app                | 1     | Sandbox infra (secrets, volume, deploy)  |
| Build commands           | 2     | Worker builds (control-plane, slack-bot) |

---

## Step 6: Verify Deployment

After deployment completes, the stack outputs include verification commands:

```bash
# View all stack outputs
pulumi env run <your-org>/open-inspect-prod -- pulumi stack output

# Or run the verification commands directly:

# 1. Control plane health check
curl https://open-inspect-control-plane-<name>.<subdomain>.workers.dev/health

# 2. Modal health check
curl https://<workspace>--open-inspect-api-health.modal.run

# 3. Vercel deployment
curl https://open-inspect-<name>.vercel.app
```

### Test the full flow

1. Visit your web app URL
2. Sign in with GitHub
3. Create a new session with a repository
4. Send a prompt and verify the sandbox starts

---

## Directory Structure

```
pulumi/
├── index.ts                 # Main Pulumi program (all resources)
├── automation/
│   └── deploy.ts            # Automation API orchestrator (handles fresh + update deploys)
├── sdks/                    # Generated SDKs for TF module bridge
│   ├── cloudflare-kv/
│   ├── cloudflare-worker/
│   ├── vercel-project/
│   └── modal-app/
├── package.json
├── tsconfig.json
├── Pulumi.yaml              # Project definition + TF module packages
└── Pulumi.dev.yaml          # Stack config (points to ESC environment)
```

---

## Configuration Reference

All config values are set via the Pulumi ESC environment under `pulumiConfig`.

### Required Config

| Key                                      | Secret | Description                              |
| ---------------------------------------- | ------ | ---------------------------------------- |
| `cloudflare:apiToken`                    | yes    | Cloudflare API token                     |
| `open-inspect:cloudflareAccountId`       | no     | Cloudflare account ID                    |
| `open-inspect:cloudflareWorkerSubdomain` | no     | Your `*.subdomain.workers.dev` subdomain |
| `open-inspect:vercelTeamId`              | no     | Vercel team/account ID                   |
| `open-inspect:modalTokenId`              | yes    | Modal API token ID (`ak-...`)            |
| `open-inspect:modalTokenSecret`          | yes    | Modal API token secret (`as-...`)        |
| `open-inspect:modalWorkspace`            | no     | Modal workspace name                     |
| `open-inspect:githubClientId`            | no     | GitHub App client ID                     |
| `open-inspect:githubClientSecret`        | yes    | GitHub App client secret                 |
| `open-inspect:githubAppId`               | no     | GitHub App ID                            |
| `open-inspect:githubAppPrivateKey`       | yes    | GitHub App private key (PKCS#8)          |
| `open-inspect:githubAppInstallationId`   | no     | GitHub App installation ID               |
| `open-inspect:slackBotToken`             | yes    | Slack bot token (`xoxb-...`)             |
| `open-inspect:slackSigningSecret`        | yes    | Slack signing secret                     |
| `open-inspect:anthropicApiKey`           | yes    | Anthropic API key (`sk-ant-...`)         |
| `open-inspect:tokenEncryptionKey`        | yes    | OAuth token encryption key               |
| `open-inspect:repoSecretsEncryptionKey`  | yes    | Repo secrets encryption key              |
| `open-inspect:internalCallbackSecret`    | yes    | Internal callback secret                 |
| `open-inspect:modalApiSecret`            | yes    | Modal API HMAC secret                    |
| `open-inspect:nextauthSecret`            | yes    | NextAuth session secret                  |
| `open-inspect:deploymentName`            | no     | Unique name for URLs (e.g., `johndoe`)   |

### Required Environment Variables

These go under `environmentVariables` in ESC (not `pulumiConfig`):

| Variable               | Description                                            |
| ---------------------- | ------------------------------------------------------ |
| `VERCEL_API_TOKEN`     | Vercel API token (read by TF bridge + native provider) |
| `CLOUDFLARE_API_TOKEN` | Cloudflare API token (read by TF bridge)               |

### Optional Config

| Key                                | Default      | Description                      |
| ---------------------------------- | ------------ | -------------------------------- |
| `open-inspect:projectRoot`         | `../` (auto) | Path to repository root          |
| `open-inspect:allowedUsers`        | `""` (all)   | Comma-separated GitHub usernames |
| `open-inspect:allowedEmailDomains` | `""` (all)   | Comma-separated email domains    |

> `enableDurableObjectBindings` and `enableServiceBindings` exist in the code but are managed
> automatically by `automation/deploy.ts`. You should never need to set them manually.

---

## Stack Outputs

| Output                   | Description                            |
| ------------------------ | -------------------------------------- |
| `controlPlaneUrlOutput`  | Control plane worker URL               |
| `controlPlaneWorkerName` | Control plane worker name              |
| `slackBotWorkerName`     | Slack bot worker name                  |
| `sessionIndexKvId`       | Session index KV namespace ID          |
| `slackKvId`              | Slack KV namespace ID                  |
| `d1DatabaseId`           | D1 database ID                         |
| `webAppUrlOutput`        | Vercel project production URL          |
| `webAppProjectId`        | Vercel project ID                      |
| `webAppDeploymentUrl`    | Vercel deployment URL (per-deployment) |
| `modalAppName`           | Modal app name                         |
| `modalHealthUrl`         | Modal health check endpoint            |
| `verificationCommands`   | Curl commands to verify all services   |

---

## Differences from Terraform

| Aspect              | Terraform                              | Pulumi                                      |
| ------------------- | -------------------------------------- | ------------------------------------------- |
| Language            | HCL                                    | TypeScript                                  |
| State backend       | Cloudflare R2                          | Pulumi Cloud (managed)                      |
| Secrets management  | `terraform.tfvars` (local file)        | Pulumi ESC (centralized, encrypted)         |
| Provider auth       | `TF_VAR_*` or `terraform.tfvars`       | ESC `environmentVariables` for TF bridge    |
| First deploy        | Manual two-phase (`enable_*` flags)    | Automatic (single `npm run deploy` command) |
| Vercel deployment   | Manual (`vercel --prod` or git-linked) | Managed by Pulumi (`@pulumiverse/vercel`)   |
| TF module resources | Native Terraform                       | TF module bridge (OpenTofu under the hood)  |

---

## Troubleshooting

### "Missing required configuration variable"

All config comes from ESC. Verify the environment is attached and values are correct:

```bash
# Check what config the stack sees
pulumi config

# Open the ESC environment for editing
pulumi esc env edit <your-org>/open-inspect-prod
```

### TF bridge provider can't authenticate

TF bridge providers (Cloudflare, Vercel) read credentials from **environment variables**, not Pulumi
config. Make sure `environmentVariables` is set in your ESC environment at the top level (under
`values`, not under `pulumiConfig`):

```yaml
values:
  environmentVariables:
    VERCEL_API_TOKEN: "..."
    CLOUDFLARE_API_TOKEN: "..."
  pulumiConfig:
    # ... stack config here
```

### Worker deployment drift on every run

The Cloudflare worker TF module shows `Drift detected (update)` on `cloudflare_worker_version` and
`cloudflare_workers_deployment` every run. This is a known issue with the Cloudflare TF provider —
these resources generate new IDs on each refresh. It does not affect functionality.

### Modal deployment fails

```bash
# Check Modal CLI is working
modal token show

# View Modal logs
modal app logs open-inspect
```

### GitHub App authentication fails

1. Verify the private key is in PKCS#8 format (starts with `-----BEGIN PRIVATE KEY-----`)
2. Check the Installation ID matches your installation
3. Ensure the app has required permissions (Contents: Read & Write, Pull requests: Read & Write)

### Durable Objects / Service Binding errors on first deploy

The `automation/deploy.ts` script handles this automatically — it detects whether the workers exist
and runs a two-phase deploy if needed. Just re-run `npm run deploy` and it will recover.

If the automatic detection fails for some reason, you can force a clean deploy by destroying first:

```bash
pulumi env run <your-org>/open-inspect-prod -- npm run destroy
pulumi env run <your-org>/open-inspect-prod -- npm run deploy
```

---

## Updating Your Deployment

```bash
# Pull latest changes
git pull

# Rebuild if source changed
npm install
npm run build -w @open-inspect/shared
npm run build -w @open-inspect/control-plane -w @open-inspect/slack-bot

# Deploy (only changes what's needed)
cd pulumi
pulumi env run <your-org>/open-inspect-prod -- npm run deploy
```

---

## Security Notes

- All secrets are stored encrypted in Pulumi ESC
- Never commit `Pulumi.dev.yaml` with inline secrets (use ESC references instead)
- The `.gitignore` excludes state files and local config
- Rotate secrets by updating the ESC environment and re-deploying
