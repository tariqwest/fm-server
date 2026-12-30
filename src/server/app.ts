// ============================================================================
// app.ts — Hono application factory. Registers the routes that mirror
// apfel-plus's Server.swift: /health, /v1/models, /v1/chat/completions.
// ============================================================================

import { type Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { AUTO_MODEL_ID, ModelBackend, type ModelID } from "./backend/ModelBackend.js";
import { FinishReason, FinishReasonResolver } from "./chat/FinishReasonResolver.js";
import { ToolResolution } from "./chat/ToolResolution.js";
import {
  translateMessagesForFm,
  withGenerationControlInstructions,
} from "./context/backend-adapter.js";
import {
  AUTO_ROUTE_RECENT_TURNS,
  defaultOutputReserveForWindow,
  resolveContextConfig,
  resolveModelWindow,
} from "./context/config.js";
import { BoundaryEnclosure } from "./context/enclosure.js";
import {
  HopBudgetError,
  HopLimitError,
  addUsage,
  resolveVirtualizeHops,
} from "./context/hop-loop.js";
import { latestUserText } from "./context/map-reduce.js";
import { resolveContextSessionId } from "./context/session-id.js";
import { ContextStore } from "./context/store.js";
import { CachedTokenizer } from "./context/tokenizer.js";
import { type VirtualizedContext, VirtualizedRunner } from "./context/virtualized-runner.js";
import { AfmError } from "./errors/AfmError.js";
import type { McpStdioClient } from "./mcp/McpClient.js";
import { ChatCompletionRequest, type OpenAITool, messageText } from "./openai/index.js";
import {
  type PccStatusProbe,
  type QuotaUsageService,
  createPccStatusProbe,
  createQuotaUsageService,
} from "./quota/QuotaService.js";
import {
  type AutoRouteOptions,
  type AutoRouteResult,
  PccGate,
  type RouteTier,
  isMultiFileTurn,
  runAutoRoute,
} from "./router/escalation.js";
import type { InferenceService } from "./sdk/InferenceService.js";
import { prepareBudgetedContext } from "./session/ContextBudget.js";
import { type PromptCompressionMode, compressMessages } from "./session/PromptCompressor.js";
import { Session } from "./session/Session.js";
import { JSONFenceStripper } from "./tools/JSONFenceStripper.js";
import { ToolCallHandler } from "./tools/ToolCallHandler.js";
import { ChatRequestValidator } from "./validators/ChatRequestValidator.js";
import { VERSION } from "./version.js";

const contextCleanup = new WeakMap<Hono, () => void>();

export interface AppConfig {
  /** Bearer token clients must present. Set to null/undefined to disable auth. */
  token?: string | null;
  /** In-process javascript-apple-fm-sdk inference service. */
  inference: InferenceService;
  /** Opt in to the SDK backend for requests using model `system`. */
  useSdkForSystem?: boolean;
  /**
   * Global context-window override. When set, it wins for every model.
   * Otherwise `system` uses the SDK window (4k, or 8k when the SDK reports it)
   * and `pcc` uses 32768.
   */
  contextWindow?: number;
  /**
   * Maximum number of recent user/assistant turns to retain. `compact` defaults
   * to 4; `virtualize` keeps what fits the token budget unless this is set.
   */
  contextMaxRecentTurns?: number;
  /** Default output-token reservation when max_tokens is omitted (default 512). */
  contextOutputReserve?: number;
  /** Pre-budget prompt compression mode (default "off"). */
  contextCompression?: PromptCompressionMode | "ccr";
  contextCacheDir?: string;
  contextMaxRamMb?: number;
  contextMaxDiskMb?: number;
  contextWatermarkRatio?: number;
  contextMaxInternalHops?: number;
  /** Optional set of MCP servers whose tools are injected when the client sent none. */
  mcpClients?: McpStdioClient[];
  /** Quota usage provider; defaults to `fm quota-usage` via fm-serve-anywhere. */
  quotaUsage?: QuotaUsageService;
  /** PCC availability for automatic routing; defaults to the `fm serve` health payload. */
  pccStatus?: PccStatusProbe;
  /** Debug log function. */
  debug?: (msg: string) => void;
}

export function createApp(config: AppConfig): Hono {
  const app = new Hono();
  const debug = config.debug ?? (() => {});
  const contextConfig = resolveContextConfig(config);
  const contextStore = new ContextStore(contextConfig);
  const contextRunner = new VirtualizedRunner(contextStore, contextConfig);
  const cachedTokenizer = new CachedTokenizer();
  const quotaUsage = config.quotaUsage ?? createQuotaUsageService();
  const pccGate = new PccGate(config.pccStatus ?? createPccStatusProbe());
  contextCleanup.set(app, () => contextRunner.close());

  // MARK: - Bearer auth
  app.use("*", async (c, next) => {
    if (!config.token) {
      await next();
      return;
    }
    // /health doesn't require auth so health checks survive a misconfigured client.
    if (c.req.path === "/health") {
      await next();
      return;
    }
    const header = c.req.header("authorization") ?? "";
    if (header !== `Bearer ${config.token}`) {
      return c.json(
        {
          error: {
            message: "Missing or invalid bearer token.",
            type: "invalid_request_error",
          },
        },
        401,
        { "WWW-Authenticate": "Bearer" },
      );
    }
    await next();
  });

  // MARK: - /health
  app.get("/health", (c) => {
    return c.json({
      status: "ok",
      model: "system",
      version: VERSION,
    });
  });

  // MARK: - /v1/models
  app.get("/v1/models", (c) => {
    const sharedParams = [
      "temperature",
      "max_tokens",
      "seed",
      "stream",
      "tools",
      "tool_choice",
      "response_format",
    ];
    const unsupported = ["logprobs", "n", "stop", "presence_penalty", "frequency_penalty"];
    const windowConfig = {
      contextWindow: config.contextWindow,
      inference: config.inference,
    };
    const systemBackend = config.useSdkForSystem ? "onDevice" : "fmServe";
    const systemContextWindow = resolveModelWindow("system", systemBackend, windowConfig);
    const pccContextWindow = resolveModelWindow("pcc", "fmServe", windowConfig);
    return c.json({
      object: "list",
      data: [
        {
          id: "system",
          object: "model",
          created: 1719792000,
          owned_by: "apple",
          context_window: systemContextWindow,
          supported_parameters: sharedParams,
          unsupported_parameters: unsupported,
          notes:
            "Apple Foundation Models system model. Routed to fm-serve-anywhere model 'system' " +
            "through the fm-serve backend by default, or on-device via javascript-apple-fm-sdk when useSdkForSystem is enabled. " +
            "Unsupported parameters are rejected with 400 when present (except n=1 and logprobs=false).",
        },
        {
          id: "pcc",
          object: "model",
          created: 1719792000,
          owned_by: "apple",
          context_window: pccContextWindow,
          supported_parameters: sharedParams,
          unsupported_parameters: unsupported,
          notes:
            "The `pcc` model on the fm-serve backend, invoked via fm-serve-anywhere and Apple's fm CLI. " +
            "Runs inference on Apple's Private Cloud Compute infrastructure.",
        },
        {
          id: AUTO_MODEL_ID,
          object: "model",
          created: 1719792000,
          owned_by: "apple",
          context_window: pccContextWindow,
          supported_parameters: sharedParams,
          unsupported_parameters: unsupported,
          notes:
            "Pseudo-model: `system` with escalation to `pcc`. Requests use the virtualize context strategy, " +
            "start on `system`, and may spend PCC quota. Completions report the model that answered.",
        },
      ],
    });
  });

  // MARK: - GET /v1/quota-usage
  app.get("/v1/quota-usage", async (c) => {
    const rawModel = c.req.query("model");
    const model = rawModel === undefined ? undefined : ModelBackend.normalizeModelID(rawModel);
    if (rawModel !== undefined && model === null) {
      return c.json(
        {
          error: {
            message: "Parameter 'model' must be 'system' or 'pcc'.",
            type: "invalid_request_error",
            param: "model",
          },
        },
        400,
      );
    }

    try {
      const rows = await quotaUsage.list(model ?? undefined);
      return c.json({
        object: "list",
        data: rows.map((row) => ({ object: "quota_usage", ...row })),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      debug(`quota usage error: ${message}`);
      return c.json(
        {
          error: {
            message: `Quota usage is unavailable: ${message}`,
            type: "server_error",
          },
        },
        503,
      );
    }
  });

  // MARK: - POST /v1/chat/completions
  app.post("/v1/chat/completions", async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json(
        { error: { message: "Invalid JSON body", type: "invalid_request_error" } },
        400,
      );
    }

    const parsed = ChatCompletionRequest.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: {
            message: `Request body validation failed: ${parsed.error.message}`,
            type: "invalid_request_error",
          },
        },
        400,
      );
    }
    const request = parsed.data;

    const failure = ChatRequestValidator.validate(request);
    if (failure) {
      debug(ChatRequestValidator.event(failure));
      return c.json(
        {
          error: {
            message: ChatRequestValidator.message(failure),
            type: "invalid_request_error",
          },
        },
        400,
      );
    }

    const route = ModelBackend.resolveRoute(request.model, config.useSdkForSystem);
    const autoRoute = ModelBackend.isAuto(request.model) || request.x_route === "auto";
    // Automatic routing virtualizes, which needs fm-serve even for `system`.
    const backend = autoRoute ? "fmServe" : route.backend;
    for (const [name, value] of [
      ["x_context_output_reserve", request.x_context_output_reserve],
      ["x_context_max_turns", request.x_context_max_turns],
      ["contextOutputReserve", config.contextOutputReserve],
      ["contextMaxRecentTurns", config.contextMaxRecentTurns],
    ] as const) {
      if (value != null && (!Number.isInteger(value) || value <= 0)) {
        return c.json(
          {
            error: {
              message: `Parameter '${name}' must be a positive integer`,
              type: "invalid_request_error",
            },
          },
          400,
        );
      }
    }

    // Inject MCP-discovered tools when the client sent none. The flag tells us
    // whether to auto-execute resulting tool calls (true only when MCP injected
    // them; client-supplied tools are returned to the client for execution).
    const mcpTools: OpenAITool[] = [];
    if (config.mcpClients && config.mcpClients.length > 0) {
      for (const m of config.mcpClients) {
        try {
          mcpTools.push(...(await m.listTools()));
        } catch (err) {
          debug(`mcp listTools failed (continuing): ${err}`);
        }
      }
    }
    const resolved = ToolResolution.resolve(request.tools ?? null, mcpTools);
    const effectiveTools = resolved.tools ?? undefined;

    const strategy = request.x_context_strategy ?? (autoRoute ? "virtualize" : "compact");
    let instructions: string | undefined;
    let hopInputBudget: number | undefined;
    let promptText: string;
    let enclosure: BoundaryEnclosure | undefined;
    if (strategy === "virtualize") {
      if (backend !== "fmServe") {
        return c.json(
          {
            error: {
              message: "The virtualize context strategy currently requires the fm-serve backend.",
              type: "invalid_request_error",
            },
          },
          400,
        );
      }
      const session = resolveContextSessionId({
        header: c.req.header("x-session-id"),
        body: request.x_session_id,
        messages: request.messages,
        warn: debug,
      });
      if (session.error) {
        return c.json(
          {
            error: {
              message: session.error,
              type: "invalid_request_error",
              param: c.req.header("x-session-id") ? "x-session-id" : "x_session_id",
            },
          },
          400,
        );
      }
      enclosure = new BoundaryEnclosure(contextStore, session.sessionId);
      const internalTools = enclosure.definitions();
      const countVirtualTokens = (text: string, instructions?: string) =>
        cachedTokenizer.count(text, instructions);
      const contextWindow = resolveModelWindow(route.model, backend, {
        contextWindow: config.contextWindow,
        inference: config.inference,
      });
      const outputReserve =
        request.x_context_output_reserve ??
        request.max_tokens ??
        config.contextOutputReserve ??
        512;
      const pccTier = routeTier("pcc", request);
      const render = (context: VirtualizedContext) => {
        const translated = translateMessagesForFm(context.messages);
        return {
          prompt: translated.prompt,
          instructions: virtualizedInstructions(request, translated.instructions, [
            ...context.tools,
            ...internalTools,
          ]),
        };
      };
      let virtual: VirtualizedContext;
      try {
        virtual = await contextRunner.prepareWithinBudget(
          request.messages,
          effectiveTools ?? [],
          session.sessionId,
          {
            render,
            countTokens: countVirtualTokens,
            ...(autoRoute
              ? {
                  inputTokens: pccTier.contextWindow - pccTier.outputReserve,
                  maxRecentTurns: contextConfig.maxRecentTurns ?? AUTO_ROUTE_RECENT_TURNS,
                }
              : { inputTokens: contextWindow - outputReserve }),
          },
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        debug(`virtualized context preparation failed: ${message}`);
        return c.json({ error: { message, type: "invalid_request_error" } }, 400);
      }
      if (autoRoute) {
        return respondAuto(c, {
          request,
          virtual,
          enclosure,
          sessionId: session.sessionId,
          startModel: route.model,
          tools: effectiveTools ?? [],
          mcpClients: resolved.injected ? config.mcpClients : undefined,
        });
      }
      const translated = render(virtual);
      let contextTokens: number;
      try {
        contextTokens = await countVirtualTokens(translated.prompt, translated.instructions);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        debug(`virtualized token counting failed: ${message}`);
        return c.json({ error: { message, type: "invalid_request_error" } }, 400);
      }
      hopInputBudget = contextWindow - outputReserve;
      if (contextTokens + outputReserve > contextWindow) {
        return c.json(
          {
            error: {
              message: `Request context exceeds the virtualized input budget (${contextTokens} tokens).`,
              type: "invalid_request_error",
            },
          },
          400,
        );
      }
      debug(
        `virtualized context: compacted=${virtual.compactedMessages}, tools=${virtual.tools.length}, tokens=${contextTokens}`,
      );
      instructions = translated.instructions;
      promptText = translated.prompt;
    } else {
      // Prepare and budget the full folded context before opening an inference session.
      let prepared: Awaited<ReturnType<typeof prepareBudgetedContext>>;
      try {
        const contextWindow = resolveModelWindow(route.model, backend, {
          contextWindow: config.contextWindow,
          inference: config.inference,
        });
        const outputReserve =
          request.x_context_output_reserve ??
          request.max_tokens ??
          config.contextOutputReserve ??
          512;
        const compression: PromptCompressionMode =
          request.x_context_compression === "ccr" || config.contextCompression === "ccr"
            ? "off"
            : (request.x_context_compression ?? config.contextCompression ?? "off");
        const compressed = compressMessages(request.messages, compression);
        if (compressed.stats.messagesChanged > 0) {
          debug(
            `context compression (${compression}): ${compressed.stats.messagesChanged} messages changed; ${compressed.stats.charsBefore} → ${compressed.stats.charsAfter} chars`,
          );
        }
        prepared = await prepareBudgetedContext({
          messages: compressed.messages,
          tools: effectiveTools,
          injectToolInstructions: effectiveTools != null && effectiveTools.length > 0,
          responseFormat: request.response_format,
          contextWindow,
          outputReserve,
          maxRecentTurns: request.x_context_max_turns ?? config.contextMaxRecentTurns,
          strategy: request.x_context_strategy === "none" ? "none" : "compact",
          countTokens:
            backend === "onDevice"
              ? (prompt, instructions) => config.inference.tokenCountForPrompt(prompt, instructions)
              : undefined,
        });
        if (prepared.compactedMessages > 0) {
          debug(
            `context compacted: ${prepared.compactedMessages} history messages removed; ${prepared.promptTokens}/${contextWindow - prepared.outputReserve} prompt tokens estimated`,
          );
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        debug(`context preparation failed: ${message}`);
        return c.json(
          {
            error: {
              message,
              type: "invalid_request_error",
            },
          },
          400,
        );
      }
      instructions = prepared.instructions;
      promptText = prepared.finalPrompt;
    }

    let session: Session;
    try {
      session = await Session.open(config.inference, backend, instructions, route.model);
    } catch (err) {
      const classified = AfmError.classify(err);
      return c.json(
        {
          error: {
            message: AfmError.openAIMessage(classified),
            type: AfmError.openAIType(classified),
          },
        },
        AfmError.httpStatusCode(classified) as 400 | 401 | 403 | 404 | 429 | 500 | 503,
      );
    }

    const requestId = `chatcmpl-${cryptoRandomId()}`;
    const created = Math.floor(Date.now() / 1000);
    const modelName = route.model;
    // When the client asked for JSON output, strip any markdown fences off
    // the model's response. Apple's on-device model sometimes wraps JSON in
    // ```json ... ``` despite our explicit instructions otherwise.
    const wantsJson =
      request.response_format?.type === "json_object" ||
      request.response_format?.type === "json_schema";
    const cleanContent = (raw: string): string => (wantsJson ? JSONFenceStripper.strip(raw) : raw);

    // MARK: - Streaming branch
    if (request.stream) {
      const includeUsage = request.stream_options?.include_usage === true;
      return streamSSE(c, async (stream) => {
        let completionTokens = 0;
        let promptTokens = 0;
        let finishReason: string = FinishReason.openAIValue("stop");

        try {
          // Role chunk first (OpenAI wire format).
          await stream.writeSSE({
            data: JSON.stringify({
              id: requestId,
              object: "chat.completion.chunk",
              created,
              model: modelName,
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant" },
                  finish_reason: null,
                  logprobs: null,
                },
              ],
            }),
          });

          const generation = {
            temperature: request.temperature,
            maxTokens: request.max_tokens,
            seed: request.seed,
          };
          const virtualize = strategy === "virtualize";
          const bufferForTools = virtualize || Boolean(effectiveTools && effectiveTools.length > 0);
          let buffered = "";

          const writeContentDelta = async (text: string) => {
            if (!text) return;
            await stream.writeSSE({
              data: JSON.stringify({
                id: requestId,
                object: "chat.completion.chunk",
                created,
                model: modelName,
                choices: [
                  {
                    index: 0,
                    delta: { content: text },
                    finish_reason: null,
                    logprobs: null,
                  },
                ],
              }),
            });
          };

          for await (const event of session.stream(promptText, generation, c.req.raw.signal)) {
            if (event.kind === "delta") {
              if (bufferForTools) buffered += event.text;
              else await writeContentDelta(event.text);
            } else {
              completionTokens = event.usage.completionTokens;
              promptTokens = event.usage.promptTokens;
              finishReason = event.finishReason;
            }
          }

          if (virtualize) {
            if (!enclosure) {
              throw new Error("Virtualize session enclosure was not initialized.");
            }
            try {
              const hopped = await resolveVirtualizeHops({
                initial: {
                  content: buffered,
                  finishReason,
                  usage: {
                    promptTokens,
                    completionTokens,
                    totalTokens: promptTokens + completionTokens,
                  },
                },
                prompt: promptText,
                maxInternalHops: contextConfig.maxInternalHops,
                enclosure,
                inputBudget: hopInputBudget,
                countTokens: (followupPrompt) =>
                  cachedTokenizer.count(followupPrompt, instructions),
                infer: async (followupPrompt) => {
                  const followup = await session.respond(
                    followupPrompt,
                    generation,
                    c.req.raw.signal,
                  );
                  return {
                    content: followup.content,
                    finishReason: followup.finishReason,
                    usage: followup.usage,
                  };
                },
                onHop: async (hop) => {
                  await stream.write(`: hop=${hop}\n\n`);
                },
              });
              buffered = hopped.content;
              finishReason = hopped.finishReason;
              promptTokens = hopped.usage.promptTokens;
              completionTokens = hopped.usage.completionTokens;
              const calls = hopped.clientCalls;
              if (calls && calls.length > 0 && resolved.injected && config.mcpClients) {
                const executed = await runMcpTools(calls, config.mcpClients, debug);
                const followupPrompt = buildToolFollowupPrompt(promptText, executed);
                for await (const event of session.stream(
                  followupPrompt,
                  generation,
                  c.req.raw.signal,
                )) {
                  if (event.kind === "delta") {
                    await writeContentDelta(event.text);
                  } else {
                    promptTokens += event.usage.promptTokens;
                    completionTokens += event.usage.completionTokens;
                    finishReason = event.finishReason;
                  }
                }
              } else if (calls && calls.length > 0) {
                finishReason = FinishReason.openAIValue(
                  FinishReasonResolver.resolve({
                    hasToolCalls: true,
                    completionTokens,
                    maxTokens: request.max_tokens,
                  }),
                );
                await stream.writeSSE({
                  data: JSON.stringify({
                    id: requestId,
                    object: "chat.completion.chunk",
                    created,
                    model: modelName,
                    choices: [
                      {
                        index: 0,
                        delta: {
                          tool_calls: calls.map((call, index) => ({
                            index,
                            id: call.id,
                            type: "function",
                            function: { name: call.name, arguments: call.argumentsString },
                          })),
                        },
                        finish_reason: null,
                        logprobs: null,
                      },
                    ],
                  }),
                });
              } else {
                await writeContentDelta(cleanContent(buffered));
              }
            } catch (err) {
              if (err instanceof HopLimitError) {
                await stream.writeSSE({
                  data: JSON.stringify({
                    error: { message: err.message, type: "server_error" },
                  }),
                });
                await stream.writeSSE({ data: "[DONE]" });
                return;
              }
              if (err instanceof HopBudgetError) {
                await stream.writeSSE({
                  data: JSON.stringify({
                    error: { message: err.message, type: "invalid_request_error" },
                  }),
                });
                await stream.writeSSE({ data: "[DONE]" });
                return;
              }
              throw err;
            }
          } else if (bufferForTools) {
            const calls = ToolCallHandler.detectToolCall(buffered);
            if (calls && calls.length > 0 && resolved.injected && config.mcpClients) {
              const executed = await runMcpTools(calls, config.mcpClients, debug);
              const followupPrompt = buildToolFollowupPrompt(promptText, executed);
              for await (const event of session.stream(
                followupPrompt,
                generation,
                c.req.raw.signal,
              )) {
                if (event.kind === "delta") {
                  await writeContentDelta(event.text);
                } else {
                  promptTokens += event.usage.promptTokens;
                  completionTokens += event.usage.completionTokens;
                  finishReason = event.finishReason;
                }
              }
            } else if (calls && calls.length > 0) {
              finishReason = FinishReason.openAIValue(
                FinishReasonResolver.resolve({
                  hasToolCalls: true,
                  completionTokens,
                  maxTokens: request.max_tokens,
                }),
              );
              await stream.writeSSE({
                data: JSON.stringify({
                  id: requestId,
                  object: "chat.completion.chunk",
                  created,
                  model: modelName,
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: calls.map((call, index) => ({
                          index,
                          id: call.id,
                          type: "function",
                          function: { name: call.name, arguments: call.argumentsString },
                        })),
                      },
                      finish_reason: null,
                      logprobs: null,
                    },
                  ],
                }),
              });
            } else {
              await writeContentDelta(cleanContent(buffered));
            }
          }

          // Final finish chunk.
          await stream.writeSSE({
            data: JSON.stringify({
              id: requestId,
              object: "chat.completion.chunk",
              created,
              model: modelName,
              choices: [
                {
                  index: 0,
                  delta: {},
                  finish_reason: finishReason,
                  logprobs: null,
                },
              ],
            }),
          });

          if (includeUsage) {
            await stream.writeSSE({
              data: JSON.stringify({
                id: requestId,
                object: "chat.completion.chunk",
                created,
                model: modelName,
                choices: [],
                usage: {
                  prompt_tokens: promptTokens,
                  completion_tokens: completionTokens,
                  total_tokens: promptTokens + completionTokens,
                },
              }),
            });
          }

          await stream.writeSSE({ data: "[DONE]" });
        } catch (err) {
          const classified = AfmError.classify(err);
          debug(`stream error: ${AfmError.cliLabel(classified)}`);
          await stream.writeSSE({
            data: JSON.stringify({
              error: {
                message: AfmError.openAIMessage(classified),
                type: AfmError.openAIType(classified),
              },
            }),
          });
          await stream.writeSSE({ data: "[DONE]" });
        } finally {
          await session.close();
        }
      });
    }

    // MARK: - Non-streaming branch
    try {
      const result = await session.respond(
        promptText,
        {
          temperature: request.temperature,
          maxTokens: request.max_tokens,
          seed: request.seed,
        },
        c.req.raw.signal,
      );

      let content = result.content;
      let finishReason = result.finishReason;
      let usage = result.usage;
      let hoppedClientCalls: ReturnType<typeof ToolCallHandler.detectToolCall> = null;
      if (strategy === "virtualize") {
        if (!enclosure) {
          throw new Error("Virtualize session enclosure was not initialized.");
        }
        try {
          const hopped = await resolveVirtualizeHops({
            initial: {
              content: result.content,
              finishReason: result.finishReason,
              usage: result.usage,
            },
            prompt: promptText,
            maxInternalHops: contextConfig.maxInternalHops,
            enclosure,
            inputBudget: hopInputBudget,
            countTokens: (followupPrompt) => cachedTokenizer.count(followupPrompt, instructions),
            infer: async (followupPrompt) => {
              const followup = await session.respond(
                followupPrompt,
                {
                  temperature: request.temperature,
                  maxTokens: request.max_tokens,
                  seed: request.seed,
                },
                c.req.raw.signal,
              );
              return {
                content: followup.content,
                finishReason: followup.finishReason,
                usage: followup.usage,
              };
            },
          });
          content = hopped.content;
          finishReason = hopped.finishReason;
          usage = hopped.usage;
          hoppedClientCalls = hopped.clientCalls;
        } catch (err) {
          if (err instanceof HopLimitError) {
            return c.json(
              {
                error: {
                  message: err.message,
                  type: "server_error",
                },
              },
              500,
            );
          }
          if (err instanceof HopBudgetError) {
            return c.json(
              {
                error: {
                  message: err.message,
                  type: "invalid_request_error",
                },
              },
              400,
            );
          }
          throw err;
        }
      }

      // Tool-call detection: when the model emitted the documented
      // {"tool_calls": ...} envelope, surface it as proper OpenAI
      // tool_calls on the assistant message with finish_reason=tool_calls.
      const calls =
        strategy === "virtualize"
          ? hoppedClientCalls
          : effectiveTools && effectiveTools.length > 0
            ? ToolCallHandler.detectToolCall(content)
            : null;

      // MCP auto-execute: when MCP injected the tool list, we run the tool
      // ourselves and re-prompt for the final natural-language answer.
      if (calls && calls.length > 0 && resolved.injected && config.mcpClients) {
        const executed = await runMcpTools(calls, config.mcpClients, debug);
        const followupPrompt = buildToolFollowupPrompt(promptText, executed);
        const followup = await session.respond(
          followupPrompt,
          {
            temperature: request.temperature,
            maxTokens: request.max_tokens,
            seed: request.seed,
          },
          c.req.raw.signal,
        );
        return c.json({
          id: requestId,
          object: "chat.completion",
          created,
          model: modelName,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: cleanContent(followup.content) },
              finish_reason: followup.finishReason,
              logprobs: null,
            },
          ],
          usage: {
            prompt_tokens: usage.promptTokens + followup.usage.promptTokens,
            completion_tokens: usage.completionTokens + followup.usage.completionTokens,
            total_tokens: usage.totalTokens + followup.usage.totalTokens,
          },
        });
      }

      if (calls && calls.length > 0) {
        const toolFinishReason = FinishReason.openAIValue(
          FinishReasonResolver.resolve({
            hasToolCalls: true,
            completionTokens: usage.completionTokens,
            maxTokens: request.max_tokens,
          }),
        );
        return c.json({
          id: requestId,
          object: "chat.completion",
          created,
          model: modelName,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: calls.map((c) => ({
                  id: c.id,
                  type: "function",
                  function: { name: c.name, arguments: c.argumentsString },
                })),
              },
              finish_reason: toolFinishReason,
              logprobs: null,
            },
          ],
          usage: {
            prompt_tokens: usage.promptTokens,
            completion_tokens: usage.completionTokens,
            total_tokens: usage.totalTokens,
          },
        });
      }

      return c.json({
        id: requestId,
        object: "chat.completion",
        created,
        model: modelName,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: cleanContent(content) },
            finish_reason: finishReason,
            logprobs: null,
          },
        ],
        usage: {
          prompt_tokens: usage.promptTokens,
          completion_tokens: usage.completionTokens,
          total_tokens: usage.totalTokens,
        },
      });
    } catch (err) {
      const classified = AfmError.classify(err);
      debug(
        `chat completion error: ${AfmError.cliLabel(classified)} ${AfmError.openAIMessage(classified)}`,
      );
      return c.json(
        {
          error: {
            message: AfmError.openAIMessage(classified),
            type: AfmError.openAIType(classified),
          },
        },
        AfmError.httpStatusCode(classified) as 400 | 401 | 403 | 404 | 429 | 500 | 503,
      );
    } finally {
      await session.close();
    }
  });

  /** Window and output reserve that automatic routing uses for a model. */
  function routeTier(model: ModelID, request: ChatCompletionRequest): RouteTier {
    const contextWindow = resolveModelWindow(model, "fmServe", {
      contextWindow: config.contextWindow,
      inference: config.inference,
    });
    const outputReserve =
      request.x_context_output_reserve ??
      request.max_tokens ??
      config.contextOutputReserve ??
      Math.min(defaultOutputReserveForWindow(contextWindow), Math.floor(contextWindow / 2));
    return { contextWindow, outputReserve };
  }

  /** Serve a request routed by `auto` or `x_route: "auto"`. */
  async function respondAuto(
    c: Context,
    turn: {
      request: ChatCompletionRequest;
      virtual: VirtualizedContext;
      enclosure: BoundaryEnclosure;
      sessionId: string;
      startModel: ModelID;
      tools: OpenAITool[];
      mcpClients: McpStdioClient[] | undefined;
    },
  ): Promise<Response> {
    const { request, virtual } = turn;
    const signal = c.req.raw.signal;
    const generation = {
      temperature: request.temperature,
      maxTokens: request.max_tokens,
      seed: request.seed,
    };
    const translated = translateMessagesForFm(virtual.messages);
    const clientSystem = request.messages
      .filter((message) => message.role === "system")
      .map((message) => messageText(message))
      .filter(Boolean)
      .join("\n\n");
    const base: Omit<AutoRouteOptions, "onProgress"> = {
      startModel: turn.startModel,
      messages: virtual.messages,
      question: latestUserText(request.messages),
      instructions: virtualizedInstructions(request, translated.instructions, [
        ...virtual.tools,
        ...turn.enclosure.definitions(),
      ]),
      prompt: translated.prompt,
      answerInstructions: virtualizedInstructions(request, clientSystem, virtual.tools),
      tools: turn.tools,
      multiFile: isMultiFileTurn(request.messages),
      tiers: { system: routeTier("system", request), pcc: routeTier("pcc", request) },
      gate: pccGate,
      enclosure: turn.enclosure,
      maxInternalHops: contextConfig.maxInternalHops,
      store: contextStore,
      sessionId: turn.sessionId,
      countTokens: (text, instructions) => cachedTokenizer.count(text, instructions),
      infer: async (model, prompt, instructions) => {
        const session = Session.open(config.inference, "fmServe", instructions, model);
        try {
          return await session.respond(prompt, generation, signal);
        } finally {
          await session.close();
        }
      },
      signal,
      debug,
    };

    const run = async (onProgress?: AutoRouteOptions["onProgress"]): Promise<AutoRouteResult> => {
      const first = await runAutoRoute({ ...base, onProgress });
      if (!first.clientCalls || !turn.mcpClients) return first;
      const executed = await runMcpTools(first.clientCalls, turn.mcpClients, debug);
      const results = executed.map((entry) => `${entry.name}: ${entry.result}`).join("\n");
      // The tools already ran, so only the follow-up may change tier.
      const followup = await runAutoRoute({
        ...base,
        onProgress,
        startModel: first.model,
        messages: [...virtual.messages, { role: "tool", content: results }],
        prompt: buildToolFollowupPrompt(translated.prompt, executed),
      });
      return { ...followup, usage: addUsage(first.usage, followup.usage), clientCalls: null };
    };

    const id = `chatcmpl-${cryptoRandomId()}`;
    const created = Math.floor(Date.now() / 1000);
    const wantsJson =
      request.response_format?.type === "json_object" ||
      request.response_format?.type === "json_schema";
    const present = (result: AutoRouteResult) => {
      const calls = result.clientCalls?.map((call) => ({
        id: call.id,
        type: "function" as const,
        function: { name: call.name, arguments: call.argumentsString },
      }));
      return {
        calls,
        content: wantsJson ? JSONFenceStripper.strip(result.content) : result.content,
        finishReason: calls ? FinishReason.openAIValue("toolCalls") : result.finishReason,
        usage: {
          prompt_tokens: result.usage.promptTokens,
          completion_tokens: result.usage.completionTokens,
          total_tokens: result.usage.totalTokens,
        },
      };
    };
    const describeError = (err: unknown) => {
      const classified = AfmError.classify(err);
      debug(
        `auto route error: ${AfmError.cliLabel(classified)} ${AfmError.openAIMessage(classified)}`,
      );
      return {
        status: AfmError.httpStatusCode(classified) as 400 | 401 | 403 | 404 | 429 | 500 | 503,
        body: {
          error: {
            message: AfmError.openAIMessage(classified),
            type: AfmError.openAIType(classified),
          },
        },
      };
    };

    if (!request.stream) {
      try {
        const result = await run();
        const { calls, content, finishReason, usage } = present(result);
        return c.json({
          id,
          object: "chat.completion",
          created,
          model: result.model,
          choices: [
            {
              index: 0,
              message: calls
                ? { role: "assistant", content: null, tool_calls: calls }
                : { role: "assistant", content },
              finish_reason: finishReason,
              logprobs: null,
            },
          ],
          usage,
        });
      } catch (err) {
        const { status, body } = describeError(err);
        return c.json(body, status);
      }
    }

    return streamSSE(c, async (stream) => {
      try {
        // Chunks carry the model that answered, so none is sent until routing
        // settles. Comments keep the connection alive meanwhile.
        const result = await run(async (event) => {
          await stream.write(`: ${event}\n\n`);
        });
        const { calls, content, finishReason, usage } = present(result);
        const write = (fields: Record<string, unknown>) =>
          stream.writeSSE({
            data: JSON.stringify({
              id,
              object: "chat.completion.chunk",
              created,
              model: result.model,
              ...fields,
            }),
          });
        const writeDelta = (delta: Record<string, unknown>, finish: string | null = null) =>
          write({ choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }] });
        await writeDelta({ role: "assistant" });
        if (calls) {
          await writeDelta({ tool_calls: calls.map((call, index) => ({ index, ...call })) });
        } else if (content) {
          await writeDelta({ content });
        }
        await writeDelta({}, finishReason);
        if (request.stream_options?.include_usage === true) await write({ choices: [], usage });
      } catch (err) {
        await stream.writeSSE({ data: JSON.stringify(describeError(err).body) });
      }
      await stream.writeSSE({ data: "[DONE]" });
    });
  }

  return app;
}

/** Add tool schemas, the response format, and generation controls once, after all context. */
function virtualizedInstructions(
  request: ChatCompletionRequest,
  context: string | undefined,
  tools: OpenAITool[],
): string | undefined {
  return withGenerationControlInstructions(
    [context, toolInstructions(tools), responseFormatInstructions(request)]
      .filter(Boolean)
      .join("\n\n") || undefined,
    { temperature: request.temperature, maxTokens: request.max_tokens, seed: request.seed },
  );
}

function toolInstructions(tools: OpenAITool[]): string {
  if (tools.length === 0) return "";
  return [
    ToolCallHandler.buildOutputFormatInstructions(tools.map((tool) => tool.function.name)),
    ToolCallHandler.buildFallbackPrompt(
      tools.map(({ function: { name, description, parameters } }) => ({
        name,
        description,
        parametersJSON: parameters ? JSON.stringify(parameters) : undefined,
      })),
    ),
  ].join("\n\n");
}

function responseFormatInstructions(request: ChatCompletionRequest): string {
  if (request.response_format?.type === "json_object")
    return "Respond with valid JSON only, without markdown fences.";
  if (request.response_format?.type === "json_schema")
    return `Respond with JSON matching this schema: ${JSON.stringify(request.response_format.json_schema.schema)}`;
  return "";
}

export function closeAppContext(app: Hono): void {
  contextCleanup.get(app)?.();
  contextCleanup.delete(app);
}

function cryptoRandomId(): string {
  // 12-char base16 — matches apfel-plus's chatcmpl-xxxxxxxxxxxx shape.
  return Array.from(crypto.getRandomValues(new Uint8Array(6)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

interface ExecutedToolCall {
  name: string;
  args: string;
  result: string;
  isError: boolean;
}

/**
 * Execute every detected tool call against the registered MCP clients.
 * Tries each client in order until one of them lists the named tool; if no
 * client claims the tool we surface a structured error.
 */
async function runMcpTools(
  calls: { id: string; name: string; argumentsString: string }[],
  clients: McpStdioClient[],
  debug: (msg: string) => void,
): Promise<ExecutedToolCall[]> {
  const out: ExecutedToolCall[] = [];
  for (const call of calls) {
    let executed = false;
    for (const client of clients) {
      try {
        // Tools are cached in McpStdioClient, so we can call callTool directly
        // If the tool doesn't exist, callTool will fail and we'll try the next client
        const result = await client.callTool(call.name, call.argumentsString);
        out.push({ name: call.name, args: call.argumentsString, result, isError: false });
      } catch (err) {
        // Try the next client if this one doesn't have the tool or failed
        continue;
      }
      executed = true;
      break;
    }
    if (!executed) {
      out.push({
        name: call.name,
        args: call.argumentsString,
        result: `tool '${call.name}' not found on any registered MCP server`,
        isError: true,
      });
    }
  }
  return out;
}

function buildToolFollowupPrompt(userPrompt: string, executed: ExecutedToolCall[]): string {
  const formatted = executed
    .map((e) => (e.isError ? `${e.name} (error): ${e.result}` : `${e.name}: ${e.result}`))
    .join("\n");
  return `The user asked: ${userPrompt}\n\nThe tool returned:\n${formatted}\n\nAnswer the user's question using this result.`;
}
