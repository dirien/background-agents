import * as pulumi from "@pulumi/pulumi";
import * as cloudflare from "@pulumi/cloudflare";
import * as command from "@pulumi/command";
import * as cloudflareKv from "@pulumi/cloudflare-kv";
import * as cloudflareWorker from "@pulumi/cloudflare-worker";
import * as vercelProject from "@pulumi/vercel-project";
import * as vercel from "@pulumiverse/vercel";
import * as modalApp from "@pulumi/modal-app";
import * as path from "path";
import * as fs from "fs";
import * as crypto from "crypto";

// =============================================================================
// Configuration
// =============================================================================

const config = new pulumi.Config();
const cfConfig = new pulumi.Config("cloudflare");

// Provider authentication
const cloudflareAccountId = config.require("cloudflareAccountId");
const cloudflareWorkerSubdomain = config.require("cloudflareWorkerSubdomain");
const vercelTeamId = config.require("vercelTeamId");
const modalTokenId = config.requireSecret("modalTokenId");
const modalTokenSecret = config.requireSecret("modalTokenSecret");
const modalWorkspace = config.require("modalWorkspace");

// GitHub OAuth App
const githubClientId = config.require("githubClientId");
const githubClientSecret = config.requireSecret("githubClientSecret");

// GitHub App
const githubAppId = config.require("githubAppId");
const githubAppPrivateKey = config.requireSecret("githubAppPrivateKey");
const githubAppInstallationId = config.require("githubAppInstallationId");

// Slack
const slackBotToken = config.requireSecret("slackBotToken");
const slackSigningSecret = config.requireSecret("slackSigningSecret");

// API Keys
const anthropicApiKey = config.requireSecret("anthropicApiKey");

// Security secrets
const tokenEncryptionKey = config.requireSecret("tokenEncryptionKey");
const repoSecretsEncryptionKey = config.requireSecret("repoSecretsEncryptionKey");
const internalCallbackSecret = config.requireSecret("internalCallbackSecret");
const modalApiSecret = config.requireSecret("modalApiSecret");
const nextauthSecret = config.requireSecret("nextauthSecret");

// Deployment config
const deploymentName = config.require("deploymentName");
const enableDurableObjectBindings = config.getBoolean("enableDurableObjectBindings") ?? true;
const enableServiceBindings = config.getBoolean("enableServiceBindings") ?? true;
const projectRoot = config.get("projectRoot") ?? path.resolve(__dirname, "..");

// Access control
const allowedUsers = config.get("allowedUsers") ?? "";
const allowedEmailDomains = config.get("allowedEmailDomains") ?? "";

// =============================================================================
// Computed URLs (matches Terraform locals)
// =============================================================================

const nameSuffix = deploymentName;
const controlPlaneHost = `open-inspect-control-plane-${nameSuffix}.${cloudflareWorkerSubdomain}.workers.dev`;
const controlPlaneUrl = `https://${controlPlaneHost}`;
const webAppUrl = `https://open-inspect-${nameSuffix}.vercel.app`;
const wsUrl = `wss://${controlPlaneHost}`;

// Worker script paths
const controlPlaneScriptPath = path.join(projectRoot, "packages/control-plane/dist/index.js");
const slackBotScriptPath = path.join(projectRoot, "packages/slack-bot/dist/index.js");

// =============================================================================
// Cloudflare KV Namespaces (using cloudflare-kv Terraform module)
// =============================================================================

const sessionIndexKv = new cloudflareKv.Module("session-index-kv", {
  account_id: cloudflareAccountId,
  namespace_name: `open-inspect-session-index-${nameSuffix}`,
});

const slackKv = new cloudflareKv.Module("slack-kv", {
  account_id: cloudflareAccountId,
  namespace_name: `open-inspect-slack-kv-${nameSuffix}`,
});

// =============================================================================
// Cloudflare D1 Database
// =============================================================================

const d1Database = new cloudflare.D1Database("main", {
  accountId: cloudflareAccountId,
  name: `open-inspect-${nameSuffix}`,
  readReplication: {
    mode: "disabled",
  },
});

// D1 migrations via local-exec (matches null_resource.d1_migrations)
const migrationsDir = path.join(projectRoot, "terraform/d1/migrations");
let migrationsHash = "no-migrations";
if (fs.existsSync(migrationsDir)) {
  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const hash = crypto.createHash("sha256");
  for (const f of migrationFiles) {
    const fileHash = crypto
      .createHash("sha256")
      .update(fs.readFileSync(path.join(migrationsDir, f)))
      .digest("hex");
    hash.update(fileHash);
  }
  migrationsHash = hash.digest("hex");
}

const d1Migrations = new command.local.Command(
  "d1-migrations",
  {
    create: pulumi.interpolate`bash ${projectRoot}/scripts/d1-migrate.sh ${d1Database.name} ${projectRoot}/terraform/d1/migrations`,
    environment: {
      CLOUDFLARE_ACCOUNT_ID: cloudflareAccountId,
      CLOUDFLARE_API_TOKEN: cfConfig.requireSecret("apiToken"),
    },
    triggers: [migrationsHash],
  },
  { dependsOn: [d1Database] }
);

// =============================================================================
// Build Workers (matches null_resource.control_plane_build / slack_bot_build)
// =============================================================================

const controlPlaneBuild = new command.local.Command("control-plane-build", {
  create: "npm run build",
  dir: path.join(projectRoot, "packages/control-plane"),
  triggers: [Date.now().toString()],
});

const slackBotBuild = new command.local.Command("slack-bot-build", {
  create: "npm run build",
  dir: path.join(projectRoot, "packages/slack-bot"),
  triggers: [Date.now().toString()],
});

// =============================================================================
// Cloudflare Workers - Control Plane (using cloudflare-worker Terraform module)
// =============================================================================

const controlPlaneWorker = new cloudflareWorker.Module(
  "control-plane",
  {
    account_id: cloudflareAccountId,
    worker_name: `open-inspect-control-plane-${nameSuffix}`,
    script_path: controlPlaneScriptPath,
    compatibility_date: "2024-09-23",
    compatibility_flags: ["nodejs_compat"],
    migration_tag: "v1",

    kv_namespaces: [
      {
        binding_name: "REPOS_CACHE",
        namespace_id: sessionIndexKv.namespace_id.apply((id) => id!),
      },
    ],

    d1_databases: [
      {
        binding_name: "DB",
        database_id: d1Database.id,
      },
    ],

    service_bindings: [
      {
        binding_name: "SLACK_BOT",
        service_name: `open-inspect-slack-bot-${nameSuffix}`,
      },
    ],
    enable_service_bindings: enableServiceBindings,

    plain_text_bindings: [
      { name: "GITHUB_CLIENT_ID", value: githubClientId },
      { name: "WEB_APP_URL", value: webAppUrl },
      { name: "WORKER_URL", value: controlPlaneUrl },
      { name: "MODAL_WORKSPACE", value: modalWorkspace },
      { name: "DEPLOYMENT_NAME", value: deploymentName },
    ],

    secrets: [
      { name: "GITHUB_CLIENT_SECRET", value: githubClientSecret },
      { name: "TOKEN_ENCRYPTION_KEY", value: tokenEncryptionKey },
      { name: "REPO_SECRETS_ENCRYPTION_KEY", value: repoSecretsEncryptionKey },
      { name: "MODAL_TOKEN_ID", value: modalTokenId },
      { name: "MODAL_TOKEN_SECRET", value: modalTokenSecret },
      { name: "MODAL_API_SECRET", value: modalApiSecret },
      { name: "INTERNAL_CALLBACK_SECRET", value: internalCallbackSecret },
      { name: "GITHUB_APP_ID", value: githubAppId },
      { name: "GITHUB_APP_PRIVATE_KEY", value: githubAppPrivateKey },
      { name: "GITHUB_APP_INSTALLATION_ID", value: githubAppInstallationId },
    ],

    durable_objects: [{ binding_name: "SESSION", class_name: "SessionDO" }],
    enable_durable_object_bindings: enableDurableObjectBindings,
  },
  { dependsOn: [controlPlaneBuild, sessionIndexKv, d1Migrations] }
);

// =============================================================================
// Cloudflare Workers - Slack Bot (using cloudflare-worker Terraform module)
// =============================================================================

const slackBotWorker = new cloudflareWorker.Module(
  "slack-bot",
  {
    account_id: cloudflareAccountId,
    worker_name: `open-inspect-slack-bot-${nameSuffix}`,
    script_path: slackBotScriptPath,
    compatibility_date: "2024-09-23",
    compatibility_flags: ["nodejs_compat"],

    kv_namespaces: [
      {
        binding_name: "SLACK_KV",
        namespace_id: slackKv.namespace_id.apply((id) => id!),
      },
    ],

    service_bindings: [
      {
        binding_name: "CONTROL_PLANE",
        service_name: `open-inspect-control-plane-${nameSuffix}`,
      },
    ],
    enable_service_bindings: enableServiceBindings,

    plain_text_bindings: [
      { name: "CONTROL_PLANE_URL", value: controlPlaneUrl },
      { name: "WEB_APP_URL", value: webAppUrl },
      { name: "DEPLOYMENT_NAME", value: deploymentName },
      { name: "DEFAULT_MODEL", value: "claude-haiku-4-5" },
      { name: "CLASSIFICATION_MODEL", value: "claude-haiku-4-5" },
    ],

    secrets: [
      { name: "SLACK_BOT_TOKEN", value: slackBotToken },
      { name: "SLACK_SIGNING_SECRET", value: slackSigningSecret },
      { name: "ANTHROPIC_API_KEY", value: anthropicApiKey },
      { name: "INTERNAL_CALLBACK_SECRET", value: internalCallbackSecret },
    ],
  },
  { dependsOn: [slackBotBuild, slackKv, controlPlaneWorker] }
);

// =============================================================================
// Vercel Web App (using vercel-project Terraform module)
// =============================================================================

const webApp = new vercelProject.Module("web-app", {
  project_name: `open-inspect-${nameSuffix}`,
  team_id: vercelTeamId,
  framework: "nextjs",
  root_directory: "packages/web",
  install_command: "cd ../.. && npm install && npm run build -w @open-inspect/shared",
  build_command: "next build",
  auto_assign_custom_domains: true,
  environment_variables: [
    // GitHub OAuth
    {
      key: "GITHUB_CLIENT_ID",
      value: githubClientId,
      targets: ["production", "preview"],
      sensitive: false,
    },
    {
      key: "GITHUB_CLIENT_SECRET",
      value: githubClientSecret,
      targets: ["production", "preview"],
      sensitive: true,
    },
    // NextAuth
    { key: "NEXTAUTH_URL", value: webAppUrl, targets: ["production"], sensitive: false },
    {
      key: "NEXTAUTH_SECRET",
      value: nextauthSecret,
      targets: ["production", "preview"],
      sensitive: true,
    },
    // Control Plane
    {
      key: "CONTROL_PLANE_URL",
      value: controlPlaneUrl,
      targets: ["production", "preview"],
      sensitive: false,
    },
    {
      key: "NEXT_PUBLIC_WS_URL",
      value: wsUrl,
      targets: ["production", "preview"],
      sensitive: false,
    },
    // Internal
    {
      key: "INTERNAL_CALLBACK_SECRET",
      value: internalCallbackSecret,
      targets: ["production", "preview"],
      sensitive: true,
    },
    // Access Control
    {
      key: "ALLOWED_USERS",
      value: allowedUsers,
      targets: ["production", "preview"],
      sensitive: false,
    },
    {
      key: "ALLOWED_EMAIL_DOMAINS",
      value: allowedEmailDomains,
      targets: ["production", "preview"],
      sensitive: false,
    },
  ],
});

// =============================================================================
// Vercel Deployment (using @pulumiverse/vercel native provider)
// =============================================================================

const vercelProvider = new vercel.Provider("vercel-native", {
  team: vercelTeamId,
  // apiToken picked up from VERCEL_API_TOKEN env var (set by ESC)
});

const webAppFiles = vercel.getProjectDirectoryOutput(
  {
    path: projectRoot,
  },
  { provider: vercelProvider }
);

const webAppDeployment = new vercel.Deployment(
  "web-app-deployment",
  {
    projectId: webApp.project_id.apply((id) => id!),
    files: webAppFiles.files,
    pathPrefix: projectRoot,
    production: true,
    projectSettings: {
      framework: "nextjs",
      rootDirectory: "packages/web",
      installCommand: "cd ../.. && npm install && npm run build -w @open-inspect/shared",
      buildCommand: "next build",
    },
    deleteOnDestroy: true,
  },
  {
    provider: vercelProvider,
    dependsOn: [webApp],
  }
);

// =============================================================================
// Modal Sandbox Infrastructure (using modal-app Terraform module)
// =============================================================================

// Compute hash of Modal source files for change detection
const modalInfraDir = path.join(projectRoot, "packages/modal-infra");
let modalSourceHash = "no-source";
if (fs.existsSync(path.join(modalInfraDir, "src"))) {
  const hash = crypto.createHash("sha256");
  function walkDir(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walkDir(full);
      } else if (entry.name.endsWith(".py") || entry.name.endsWith(".js")) {
        hash.update(fs.readFileSync(full));
      }
    }
  }
  walkDir(path.join(modalInfraDir, "src"));
  modalSourceHash = hash.digest("hex");
}

const modalAppModule = new modalApp.Module("modal-app", {
  modal_token_id: modalTokenId,
  modal_token_secret: modalTokenSecret,
  app_name: "open-inspect",
  workspace: modalWorkspace,
  deploy_path: path.join(projectRoot, "packages/modal-infra"),
  deploy_module: "deploy",
  source_hash: modalSourceHash,
  volume_name: "open-inspect-data",
  secrets: [
    {
      name: "llm-api-keys",
      values: { ANTHROPIC_API_KEY: anthropicApiKey },
    },
    {
      name: "github-app",
      values: {
        GITHUB_APP_ID: githubAppId,
        GITHUB_APP_PRIVATE_KEY: githubAppPrivateKey,
        GITHUB_APP_INSTALLATION_ID: githubAppInstallationId,
      },
    },
    {
      name: "internal-api",
      values: {
        MODAL_API_SECRET: modalApiSecret,
        ALLOWED_CONTROL_PLANE_HOSTS: controlPlaneHost,
      },
    },
  ],
});

// =============================================================================
// Outputs
// =============================================================================

// Cloudflare KV
export const sessionIndexKvId = sessionIndexKv.namespace_id;
export const slackKvId = slackKv.namespace_id;

// Cloudflare D1
export const d1DatabaseId = d1Database.id;

// Cloudflare Workers
export const controlPlaneUrlOutput = controlPlaneWorker.worker_url;
export const controlPlaneWorkerName = controlPlaneWorker.worker_name;
export const slackBotWorkerName = slackBotWorker.worker_name;

// Vercel
export const webAppUrlOutput = webApp.production_url;
export const webAppProjectId = webApp.project_id;
export const webAppDeploymentUrl = webAppDeployment.url;

// Modal
export const modalAppName = modalAppModule.app_name;
export const modalHealthUrl = modalAppModule.api_health_url;

// Verification commands
export const verificationCommands = pulumi
  .all([controlPlaneWorker.worker_url, modalAppModule.api_health_url, webAppDeployment.url])
  .apply(
    ([cpUrl, modalUrl, deploymentUrl]) => `
    # 1. Health check control plane
    curl ${cpUrl}/health

    # 2. Health check Modal
    curl ${modalUrl}

    # 3. Verify Vercel deployment
    curl ${deploymentUrl}

    # 4. Test authenticated endpoint (should return 401)
    curl ${cpUrl}/sessions
`
  );
