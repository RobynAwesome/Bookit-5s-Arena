import assert from "node:assert/strict";
import { createRequire } from "node:module";
import net from "node:net";
import test from "node:test";
import nodemailer from "nodemailer";
import mongoose from "mongoose";
import sharp from "sharp";
import { Sandbox } from "@vercel/sandbox";
import {
  getSandboxCredentials,
  getSandboxPresets,
  getSandboxStatus,
  getVercelSandboxConfig,
  runSandboxPreset,
  stopSandboxInstance,
} from "../../lib/integrations/vercelSandbox.js";
import Court from "../../models/Court.js";
import Booking from "../../models/Booking.js";
import User from "../../models/User.js";

test("@vercel/sandbox v5 exposes expected Sandbox methods, OIDC credentials, and bounded command/status helpers", async () => {
  assert.equal(typeof Sandbox.create, "function");
  assert.equal(typeof Sandbox.get, "function");
  assert.equal(typeof Sandbox.prototype.runCommand, "function");
  assert.equal(typeof Sandbox.prototype.getCommand, "function");
  assert.equal(typeof Sandbox.prototype.writeFiles, "function");
  assert.equal(typeof Sandbox.prototype.readFileToBuffer, "function");
  assert.equal(typeof Sandbox.prototype.domain, "function");
  assert.equal(typeof Sandbox.prototype.stop, "function");
  assert.ok("name" in Sandbox.prototype);

  const presets = getSandboxPresets();
  assert.equal(presets.length, 2);

  const savedEnv = {
    VERCEL_TOKEN: process.env.VERCEL_TOKEN,
    VERCEL_OIDC_TOKEN: process.env.VERCEL_OIDC_TOKEN,
    VERCEL_PROJECT_ID: process.env.VERCEL_PROJECT_ID,
    VERCEL_TEAM_ID: process.env.VERCEL_TEAM_ID,
  };
  const origGet = Sandbox.get;

  try {
    delete process.env.VERCEL_TOKEN;
    process.env.VERCEL_OIDC_TOKEN = "header.eyJvd25lcl9pZCI6InRlYW1fMSIsInByb2plY3RfaWQiOiJwcm9qXzEifQ.sig";
    process.env.VERCEL_PROJECT_ID = "proj_1";
    process.env.VERCEL_TEAM_ID = "team_1";

    const cfg = await getVercelSandboxConfig();
    assert.equal(cfg.configured, true);
    assert.equal(cfg.authMode, "oidc");
    assert.equal(cfg.runtime, "node24");

    const oidcCreds = await getSandboxCredentials();
    assert.deepEqual(oidcCreds, {});

    await assert.rejects(() => runSandboxPreset("nonexistent-preset"), /Unknown sandbox preset/);

    Sandbox.get = async () => ({
      name: "sbx-v5-name",
      status: "running",
      session: {},
      domain: () => "https://preview.example.vercel.run",
      getCommand: async (id) => ({
        cmdId: id,
        exitCode: null,
        stdout: async () => {
          throw new Error("should not call blocking stdout() when command is detached/running");
        },
        stderr: async () => "",
        async *logs(opts) {
          assert.ok(opts?.signal instanceof AbortSignal);
          yield { stream: "stdout", data: "preview-ready:3000\n" };
        },
      }),
    });

    const status = await getSandboxStatus({ sandboxId: "sbx-v5-name", cmdId: "cmd-1" });
    assert.equal(status.sandboxId, "sbx-v5-name");
    assert.equal(status.stdout, "preview-ready:3000\n");

    Sandbox.get = async () => ({
      name: "sbx-v5-stopped",
      session: null,
      sandbox: { status: "stopped" },
      get status() {
        throw new Error("No active session. Run a command or call resume first.");
      },
      domain: () => {
        throw new Error("No active route.");
      },
      stop: async () => {
        throw new Error("should not call stop() when no session is active");
      },
    });
    const statusNoSession = await getSandboxStatus({ sandboxId: "sbx-v5-stopped", cmdId: "cmd-1" });
    assert.equal(statusNoSession.sandboxId, "sbx-v5-stopped");
    assert.equal(statusNoSession.status, "stopped");
    const stopped = await stopSandboxInstance("sbx-v5-stopped");
    assert.equal(stopped.sandboxId, "sbx-v5-stopped");
    assert.equal(stopped.status, "stopped");
  } finally {
    Sandbox.get = origGet;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("babel-jest resolves hoisted @babel/core cleanly", () => {
  const req = createRequire(import.meta.url);
  const babelJestPkgDir = req.resolve("babel-jest/package.json").replace(/[/\\]package\.json$/, "");
  const resolvedBabelCore = req.resolve("@babel/core/package.json", { paths: [babelJestPkgDir] });
  assert.ok(resolvedBabelCore.includes("@babel"));
});

test("nodemailer 10.x delivers mail over loopback SMTP", async () => {
  const received = [];
  const server = net.createServer((socket) => {
    let buffer = "";
    let inData = false;
    let body = "";
    socket.setEncoding("utf8");
    socket.write("220 localhost ESMTP\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk;
      while (buffer.includes("\r\n")) {
        const idx = buffer.indexOf("\r\n");
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (inData) {
          if (line === ".") {
            received.push(body);
            inData = false;
            body = "";
            socket.write("250 OK\r\n");
          } else {
            body += line + "\r\n";
          }
        } else if (/^(EHLO|HELO)/i.test(line)) {
          socket.write("250-localhost\r\n250 OK\r\n");
        } else if (/^(MAIL FROM|RCPT TO):/i.test(line)) {
          socket.write("250 OK\r\n");
        } else if (/^DATA$/i.test(line)) {
          inData = true;
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (/^QUIT$/i.test(line)) {
          socket.end("221 Bye\r\n");
        } else {
          socket.write("250 OK\r\n");
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const transport = nodemailer.createTransport({
      host: "127.0.0.1",
      port,
      secure: false,
      tls: { rejectUnauthorized: false },
    });
    const info = await transport.sendMail({
      from: "noreply@fivesarena.com",
      to: "player@example.com",
      subject: "Security upgrade SMTP check",
      text: "Hello from Nodemailer 10",
    });
    assert.ok(info.messageId);
    assert.equal(received.length, 1);
    assert.match(received[0], /Subject: Security upgrade SMTP check/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("mongoose 9.13.x compiles core models and sharp 0.35.x processes PNG buffers", async () => {
  assert.ok(mongoose.version.startsWith("9."));
  assert.equal(Court.modelName, "Court");
  assert.equal(Booking.modelName, "Booking");
  assert.equal(User.modelName, "User");

  const img = await sharp({
    create: { width: 4, height: 4, channels: 3, background: { r: 34, g: 197, b: 94 } },
  })
    .png()
    .toBuffer();
  const meta = await sharp(img).metadata();
  assert.equal(meta.format, "png");
  assert.equal(meta.width, 4);
  assert.equal(meta.height, 4);
});
