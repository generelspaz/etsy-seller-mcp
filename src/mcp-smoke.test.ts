import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const launcher = join(pluginRoot, "bin", "launch-mcp.sh");

test("live MCP stdio smoke test: initialize, tools/list (27 tools), tools/call etsy_auth_status", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "etsy-smoke-"));
  const child = spawn("bash", [launcher], {
    cwd: pluginRoot,
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: process.env.HOME ?? "/tmp",
      ETSY_TOKEN_FILE: join(tempDir, "tokens.json"),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  let buffer = "";
  const pending = new Map<number, (msg: Record<string, unknown>) => void>();

  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let nl: number;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (typeof msg.id === "number" && pending.has(msg.id)) {
        const resolve = pending.get(msg.id)!;
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  function send(id: number, method: string, params: Record<string, unknown> = {}) {
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for MCP response to ${method}. stderr: ${stderr}`));
      }, 10_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  try {
    const init = await send(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "smoke-test", version: "1.0.0" },
    });
    assert.ok(init.result, `Expected initialize result, got: ${JSON.stringify(init)}`);

    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n",
    );

    const list = await send(2, "tools/list", {});
    const tools = ((list.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
    assert.equal(tools.length, 27, `Expected 27 tools, got ${tools.length}: ${tools.join(", ")}`);

    const expectedTools = [
      "etsy_auth_status",
      "etsy_auth_start",
      "etsy_auth_complete",
      "etsy_get_shop",
      "etsy_list_listings",
      "etsy_get_listing",
      "etsy_get_listing_images",
      "etsy_get_inventory",
      "etsy_list_sections",
      "etsy_list_shipping_profiles",
      "etsy_list_return_policies",
      "etsy_list_processing_profiles",
      "etsy_search_taxonomy",
      "etsy_list_receipts",
      "etsy_get_receipt",
      "etsy_create_draft_listing",
      "etsy_update_draft_listing",
      "etsy_upload_listing_image",
      "etsy_upload_listing_file",
      "etsy_update_draft_inventory",
      "etsy_publish_listing",
      "etsy_update_active_listing",
      "etsy_deactivate_listing",
      "etsy_delete_listing",
      "etsy_delete_listing_image",
      "etsy_update_active_inventory",
      "etsy_create_receipt_shipment",
    ];
    for (const expected of expectedTools) {
      assert.ok(tools.includes(expected), `Missing expected tool: ${expected}`);
    }

    const statusCall = await send(3, "tools/call", {
      name: "etsy_auth_status",
      arguments: {},
    });
    const content = (statusCall.result as { content: Array<{ text: string }> }).content;
    const parsedStatus = JSON.parse(content[0].text) as { ready: boolean; hasApiKey: boolean };
    assert.equal(parsedStatus.ready, false);
    assert.equal(parsedStatus.hasApiKey, false);
  } finally {
    child.kill("SIGTERM");
    rmSync(tempDir, { recursive: true, force: true });
  }
});
