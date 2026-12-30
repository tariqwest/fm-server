// ============================================================================
// runner.ts — Bounded client-side agent loop for the live evaluation matrix.
//
// The loop talks to /v1/chat/completions exactly as an external client would:
// it posts the transcript, executes the returned tool calls locally against a
// fixture-backed toolkit, appends the tool results, and repeats until the model
// answers or the step budget runs out.
// ============================================================================

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { closeAppContext, createApp } from "../../../src/server/app.js";
import { ModelBackend } from "../../../src/server/backend/ModelBackend.js";
import {
  defaultOutputReserveForWindow,
  resolveModelWindow,
} from "../../../src/server/context/config.js";
import type { OpenAIMessage } from "../../../src/server/openai/index.js";
import type { InferenceService } from "../../../src/server/sdk/InferenceService.js";
import { estimatedTokens, pressureTurns } from "./fixtures.js";
import type {
  AgentScenario,
  CommandResult,
  EvalCompression,
  EvalStrategy,
  GradeReport,
} from "./scenarios.js";
import { AGENT_TOOLS, SandboxedToolkit, type ToolCall } from "./tools.js";

const execFileAsync = promisify(execFile);

export interface TurnMetrics {
  step: number;
  finishReason: string;
  rawChars: number;
  estimatedTokens: number;
  promptTokens: number;
}

export type TerminationReason = "answer" | "max_steps" | "error";

export interface AgentRunMetrics {
  scenarioId: string;
  model: string;
  strategy: EvalStrategy;
  compression: EvalCompression;
  termination: TerminationReason;
  answer: string;
  answers: string[];
  error?: string;
  steps: number;
  toolCalls: number;
  invalidToolCalls: number;
  turns: TurnMetrics[];
  rawChars: number;
  estimatedTokens: number;
  promptTokens: number;
  peakPromptTokens: number;
  overflow: boolean;
  elapsedMs: number;
  webFetches: string[];
  grade: GradeReport | null;
}

export interface RunAgentOptions {
  model?: string;
  strategy: EvalStrategy;
  compression: EvalCompression;
  contextWindow?: number;
  outputReserve?: number;
  maxRecentTurns?: number;
  maxSteps?: number;
  onEvent?: (line: string) => void;
}

function stubInference(): InferenceService {
  return {
    contextSize: 4096,
    tokenCountForPrompt: async (text: string) => Math.ceil(text.length / 4),
    tokenCountForResponse: async (text: string) => Math.ceil(text.length / 4),
    openSession: () => {
      throw new Error("The SDK backend must not open for fm-serve evaluation runs");
    },
  } as unknown as InferenceService;
}

function messageChars(messages: OpenAIMessage[]): number {
  return messages.reduce((sum, message) => {
    if (typeof message.content === "string") return sum + message.content.length;
    if (Array.isArray(message.content)) {
      return (
        sum +
        message.content.reduce(
          (parts, part) => parts + (part.type === "text" ? part.text.length : 0),
          0,
        )
      );
    }
    if (message.tool_calls?.length) {
      return (
        sum +
        message.tool_calls.reduce(
          (total, call) => total + call.function.name.length + call.function.arguments.length,
          0,
        )
      );
    }
    return sum;
  }, 0);
}

async function runHostCommand(workspaceDir: string, command: string): Promise<CommandResult> {
  const [binary, ...rest] = command.trim().split(/\s+/);
  if (!binary) return { code: 1, stdout: "", stderr: "empty command" };
  try {
    const { stdout, stderr } = await execFileAsync(binary, rest, {
      cwd: workspaceDir,
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", NO_COLOR: "1" },
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? e.message ?? "" };
  }
}

async function seedWorkspace(scenario: AgentScenario): Promise<string> {
  const workspaceDir = await mkdtemp(join(tmpdir(), `fm-agent-${scenario.id}-`));
  for (const [relative, content] of Object.entries(scenario.files)) {
    const fullPath = join(workspaceDir, relative);
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, content, "utf8");
  }
  return workspaceDir;
}

type ChatApp = ReturnType<typeof createApp>;

async function postChat(
  app: ChatApp,
  body: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const payload = JSON.stringify(body);
  for (let attempt = 0; ; attempt += 1) {
    const response = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(typeof body.x_session_id === "string" ? { "x-session-id": body.x_session_id } : {}),
      },
      body: payload,
    });
    const json = (await response.json().catch(() => ({
      error: { message: `HTTP ${response.status}: expected a JSON response` },
    }))) as Record<string, unknown>;
    const error = json?.error as { message?: string } | undefined;
    // Retry only transient throttling, not quota exhaustion or other failures.
    if (response.status !== 429 || !/is rate limited/i.test(error?.message ?? "") || attempt >= 2) {
      return { status: response.status, json };
    }
    await Bun.sleep(5_000 * 2 ** attempt);
  }
}

interface ChoiceMessage {
  content?: string | null;
  tool_calls?: ToolCall[];
}

interface Choice {
  message: ChoiceMessage;
  finish_reason?: string | null;
}

/**
 * Run one scenario end to end. Every call gets a fresh workspace and context
 * cache so no artifact or SQLite state leaks between matrix rows.
 */
export async function runAgentScenario(
  scenario: AgentScenario,
  options: RunAgentOptions,
): Promise<AgentRunMetrics> {
  const started = performance.now();
  const requestedModel = options.model ?? process.env.FM_SERVER_EVAL_MODEL ?? "pcc";
  const model = ModelBackend.normalizeModelID(requestedModel) ?? "pcc";
  const inference = stubInference();
  const contextWindow =
    options.contextWindow ?? resolveModelWindow(model, "fmServe", { inference });
  const outputReserve = options.outputReserve ?? defaultOutputReserveForWindow(contextWindow);
  const maxRecentTurns = options.maxRecentTurns ?? 4;
  const maxSteps = options.maxSteps ?? scenario.maxSteps;

  const workspaceDir = await seedWorkspace(scenario);
  const contextCacheDir = await mkdtemp(join(tmpdir(), `fm-agent-cache-${scenario.id}-`));
  const toolkit = new SandboxedToolkit({
    workspaceDir,
    ...(scenario.webFixtures ? { webFixtures: scenario.webFixtures } : {}),
    allowedCommands: scenario.allowedCommands,
  });

  const app = createApp({
    inference,
    contextCacheDir,
    contextWindow,
    contextOutputReserve: outputReserve,
    contextMaxRecentTurns: maxRecentTurns,
  });

  const messages: OpenAIMessage[] = [
    { role: "system", content: scenario.systemPrompt },
    ...pressureTurns(14, scenario.pressureTurns),
    { role: "user", content: scenario.task },
  ];

  const turns: TurnMetrics[] = [];
  const answers: string[] = [];
  const webFetches: string[] = [];
  let steps = 0;
  let toolCalls = 0;
  let invalidToolCalls = 0;
  let promptTokens = 0;
  let peakPromptTokens = 0;
  let overflow = false;
  let termination: TerminationReason = "max_steps";
  let error: string | undefined;
  let answer = "";

  try {
    const phases: Array<string | undefined> = [undefined, scenario.followUp];
    for (const followUp of phases) {
      if (followUp !== undefined) {
        messages.push({ role: "assistant", content: answer });
        messages.push({ role: "user", content: followUp });
      }
      let step = 0;
      termination = "max_steps";
      while (step < maxSteps) {
        step += 1;
        steps += 1;
        const rawChars = messageChars(messages);
        const body: Record<string, unknown> = {
          model,
          messages,
          tools: AGENT_TOOLS,
          x_context_strategy: options.strategy,
          x_context_compression: options.compression,
          x_context_output_reserve: outputReserve,
          x_session_id: `eval-${scenario.id}`,
        };
        const { status, json } = await postChat(app, body);
        if (status !== 200) {
          const envelope = json.error as { message?: string } | undefined;
          const message = envelope?.message ?? `HTTP ${status}`;
          if (/budget|exceeds/i.test(message)) overflow = true;
          error = message;
          termination = "error";
          break;
        }
        const choice = (json.choices as Choice[] | undefined)?.[0];
        if (!choice) {
          error = "response contained no choices";
          termination = "error";
          break;
        }
        const usage = json.usage as { prompt_tokens?: number } | undefined;
        const turnPromptTokens = usage?.prompt_tokens ?? 0;
        promptTokens += turnPromptTokens;
        peakPromptTokens = Math.max(peakPromptTokens, turnPromptTokens);
        turns.push({
          step,
          finishReason: String(choice.finish_reason ?? "stop"),
          rawChars,
          estimatedTokens: estimatedTokens(
            messages
              .map((message) => (typeof message.content === "string" ? message.content : ""))
              .join(""),
          ),
          promptTokens: turnPromptTokens,
        });

        const calls = choice.message.tool_calls ?? [];
        if (calls.length === 0) {
          answer = typeof choice.message.content === "string" ? choice.message.content : "";
          answers.push(answer);
          termination = "answer";
          break;
        }

        messages.push({ role: "assistant", content: null, tool_calls: calls });
        for (const call of calls) {
          toolCalls += 1;
          const result = await toolkit.execute(call);
          if (!result.validJson) invalidToolCalls += 1;
          if (call.function.name === "web_fetch") {
            try {
              const args = JSON.parse(call.function.arguments) as { url?: string };
              if (args.url) webFetches.push(args.url);
            } catch {
              /* Invalid JSON is already counted as an invalid tool call. */
            }
          }
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: result.output,
          });
        }
        options.onEvent?.(`${scenario.id} ${options.strategy}/${options.compression} step ${step}`);
      }
      if (termination === "error") break;
    }

    const grade = await scenario.grade({
      workspaceDir,
      answers,
      runCommand: (command) => runHostCommand(workspaceDir, command),
      webFetches,
    });

    return {
      scenarioId: scenario.id,
      model,
      strategy: options.strategy,
      compression: options.compression,
      termination,
      answer,
      answers,
      ...(error ? { error } : {}),
      steps,
      toolCalls,
      invalidToolCalls,
      turns,
      rawChars: messageChars(messages),
      estimatedTokens: estimatedTokens(
        messages
          .map((message) => (typeof message.content === "string" ? message.content : ""))
          .join(""),
      ),
      promptTokens,
      peakPromptTokens,
      overflow,
      elapsedMs: performance.now() - started,
      webFetches,
      grade,
    };
  } finally {
    closeAppContext(app);
    await rm(workspaceDir, { recursive: true, force: true });
    await rm(contextCacheDir, { recursive: true, force: true });
  }
}

/** Summarize a grade report into pass/fail/known counts. */
export function summarizeGrade(report: GradeReport | null): {
  passed: number;
  failed: number;
  known: number;
} {
  const checks = report?.checks ?? [];
  return {
    passed: checks.filter((check) => check.passed).length,
    failed: checks.filter((check) => !check.passed && !check.knownGap).length,
    known: checks.filter((check) => !check.passed && check.knownGap).length,
  };
}
