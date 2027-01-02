// ============================================================================
// app.ts — Hono application factory. Registers the routes that mirror
// apfel-plus's Server.swift: /health, /v1/models, /v1/chat/completions.
// ============================================================================

import { join } from "node:path";
import { type Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { AUTO_MODEL_ID, ModelBackend, type ModelID } from "./backend/ModelBackend.js";
import { FinishReason, FinishReasonResolver } from "./chat/FinishReasonResolver.js";
import { inspectImageInput } from "./chat/ImageInput.js";
import { ToolResolution } from "./chat/ToolResolution.js";
import { translateMessagesForFm } from "./context/backend-adapter.js";
import {
  AUTO_ROUTE_RECENT_TURNS,
  defaultOutputReserveForWindow,
  resolveContextConfig,
  resolveModelWindow,
} from "./context/config.js";
import { BoundaryEnclosure } from "./context/enclosure.js";
import {
  HopBudgetError,
  addUsage,
  containsInternalToolLeak,
  inferWithinCap,
  isCutHiddenCall,
  resolveVirtualizeHops,
} from "./context/hop-loop.js";
import { latestUserText } from "./context/map-reduce.js";
import { resolveContextSessionId } from "./context/session-id.js";
import { ContextStore } from "./context/store.js";
import { CachedTokenizer } from "./context/tokenizer.js";
import { type VirtualizedContext, VirtualizedRunner } from "./context/virtualized-runner.js";
import { AfmError } from "./errors/AfmError.js";
import { normalizeResponseFormat } from "./fm-serve/response-format.js";
import type { McpStdioClient } from "./mcp/McpClient.js";
import {
  ChatCompletionRequest,
  type OpenAIMessage,
  type OpenAITool,
  messageText,
} from "./openai/index.js";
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
import type { InferenceService, InferenceUsage } from "./sdk/InferenceService.js";
import { prepareBudgetedContext } from "./session/ContextBudget.js";
import { type PromptCompressionMode, compressMessages } from "./session/PromptCompressor.js";
import { type CollectedReply, Session, type SessionOptions } from "./session/Session.js";
import { JSONFenceStripper } from "./tools/JSONFenceStripper.js";
import { type ParsedToolCall, ToolCallHandler } from "./tools/ToolCallHandler.js";
import { invalidToolCallReason, toolCallCorrectionPrompt } from "./tools/ToolCallValidation.js";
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
  const cachedTokenizer = new CachedTokenizer(join(contextConfig.cacheDir, "token-counts.sqlite"));
  const quotaUsage = config.quotaUsage ?? createQuotaUsageService();
  const pccGate = new PccGate(config.pccStatus ?? createPccStatusProbe());
  contextCleanup.set(app, () => {
    contextRunner.close();
    cachedTokenizer.close();
  });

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
    const sdkParams = [
      "temperature",
      "max_tokens",
      "seed",
      "stream",
      "tools",
      "tool_choice",
      "response_format",
    ];
    const fmServeParams = [...sdkParams, "top_p"];
    const pccParams = [...fmServeParams, "reasoning_effort"];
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
          supported_parameters: config.useSdkForSystem ? sdkParams : fmServeParams,
          unsupported_parameters: unsupported,
          notes:
            "Apple Foundation Models system model. Routed to fm-serve-anywhere model 'system' " +
            "through the fm-serve backend by default, or on-device via javascript-apple-fm-sdk when useSdkForSystem is enabled. " +
            "Single-image input (image_url content) is supported only on fm-serve routes. " +
            "reasoning_effort is accepted but ignored for 'system' (it applies to 'pcc' only). " +
            "response_format is forwarded natively on fm-serve routes. " +
            "Unsupported parameters are rejected with 400 when present (except n=1 and logprobs=false).",
        },
        {
          id: "pcc",
          object: "model",
          created: 1719792000,
          owned_by: "apple",
          context_window: pccContextWindow,
          supported_parameters: pccParams,
          unsupported_parameters: unsupported,
          notes:
            "The `pcc` model on the fm-serve backend, invoked via fm-serve-anywhere and Apple's fm CLI. " +
            "Runs inference on Apple's Private Cloud Compute infrastructure. " +
            "Supports reasoning_effort ('low', 'medium', or 'high'), single-image input (image_url content), " +
            "and native structured-output response_format.",
        },
        {
          id: AUTO_MODEL_ID,
          object: "model",
          created: 1719792000,
          owned_by: "apple",
          context_window: pccContextWindow,
          supported_parameters: pccParams,
          unsupported_parameters: unsupported,
          notes:
            "Pseudo-model: `system` with escalation to `pcc`. Requests use the virtualize context strategy, " +
            "start on `system`, and may spend PCC quota. Completions report the model that answered. " +
            "reasoning_effort applies only when `pcc` answers; single-image input (image_url content) " +
            "and native response_format are forwarded on fm-serve routes.",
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

    const failure = ChatRequestValidator.validate(request, {
      useSdkForSystem: config.useSdkForSystem,
    });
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
    // Validation already rejected invalid/multiple/on-device image inputs.
    const image = inspectImageInput(request).image;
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
    // Client-supplied tool calls are returned to the client, so validate them
    // against their schemas and retry once on a broken call.
    const clientTools = resolved.injected ? undefined : effectiveTools;

    const strategy = request.x_context_strategy ?? (autoRoute ? "virtualize" : "compact");
    let instructions: string | undefined;
    /** Window split of a virtualized request; the reserve is what a reply may use. */
    let virtualTier: RouteTier | undefined;
    /** Input token budget for explicit routes, used to decide whether a retry fits. */
    let explicitInputBudget: number | undefined;
    /** Output tokens left after the input budget; passed as maxTokens when unset. */
    let outputLimit: number | undefined;
    let finalInstructions: string | undefined;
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
      const retriever = new BoundaryEnclosure(contextStore, session.sessionId);
      enclosure = retriever;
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
      outputLimit = outputReserve;
      const pccTier = routeTier("pcc", request);
      const renderWith = (
        messages: OpenAIMessage[],
        tools: OpenAITool[],
      ): { prompt: string; instructions: string | undefined } => {
        const translated = translateMessagesForFm(messages);
        return {
          prompt: translated.prompt,
          instructions: virtualizedInstructions(translated.instructions, tools),
        };
      };
      // `system` calls retrieval whenever it is offered, even for text it already
      // has, so it is offered only when it can return something new.
      const render = (context: VirtualizedContext) =>
        context.selfContained
          ? renderWith(context.plainMessages, context.tools)
          : renderWith(context.messages, [...context.tools, ...retriever.definitions()]);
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
      const translated = render(virtual);
      finalInstructions = renderWith(virtual.plainMessages, virtual.tools).instructions;
      if (autoRoute) {
        return respondAuto(c, {
          request,
          virtual,
          rendered: { ...translated, finalInstructions },
          enclosure,
          sessionId: session.sessionId,
          startModel: route.model,
          tools: effectiveTools ?? [],
          mcpClients: resolved.injected ? config.mcpClients : undefined,
          image,
        });
      }
      let contextTokens: number;
      try {
        contextTokens = await countVirtualTokens(translated.prompt, translated.instructions);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        debug(`virtualized token counting failed: ${message}`);
        return c.json({ error: { message, type: "invalid_request_error" } }, 400);
      }
      virtualTier = { contextWindow, outputReserve };
      explicitInputBudget = contextWindow - outputReserve;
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
        explicitInputBudget = contextWindow - outputReserve;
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
          // fm-serve forwards response_format natively; only the on-device SDK
          // route still prompt-engineers the schema into its instructions.
          responseFormat: backend === "onDevice" ? request.response_format : undefined,
          contextWindow,
          outputReserve,
          maxRecentTurns: request.x_context_max_turns ?? config.contextMaxRecentTurns,
          strategy: request.x_context_strategy === "none" ? "none" : "compact",
          countTokens:
            backend === "onDevice"
              ? (prompt, instructions) => config.inference.tokenCountForPrompt(prompt, instructions)
              : undefined,
        });
        outputLimit = prepared.outputReserve;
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

    /** Whether a corrective prompt still fits the route's input budget. */
    const correctionFits = async (prompt: string): Promise<boolean> => {
      if (explicitInputBudget == null) return false;
      try {
        const tokens =
          backend === "onDevice"
            ? await config.inference.tokenCountForPrompt(prompt, instructions)
            : await cachedTokenizer.count(prompt, instructions);
        return tokens <= explicitInputBudget;
      } catch {
        return false;
      }
    };

    /** Returns a corrective prompt when a client tool call is invalid, else null. */
    const invalidToolCallCorrection = async (
      rawContent: string,
      calls: ParsedToolCall[] | null,
      finishReason: string,
    ): Promise<string | null> => {
      if (!clientTools || clientTools.length === 0) return null;
      if (finishReason === "length") return null;
      const reason = invalidToolCallReason(rawContent, calls, clientTools);
      if (!reason) return null;
      const correction = toolCallCorrectionPrompt(promptText, reason);
      if (!(await correctionFits(correction))) return null;
      debug(`explicit tool call rejected: ${reason}`);
      return correction;
    };

    const generation: SessionOptions =
      backend === "fmServe"
        ? fmServeGeneration(request, route.model, request.max_tokens ?? outputLimit, image)
        : {
            temperature: request.temperature,
            // The reserve is the reply's room in the window. `fm-serve-anywhere`
            // forwards a set maxTokens as the model's output limit.
            maxTokens: request.max_tokens ?? outputLimit,
            topP: request.top_p,
            seed: request.seed,
          };
    const hiddenGeneration: SessionOptions =
      backend === "fmServe"
        ? fmServeGeneration(request, route.model, request.max_tokens ?? outputLimit, image, {
            responseFormat: false,
          })
        : generation;

    /**
     * Resolve hidden hops, and MCP calls when the server injected those tools.
     * Virtualize never streams partial text to the client. A streaming request
     * still reads its replies as streams, so that one cut off by the context
     * window keeps its text and ends with `length`, as it does without virtualize.
     */
    const resolveVirtualTurn = async (onHop?: (hop: number) => Promise<void>) => {
      const retriever = enclosure;
      if (!retriever || !virtualTier) throw new Error("Virtualize context was not initialized.");
      const inputBudget = virtualTier.contextWindow - virtualTier.outputReserve;
      const signal = c.req.raw.signal;
      const infer = (prompt: string) =>
        inferWithinCap<CollectedReply>(async (maxTokens) => {
          const options = { ...generation, maxTokens };
          if (!request.stream) return session.respond(prompt, options, signal);
          const reply = await session.collect(prompt, options, signal);
          // Asking again needs a longer prompt, which would overflow as well.
          if (reply.overflow && isCutHiddenCall(reply.content)) throw reply.overflow;
          return reply;
        }, generation.maxTokens);
      const inferHidden = (prompt: string) =>
        inferWithinCap<CollectedReply>(async (maxTokens) => {
          const options = { ...hiddenGeneration, maxTokens };
          if (!request.stream) return session.respond(prompt, options, signal);
          const reply = await session.collect(prompt, options, signal);
          if (reply.overflow && isCutHiddenCall(reply.content)) throw reply.overflow;
          return reply;
        }, hiddenGeneration.maxTokens);
      const inferFinal = (prompt: string) =>
        Session.open(config.inference, backend, finalInstructions, route.model).respond(
          prompt,
          generation,
          c.req.raw.signal,
        );
      const resolvePrompt = async (prompt: string) =>
        resolveVirtualizeHops({
          initial: await infer(prompt),
          prompt,
          maxInternalHops: contextConfig.maxInternalHops,
          enclosure: retriever,
          inputBudget,
          countTokens: (next) => cachedTokenizer.count(next, instructions),
          infer: inferHidden,
          final: {
            infer: inferFinal,
            countTokens: (next) => cachedTokenizer.count(next, finalInstructions),
          },
          onHop,
        });
      const first = await resolvePrompt(promptText);
      const correction = await invalidToolCallCorrection(
        first.rawContent,
        first.clientCalls,
        first.finishReason,
      );
      const turn = correction
        ? await (async () => {
            const retry = await resolvePrompt(correction);
            return { ...retry, usage: addUsage(first.usage, retry.usage) };
          })()
        : first;
      if (!turn.clientCalls || !resolved.injected || !config.mcpClients) return turn;
      const executed = await runMcpTools(turn.clientCalls, config.mcpClients, debug);
      const followup = await resolvePrompt(buildToolFollowupPrompt(promptText, executed));
      return { ...followup, usage: addUsage(turn.usage, followup.usage), clientCalls: null };
    };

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

          const bufferForTools = Boolean(effectiveTools && effectiveTools.length > 0);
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

          const writeToolCalls = async (calls: ParsedToolCall[]) => {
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
          };

          if (strategy !== "virtualize") {
            for await (const event of session.stream(promptText, generation, c.req.raw.signal)) {
              if (event.kind === "delta") {
                if (bufferForTools) buffered += event.text;
                else await writeContentDelta(event.text);
              } else {
                completionTokens = event.usage.completionTokens;
                promptTokens = event.usage.promptTokens;
                finishReason = event.finishReason;
                if (event.overflow) debug("stream cut off by the context window");
              }
            }
            if (bufferForTools) {
              const correction = await invalidToolCallCorrection(
                buffered,
                ToolCallHandler.detectToolCall(buffered),
                finishReason,
              );
              if (correction) {
                const firstPromptTokens = promptTokens;
                const firstCompletionTokens = completionTokens;
                buffered = "";
                for await (const event of session.stream(
                  correction,
                  generation,
                  c.req.raw.signal,
                )) {
                  if (event.kind === "delta") {
                    buffered += event.text;
                  } else {
                    promptTokens = firstPromptTokens + event.usage.promptTokens;
                    completionTokens = firstCompletionTokens + event.usage.completionTokens;
                    finishReason = event.finishReason;
                    if (event.overflow) debug("stream cut off by the context window");
                  }
                }
              }
            }
          }

          if (strategy === "virtualize") {
            const turn = await resolveVirtualTurn(async (hop) => {
              await stream.write(`: hop=${hop}\n\n`);
            });
            promptTokens = turn.usage.promptTokens;
            completionTokens = turn.usage.completionTokens;
            finishReason = turn.finishReason;
            if (turn.clientCalls) await writeToolCalls(turn.clientCalls);
            else await writeContentDelta(cleanContent(turn.content));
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
              await writeToolCalls(calls);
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
          const failure = describeFailure(err);
          debug(`stream error: ${failure.label}`);
          if (failure.refusal) {
            for (const choice of refusalChunks(failure.refusal)) {
              await stream.writeSSE({
                data: JSON.stringify({
                  id: requestId,
                  object: "chat.completion.chunk",
                  created,
                  model: modelName,
                  choices: [choice],
                }),
              });
            }
          } else {
            await stream.writeSSE({ data: JSON.stringify(failure.body) });
          }
          await stream.writeSSE({ data: "[DONE]" });
        } finally {
          await session.close();
        }
      });
    }

    // MARK: - Non-streaming branch
    try {
      const virtualTurn = strategy === "virtualize" ? await resolveVirtualTurn() : undefined;
      let content: string;
      let finishReason: string;
      let usage: InferenceUsage;
      if (virtualTurn) {
        ({ content, finishReason, usage } = virtualTurn);
      } else {
        const reply = await session.respond(promptText, generation, c.req.raw.signal);
        ({ content, finishReason, usage } = reply);
        const correction = await invalidToolCallCorrection(
          content,
          effectiveTools && effectiveTools.length > 0
            ? ToolCallHandler.detectToolCall(content)
            : null,
          finishReason,
        );
        if (correction) {
          const retry = await session.respond(correction, generation, c.req.raw.signal);
          usage = addUsage(usage, retry.usage);
          content = retry.content;
          finishReason = retry.finishReason;
        }
      }

      // Tool-call detection: when the model emitted the documented
      // {"tool_calls": ...} envelope, surface it as proper OpenAI
      // tool_calls on the assistant message with finish_reason=tool_calls.
      const calls = virtualTurn
        ? virtualTurn.clientCalls
        : effectiveTools && effectiveTools.length > 0
          ? ToolCallHandler.detectToolCall(content)
          : null;

      // MCP auto-execute: when MCP injected the tool list, we run the tool
      // ourselves and re-prompt for the final natural-language answer.
      if (calls && calls.length > 0 && resolved.injected && config.mcpClients) {
        const executed = await runMcpTools(calls, config.mcpClients, debug);
        const followupPrompt = buildToolFollowupPrompt(promptText, executed);
        const followup = await session.respond(followupPrompt, generation, c.req.raw.signal);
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
      const failure = describeFailure(err);
      debug(`chat completion error: ${failure.label}`);
      return failure.refusal
        ? c.json(refusalCompletion(requestId, created, modelName, failure.refusal))
        : c.json(failure.body, failure.status);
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
      rendered: { prompt: string; instructions?: string; finalInstructions?: string };
      sessionId: string;
      startModel: ModelID;
      tools: OpenAITool[];
      mcpClients: McpStdioClient[] | undefined;
      image?: string;
    },
  ): Promise<Response> {
    const { request, virtual, rendered } = turn;
    const signal = c.req.raw.signal;
    const generationFor = (model: ModelID, maxTokens: number | undefined, responseFormat = true) =>
      fmServeGeneration(request, model, maxTokens, turn.image, { responseFormat });
    const clientSystem = request.messages
      .filter((message) => message.role === "system")
      .map((message) => messageText(message))
      .filter(Boolean)
      .join("\n\n");
    let lastModel = turn.startModel;
    const infer = async (
      model: ModelID,
      prompt: string,
      instructions: string | undefined,
      maxTokens: number | undefined,
      responseFormat = true,
    ) => {
      lastModel = model;
      const session = Session.open(config.inference, "fmServe", instructions, model);
      try {
        return await session.respond(
          prompt,
          generationFor(model, maxTokens, responseFormat),
          signal,
        );
      } finally {
        await session.close();
      }
    };
    const cappedInfer = (
      model: ModelID,
      prompt: string,
      instructions: string | undefined,
      maxTokens: number | undefined,
      responseFormat: boolean,
    ) =>
      inferWithinCap(
        (retryTokens) =>
          infer(
            model,
            prompt,
            instructions,
            request.max_tokens ?? retryTokens ?? maxTokens,
            responseFormat,
          ),
        request.max_tokens,
      );
    const base: Omit<AutoRouteOptions, "onProgress"> = {
      startModel: turn.startModel,
      messages: virtual.messages,
      question: latestUserText(request.messages),
      instructions: rendered.instructions,
      finalInstructions: rendered.finalInstructions,
      prompt: rendered.prompt,
      answerInstructions: virtualizedInstructions(clientSystem, virtual.tools),
      tools: turn.tools,
      multiFile: isMultiFileTurn(request.messages),
      tiers: { system: routeTier("system", request), pcc: routeTier("pcc", request) },
      gate: pccGate,
      enclosure: turn.enclosure,
      maxInternalHops: contextConfig.maxInternalHops,
      store: contextStore,
      sessionId: turn.sessionId,
      countTokens: (text, instructions) => cachedTokenizer.count(text, instructions),
      infer: (model, prompt, instructions, maxTokens) =>
        cappedInfer(model, prompt, instructions, maxTokens, true),
      hopInfer: (model, prompt, instructions, maxTokens) =>
        cappedInfer(model, prompt, instructions, maxTokens, false),
      inferNotes: (prompt, instructions) => infer("system", prompt, instructions, undefined, false),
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
        prompt: buildToolFollowupPrompt(rendered.prompt, executed),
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
        const failure = describeFailure(err);
        debug(`auto route error: ${failure.label}`);
        return failure.refusal
          ? c.json(refusalCompletion(id, created, lastModel, failure.refusal))
          : c.json(failure.body, failure.status);
      }
    }

    return streamSSE(c, async (stream) => {
      const writeChunk = (model: ModelID, fields: Record<string, unknown>) =>
        stream.writeSSE({
          data: JSON.stringify({ id, object: "chat.completion.chunk", created, model, ...fields }),
        });
      try {
        // Chunks carry the model that answered, so none is sent until routing
        // settles. Comments keep the connection alive meanwhile.
        const result = await run(async (event) => {
          await stream.write(`: ${event}\n\n`);
        });
        const { calls, content, finishReason, usage } = present(result);
        const write = (fields: Record<string, unknown>) => writeChunk(result.model, fields);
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
        const failure = describeFailure(err);
        debug(`auto route error: ${failure.label}`);
        if (failure.refusal) {
          for (const choice of refusalChunks(failure.refusal)) {
            await writeChunk(lastModel, { choices: [choice] });
          }
        } else {
          await stream.writeSSE({ data: JSON.stringify(failure.body) });
        }
      }
      await stream.writeSSE({ data: "[DONE]" });
    });
  }

  return app;
}

/** Turn a thrown value into the wire error, or into a refusal to report as a completion. */
function describeFailure(err: unknown) {
  if (err instanceof HopBudgetError) {
    return {
      label: err.message,
      refusal: undefined,
      status: 400 as const,
      body: { error: { message: err.message, type: "invalid_request_error" } },
    };
  }
  const classified = AfmError.classify(err);
  const message = AfmError.openAIMessage(classified);
  return {
    label: `${AfmError.cliLabel(classified)} ${message}`,
    refusal: classified.kind === "refusal" ? classified.explanation : undefined,
    status: AfmError.httpStatusCode(classified) as 400 | 429 | 500 | 503,
    body: { error: { message, type: AfmError.openAIType(classified) } },
  };
}

function refusalCompletion(id: string, created: number, model: ModelID, refusal: string) {
  return {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: null, refusal },
        finish_reason: FinishReason.openAIValue("contentFilter"),
        logprobs: null,
      },
    ],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

function refusalChunks(refusal: string) {
  return [
    { index: 0, delta: { role: "assistant", refusal }, finish_reason: null, logprobs: null },
    {
      index: 0,
      delta: {},
      finish_reason: FinishReason.openAIValue("contentFilter"),
      logprobs: null,
    },
  ];
}

/** Build fm-serve session options, omitting undefined and gating reasoning to PCC. */
function fmServeGeneration(
  request: ChatCompletionRequest,
  model: ModelID,
  maxTokens: number | undefined,
  image: string | undefined,
  options: { responseFormat?: boolean } = {},
): SessionOptions {
  const responseFormat =
    options.responseFormat === false ? undefined : normalizeResponseFormat(request.response_format);
  return {
    temperature: request.temperature,
    maxTokens,
    topP: request.top_p,
    seed: request.seed,
    ...(model === "pcc" && request.reasoning_effort !== undefined
      ? { reasoningEffort: request.reasoning_effort }
      : {}),
    ...(responseFormat ? { responseFormat } : {}),
    ...(image !== undefined ? { image } : {}),
  };
}

/** Add tool schemas once, after all context (response_format is native on fm-serve). */
function virtualizedInstructions(
  context: string | undefined,
  tools: OpenAITool[],
): string | undefined {
  return [context, toolInstructions(tools)].filter(Boolean).join("\n\n") || undefined;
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
