import { readFile } from "node:fs/promises";
import path from "node:path";
import { Sandbox } from "@vercel/sandbox";
import { getFirstEnv } from "@/lib/config/env";

const DEFAULT_SANDBOX_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_PREVIEW_PORT = 3000;
const TERMINAL_SANDBOX_STATUSES = new Set(["stopped", "stopping", "aborted", "failed"]);
const MAX_COMMAND_LOG_CHARS = 65536;

async function readCommandOutputBounded(command, timeoutMs = 600) {
  if (!command) {
    return { stdout: "", stderr: "" };
  }

  if (command.exitCode !== null && command.exitCode !== undefined) {
    const [stdout, stderr] = await Promise.all([
      command.stdout({ signal: AbortSignal.timeout(timeoutMs) }).catch(() => ""),
      command.stderr({ signal: AbortSignal.timeout(timeoutMs) }).catch(() => ""),
    ]);
    return {
      stdout: stdout.slice(0, MAX_COMMAND_LOG_CHARS),
      stderr: stderr.slice(0, MAX_COMMAND_LOG_CHARS),
    };
  }

  let stdout = "";
  let stderr = "";
  try {
    for await (const log of command.logs({ signal: AbortSignal.timeout(timeoutMs) })) {
      if (log.stream === "stdout") {
        stdout = (stdout + log.data).slice(0, MAX_COMMAND_LOG_CHARS);
      } else {
        stderr = (stderr + log.data).slice(0, MAX_COMMAND_LOG_CHARS);
      }
      if (stdout.length + stderr.length >= MAX_COMMAND_LOG_CHARS) {
        break;
      }
    }
  } catch {
    // Active detached commands keep streams open; stop cleanly when the poll budget expires.
  }

  return { stdout, stderr };
}

const PRESETS = {
  "hello-node": {
    key: "hello-node",
    label: "Hello Node",
    description: "Create a sandbox, write a tiny Node script, run it, and capture stdout plus an output file.",
    runtime: "node24",
  },
  "preview-http": {
    key: "preview-http",
    label: "Preview Server",
    description: "Create a sandbox, boot a tiny HTTP server, expose port 3000, and return a live preview URL.",
    runtime: "node24",
    port: DEFAULT_PREVIEW_PORT,
  },
};

async function readLinkedProjectFile() {
  try {
    const projectFile = path.join(process.cwd(), ".vercel", "project.json");
    const raw = await readFile(projectFile, "utf8");
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

export function getSandboxPresets() {
  return Object.values(PRESETS);
}

export async function getVercelSandboxConfig() {
  const linkedProject = await readLinkedProjectFile();
  const token = getFirstEnv("VERCEL_TOKEN");
  const oidcToken = getFirstEnv("VERCEL_OIDC_TOKEN");
  const projectId =
    getFirstEnv("VERCEL_PROJECT_ID", "NEXT_PUBLIC_VERCEL_PROJECT_ID") ||
    linkedProject.projectId ||
    "";
  const teamId =
    getFirstEnv("VERCEL_TEAM_ID", "VERCEL_ORG_ID", "NEXT_PUBLIC_VERCEL_TEAM_ID") ||
    linkedProject.orgId ||
    "";

  return {
    configured: Boolean(oidcToken || (projectId && teamId && token)),
    projectId,
    teamId,
    authMode: token ? "token" : oidcToken ? "oidc" : "missing",
    hasToken: Boolean(token),
    hasOidcToken: Boolean(oidcToken),
    runtime: "node24",
    linkedProjectName: linkedProject.projectName || "",
  };
}

export async function getSandboxCredentials() {
  const config = await getVercelSandboxConfig();

  if (config.hasToken) {
    if (!config.projectId || !config.teamId) {
      throw new Error("Vercel Sandbox requires linked project and team identifiers.");
    }

    return {
      projectId: config.projectId,
      teamId: config.teamId,
      token: getFirstEnv("VERCEL_TOKEN"),
    };
  }

  if (config.hasOidcToken) {
    // Omit token/teamId/projectId so @vercel/sandbox v5 falls back to VERCEL_OIDC_TOKEN natively.
    return {};
  }

  throw new Error("Vercel Sandbox credentials are missing. Add VERCEL_TOKEN locally or use OIDC in Vercel.");
}

async function createSandboxBase({ port } = {}) {
  const credentials = await getSandboxCredentials();

  return Sandbox.create({
    ...credentials,
    // @vercel/sandbox v5 uses the managed default image (Node 24); the runtime option was removed.
    persistent: false,
    timeout: DEFAULT_SANDBOX_TIMEOUT_MS,
    ...(port ? { ports: [port] } : {}),
  });
}

async function runHelloNodePreset() {
  const sandbox = await createSandboxBase();

  try {
    await sandbox.writeFiles([
      {
        path: "index.mjs",
        content: `
import { writeFileSync } from "node:fs";

const report = {
  message: "Hello from Vercel Sandbox",
  runtime: process.version,
  cwd: process.cwd(),
};

writeFileSync("report.json", JSON.stringify(report, null, 2));
console.log(report.message);
console.log(report.runtime);
        `.trim(),
      },
    ]);

    const result = await sandbox.runCommand("node", ["index.mjs"]);
    const reportBuffer = await sandbox.readFileToBuffer({ path: "report.json" });

    return {
      preset: PRESETS["hello-node"].key,
      sandboxId: sandbox.name,
      runtime: PRESETS["hello-node"].runtime,
      status: sandbox.status,
      exitCode: result.exitCode,
      stdout: await result.stdout(),
      stderr: await result.stderr(),
      report: reportBuffer ? JSON.parse(reportBuffer.toString("utf8")) : null,
      previewUrl: "",
    };
  } finally {
    await sandbox.stop().catch(() => null);
  }
}

async function runPreviewHttpPreset() {
  const sandbox = await createSandboxBase({
    port: PRESETS["preview-http"].port,
  });

  try {
    await sandbox.writeFiles([
      {
        path: "server.mjs",
        content: `
import http from "node:http";

const port = Number(process.env.PORT || 3000);

const server = http.createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(\`
    <html>
      <body style="font-family:Arial,sans-serif;padding:24px;background:#0f172a;color:#e2e8f0">
        <h1>Bookit 5's Arena Sandbox</h1>
        <p>This preview is running inside a Vercel Sandbox microVM.</p>
      </body>
    </html>
  \`);
});

server.listen(port, "0.0.0.0", () => {
  console.log("preview-ready:" + port);
});
      `.trim(),
      },
    ]);

    const command = await sandbox.runCommand({
      cmd: "node",
      args: ["server.mjs"],
      detached: true,
      env: { PORT: String(DEFAULT_PREVIEW_PORT) },
    });

    await new Promise((resolve) => setTimeout(resolve, 1200));

    return {
      preset: PRESETS["preview-http"].key,
      sandboxId: sandbox.name,
      cmdId: command.cmdId,
      runtime: PRESETS["preview-http"].runtime,
      status: sandbox.status,
      exitCode: command.exitCode,
      stdout: "",
      stderr: "",
      previewUrl: sandbox.domain(DEFAULT_PREVIEW_PORT),
    };
  } catch (err) {
    await sandbox.stop().catch(() => null);
    throw err;
  }
}

export async function runSandboxPreset(presetKey) {
  if (presetKey === PRESETS["hello-node"].key) {
    return runHelloNodePreset();
  }

  if (presetKey === PRESETS["preview-http"].key) {
    return runPreviewHttpPreset();
  }

  throw new Error("Unknown sandbox preset.");
}

export async function getSandboxStatus({ sandboxId, cmdId }) {
  const credentials = await getSandboxCredentials();
  const sandbox = await Sandbox.get({
    ...credentials,
    name: sandboxId,
  });

  const sandboxStatus = sandbox?.session ? sandbox.status : sandbox?.sandbox?.status || "stopped";
  let command = null;
  let stdout = "";
  let stderr = "";
  let exitCode = null;

  if (cmdId && !TERMINAL_SANDBOX_STATUSES.has(sandboxStatus)) {
    try {
      command = await sandbox.getCommand(cmdId);
      exitCode = command.exitCode;
      ({ stdout, stderr } = await readCommandOutputBounded(command));
    } catch {
      command = null;
    }
  }

  let previewUrl = "";
  try {
    previewUrl = sandbox.domain(DEFAULT_PREVIEW_PORT);
  } catch {
    previewUrl = "";
  }

  return {
    sandboxId: sandbox.name,
    cmdId: command?.cmdId || cmdId || "",
    status: sandboxStatus,
    exitCode,
    stdout,
    stderr,
    previewUrl,
    runtime: "node24",
  };
}

export async function stopSandboxInstance(sandboxId) {
  const credentials = await getSandboxCredentials();
  const sandbox = await Sandbox.get({
    ...credentials,
    name: sandboxId,
  });
  if (!sandbox?.session) {
    return {
      sandboxId: sandbox.name,
      status: sandbox?.sandbox?.status || "stopped",
    };
  }

  const sandboxStatus = sandbox.status;
  if (TERMINAL_SANDBOX_STATUSES.has(sandboxStatus)) {
    return {
      sandboxId: sandbox.name,
      status: sandboxStatus,
    };
  }

  const stopped = await sandbox.stop();

  return {
    sandboxId: sandbox.name,
    status: stopped.status,
  };
}
