// ============================================================================
// tools.ts — Fixture-backed tools for agent evaluation scenarios.
//
// `bash` accepts only the scenario's fixed action list, file tools stay inside
// the workspace, and `web_fetch` resolves from an in-memory fixture map so live
// loops never depend on the network or the host shell's command surface.
// ============================================================================

import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export const AGENT_TOOLS = [
  {
    type: "function",
    function: {
      name: "bash",
      description: "Run one of the scenario's fixed verification commands.",
      parameters: {
        type: "object",
        properties: { command: { type: "string", description: "Exact allowed command" } },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read the UTF-8 contents of a file in the workspace.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Relative file path" } },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Write UTF-8 content to a file, creating parent directories if needed.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path" },
          content: { type: "string", description: "Complete file contents" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_fetch",
      description: "Fetch documentation fixtures registered for this scenario.",
      parameters: {
        type: "object",
        properties: { url: { type: "string", description: "Fixture URL" } },
        required: ["url"],
      },
    },
  },
] as const;

export interface ToolkitOptions {
  workspaceDir: string;
  webFixtures?: Record<string, string>;
  /** Exact shell commands the agent may run; anything else is rejected. */
  allowedCommands?: readonly string[];
}

export class SandboxedToolkit {
  private readonly webFixtures: Record<string, string>;
  private readonly allowedCommands: ReadonlySet<string>;

  constructor(private readonly options: ToolkitOptions) {
    this.webFixtures = options.webFixtures ?? {};
    this.allowedCommands = new Set(options.allowedCommands ?? []);
  }

  private resolveSafePath(relPath: string): string {
    const root = path.resolve(this.options.workspaceDir);
    const resolved = path.resolve(root, relPath);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) {
      throw new Error(`Path traversal blocked: ${relPath}`);
    }
    return resolved;
  }

  async execute(call: ToolCall): Promise<{ output: string; validJson: boolean }> {
    let args: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(call.function.arguments || "{}");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { output: "Error: arguments must be a JSON object", validJson: false };
      }
      args = parsed as Record<string, unknown>;
    } catch {
      return { output: "Error: invalid JSON arguments", validJson: false };
    }

    try {
      switch (call.function.name) {
        case "bash": {
          const command = String(args.command ?? "").trim();
          if (!this.allowedCommands.has(command)) {
            return {
              output: `Rejected command. Allowed: ${[...this.allowedCommands].join(", ") || "(none)"}`,
              validJson: false,
            };
          }
          const [binary, ...rest] = command.split(/\s+/);
          if (!binary) return { output: "Rejected empty command", validJson: false };
          try {
            const { stdout, stderr } = await execFileAsync(binary, rest, {
              cwd: this.options.workspaceDir,
              timeout: 30_000,
              maxBuffer: 4 * 1024 * 1024,
              env: { PATH: process.env.PATH ?? "", NO_COLOR: "1" },
            });
            return {
              output: `EXIT_CODE: 0\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`.trim(),
              validJson: true,
            };
          } catch (err) {
            const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
            return {
              output:
                `EXIT_CODE: ${e.code ?? 1}\nSTDOUT:\n${e.stdout ?? ""}\nSTDERR:\n${e.stderr ?? e.message ?? ""}`.trim(),
              validJson: true,
            };
          }
        }
        case "read_file": {
          const fullPath = this.resolveSafePath(String(args.path ?? ""));
          return { output: await fs.readFile(fullPath, "utf8"), validJson: true };
        }
        case "write_file": {
          const fullPath = this.resolveSafePath(String(args.path ?? ""));
          await fs.mkdir(path.dirname(fullPath), { recursive: true });
          await fs.writeFile(fullPath, String(args.content ?? ""), "utf8");
          return { output: `Wrote ${String(args.path)}`, validJson: true };
        }
        case "web_fetch": {
          const url = String(args.url ?? "");
          const body = this.webFixtures[url];
          return {
            output: body ?? `HTTP 404: no fixture registered for ${url}`,
            validJson: body !== undefined,
          };
        }
        default:
          return { output: `Unknown tool: ${call.function.name}`, validJson: false };
      }
    } catch (err) {
      return { output: `Tool error: ${(err as Error).message}`, validJson: true };
    }
  }
}
