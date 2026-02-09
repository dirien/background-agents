import * as automation from "@pulumi/pulumi/automation";

// =============================================================================
// Configuration
// =============================================================================

const STACK_NAME = "dev";
const PULUMI_DIR = __dirname + "/..";

const PHASE_1_OVERRIDES = [
  "open-inspect:enableDurableObjectBindings",
  "open-inspect:enableServiceBindings",
];

// =============================================================================
// Cloudflare API helpers
// =============================================================================

async function cloudflareGet(accountId: string, apiToken: string, path: string): Promise<Response> {
  return fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts${path}`,
    { headers: { Authorization: `Bearer ${apiToken}` } }
  );
}

async function workersExist(
  accountId: string,
  apiToken: string,
  workerNames: string[]
): Promise<boolean> {
  for (const name of workerNames) {
    const res = await cloudflareGet(accountId, apiToken, `/${name}`);
    if (!res.ok) return false;
  }
  return true;
}

async function forceDeleteWorker(
  accountId: string,
  apiToken: string,
  workerName: string
): Promise<void> {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${workerName}?force=true`,
    {
      method: "DELETE",
      headers: { Authorization: `Bearer ${apiToken}` },
    }
  );
  if (res.ok || res.status === 404) {
    console.log(`  Deleted worker ${workerName} (status ${res.status})`);
  } else {
    const body = await res.text();
    throw new Error(`Failed to delete worker ${workerName}: ${res.status} ${body}`);
  }
}

// =============================================================================
// Helpers
// =============================================================================

function deriveWorkerNames(deploymentName: string): string[] {
  return [
    `open-inspect-control-plane-${deploymentName}`,
    `open-inspect-slack-bot-${deploymentName}`,
  ];
}

function getCloudflareApiToken(config: automation.ConfigMap): string {
  // Prefer env var (set by ESC), fall back to config
  if (process.env.CLOUDFLARE_API_TOKEN) {
    return process.env.CLOUDFLARE_API_TOKEN;
  }
  const cv = config["cloudflare:apiToken"];
  if (cv?.value) return cv.value;
  throw new Error("CLOUDFLARE_API_TOKEN not found in env or cloudflare:apiToken in config");
}

async function cleanupConfigOverrides(stack: automation.Stack): Promise<void> {
  for (const key of PHASE_1_OVERRIDES) {
    try {
      await stack.removeConfig(key);
    } catch {
      // Key may not exist if Phase 1 was never applied — that's fine
    }
  }
}

const onOutput = (out: string) => process.stdout.write(out);

// =============================================================================
// Commands
// =============================================================================

async function up(): Promise<void> {
  console.log("Selecting stack...");
  const stack = await automation.LocalWorkspace.selectStack({
    stackName: STACK_NAME,
    workDir: PULUMI_DIR,
  });

  const config = await stack.getAllConfig();
  const accountId = config["open-inspect:cloudflareAccountId"]?.value;
  const deploymentName = config["open-inspect:deploymentName"]?.value;
  const apiToken = getCloudflareApiToken(config);

  if (!accountId || !deploymentName) {
    throw new Error(
      "Missing required config: open-inspect:cloudflareAccountId and open-inspect:deploymentName"
    );
  }

  const workerNames = deriveWorkerNames(deploymentName);

  console.log(`Checking if workers exist: ${workerNames.join(", ")}...`);
  const exist = await workersExist(accountId, apiToken, workerNames);

  if (exist) {
    console.log("Workers exist — running single-phase deploy...");
    const result = await stack.up({ onOutput });
    console.log(`\nDeploy complete: ${JSON.stringify(result.summary.resourceChanges)}`);
  } else {
    console.log("Workers do not exist — running two-phase deploy...");

    try {
      // Phase 1: disable circular bindings
      console.log("\n=== Phase 1: Deploy without bindings ===");
      await stack.setConfig("open-inspect:enableDurableObjectBindings", { value: "false" });
      await stack.setConfig("open-inspect:enableServiceBindings", { value: "false" });

      const phase1 = await stack.up({ onOutput });
      console.log(`\nPhase 1 complete: ${JSON.stringify(phase1.summary.resourceChanges)}`);

      // Phase 2: enable all bindings
      console.log("\n=== Phase 2: Deploy with all bindings ===");
      await cleanupConfigOverrides(stack);

      const phase2 = await stack.up({ onOutput });
      console.log(`\nPhase 2 complete: ${JSON.stringify(phase2.summary.resourceChanges)}`);
    } finally {
      // Always clean up overrides so ESC defaults are restored
      await cleanupConfigOverrides(stack);
    }
  }
}

async function destroy(): Promise<void> {
  console.log("Selecting stack...");
  const stack = await automation.LocalWorkspace.selectStack({
    stackName: STACK_NAME,
    workDir: PULUMI_DIR,
  });

  const config = await stack.getAllConfig();
  const accountId = config["open-inspect:cloudflareAccountId"]?.value;
  const deploymentName = config["open-inspect:deploymentName"]?.value;
  const apiToken = getCloudflareApiToken(config);

  if (!accountId || !deploymentName) {
    throw new Error(
      "Missing required config: open-inspect:cloudflareAccountId and open-inspect:deploymentName"
    );
  }

  // Try to get worker names from stack outputs first, fall back to derived names
  let workerNames: string[];
  try {
    const outputs = await stack.outputs();
    const cpName = outputs["controlPlaneWorkerName"]?.value;
    const sbName = outputs["slackBotWorkerName"]?.value;
    workerNames = cpName && sbName ? [cpName, sbName] : deriveWorkerNames(deploymentName);
  } catch {
    workerNames = deriveWorkerNames(deploymentName);
  }

  // Force-delete workers to break circular service bindings
  console.log("Force-deleting workers to break circular bindings...");
  for (const name of workerNames) {
    await forceDeleteWorker(accountId, apiToken, name);
  }

  // Destroy with refresh so Pulumi detects the manually-deleted workers
  console.log("\nRunning pulumi destroy...");
  const result = await stack.destroy({
    onOutput,
    refresh: true,
    continueOnError: true,
  });
  console.log(`\nDestroy complete: ${JSON.stringify(result.summary.resourceChanges)}`);
}

async function preview(): Promise<void> {
  console.log("Selecting stack...");
  const stack = await automation.LocalWorkspace.selectStack({
    stackName: STACK_NAME,
    workDir: PULUMI_DIR,
  });

  console.log("Running preview...");
  const result = await stack.preview({ onOutput });
  console.log(`\nPreview complete: ${JSON.stringify(result.changeSummary)}`);
}

// =============================================================================
// CLI entry point
// =============================================================================

const command = process.argv[2];

if (!command || !["up", "destroy", "preview"].includes(command)) {
  console.error("Usage: ts-node automation/deploy.ts <up|destroy|preview>");
  process.exit(1);
}

const commands: Record<string, () => Promise<void>> = { up, destroy, preview };

commands[command]().catch((err) => {
  console.error(`\nError: ${err}`);
  process.exit(1);
});
