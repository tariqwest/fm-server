import type { OpenAIMessage } from "../openai/index.js";
import { messageText } from "../openai/index.js";
import type { OpenAITool } from "../openai/index.js";
import {
  type CompactionResult,
  type MemoryHit,
  type TurnRoom,
  UNLIMITED_ROOM,
  compactTurns,
} from "./compactor.js";
import { PayloadPreprocessor } from "./preprocessors.js";
import { DEFAULT_CONTEXT_SESSION_ID } from "./session-id.js";
import type { ContextStore } from "./store.js";
import { ToolSchemaThinner } from "./tool-thinner.js";
import { type Turn, groupTurns, renderedChars, spillPointer } from "./turns.js";
import type { ContextEngineConfig } from "./types.js";

const RETRIEVAL_HINT =
  "Spilled artifacts can be retrieved with server-private tools. Call ccr_inspect with an artifact id, or memory_search with a query, when the prompt does not already contain the needed fact. A similar or partial memory excerpt does not count: if the exact fact is not present, call memory_search with distinctive terms from the question before answering or replying NOT PRESENT. Do not guess from an excerpt; prefer another search with better terms over NOT PRESENT when the answer may be in stored history. These tools are not available to the client.";

const MEMORY_CANDIDATES = 12;
const MAX_FIT_ATTEMPTS = 6;
/** First guess when the whole prompt is too large to be worth counting. */
const DEFAULT_TOKENS_PER_CHAR = 0.35;
/** No text is expected to pack more characters than this into one token. */
const MAX_CHARS_PER_TOKEN = 10;
/**
 * Room for a hidden hop once content was left out. A follow-up repeats the
 * prompt and adds about 100 tokens of wording, plus a notice of similar size and
 * some text for each artifact the model inspects at once.
 */
const HOP_ROOM = { tokens: 1024, share: 0.32 };
/** Room for one short hop when the prompt already holds the whole conversation. */
const COMPLETE_HOP_ROOM = { tokens: 512, share: 0.2 };
/** Room for asking again after an unusable reply, when no hop can happen. */
const RETRY_ROOM = { tokens: 128, share: 0.05 };

export interface VirtualizedContext {
  /** Prepared messages with the retrieval hint and artifact references. */
  messages: OpenAIMessage[];
  /** The same context without them, for a prompt that offers no retrieval. */
  plainMessages: OpenAIMessage[];
  /** True when retrieval could only return what `plainMessages` already hold. */
  selfContained: boolean;
  tools: OpenAITool[];
  compactedMessages: number;
}

export interface VirtualizeBudget {
  /** Resolved window minus the output reserve. */
  inputTokens: number;
  /** Final request text, including tool schemas and format instructions. */
  render: (context: VirtualizedContext) => { prompt: string; instructions?: string };
  countTokens: (prompt: string, instructions?: string) => Promise<number>;
  /** Operator cap on retained turns; the token budget always applies as well. */
  maxRecentTurns?: number;
}

interface IngestedRequest {
  systems: OpenAIMessage[];
  turns: Turn[];
  hits: MemoryHit[];
  query: string;
  spilled: boolean;
  storedElsewhere: boolean;
}

interface Candidate {
  context: VirtualizedContext;
  compaction: CompactionResult;
}

export class VirtualizedRunner {
  private readonly preprocessor = new PayloadPreprocessor();
  private readonly thinner = new ToolSchemaThinner();

  constructor(
    private readonly store: ContextStore,
    private readonly config: ContextEngineConfig,
  ) {}

  /** Prepare without a token budget; only an explicit turn cap evicts turns. */
  prepare(
    messages: OpenAIMessage[],
    tools: OpenAITool[] = [],
    sessionId = DEFAULT_CONTEXT_SESSION_ID,
  ): VirtualizedContext {
    const request = this.ingest(messages, sessionId);
    return this.commit(
      this.assemble(request, tools, UNLIMITED_ROOM, this.config.maxRecentTurns),
      sessionId,
    );
  }

  /**
   * Prepare a request that fits `budget.inputTokens`. When even the minimum is
   * larger, the smallest candidate is returned and the caller must reject it.
   */
  async prepareWithinBudget(
    messages: OpenAIMessage[],
    tools: OpenAITool[],
    sessionId: string,
    budget: VirtualizeBudget,
  ): Promise<VirtualizedContext> {
    const request = this.ingest(messages, sessionId);
    const assemble = (room: TurnRoom) =>
      this.assemble(request, tools, room, budget.maxRecentTurns ?? this.config.maxRecentTurns);
    const render = (candidate: Candidate) => {
      const { prompt, instructions } = budget.render(candidate.context);
      return { prompt, instructions, chars: prompt.length + (instructions?.length ?? 0) };
    };

    const leaving = (room: { tokens: number; share: number }) =>
      budget.inputTokens - Math.min(room.tokens, Math.floor(budget.inputTokens * room.share));
    const hard = leaving(HOP_ROOM);
    const soft = Math.min(hard, Math.floor(budget.inputTokens * this.config.watermarkRatio));
    const active = Math.floor((hard + soft) / 2);

    const full = assemble(UNLIMITED_ROOM);
    const fullText = render(full);
    let tokensPerChar = DEFAULT_TOKENS_PER_CHAR;
    let smallest: { candidate: Candidate; tokens: number } | undefined;
    if (fullText.chars <= budget.inputTokens * MAX_CHARS_PER_TOKEN) {
      const tokens = await budget.countTokens(fullText.prompt, fullText.instructions);
      const leftOut = request.spilled || full.compaction.evicted.length > 0;
      const limit = full.context.selfContained
        ? leaving(RETRY_ROOM)
        : leftOut
          ? soft
          : leaving(COMPLETE_HOP_ROOM);
      if (tokens <= limit) return this.commit(full, sessionId);
      smallest = { candidate: full, tokens };
      tokensPerChar = tokens / fullText.chars;
    }

    // Everything outside the turns, memory, and references: system text, tool
    // schemas, and the response format. Leaving something out
    // brings the retrieval tools in, so they count even if `full` has none.
    const withRetrieval = render({
      ...full,
      context: { ...full.context, selfContained: false },
    });
    const fixedChars =
      withRetrieval.chars -
      renderedChars([...full.compaction.context, ...full.compaction.conversation]);
    let previousChars = -1;
    let fullest: { candidate: Candidate; chars: number } | undefined;
    for (let attempt = 0; attempt < MAX_FIT_ATTEMPTS; attempt += 1) {
      const chars = (tokens: number) => tokens / tokensPerChar - fixedChars;
      const candidate = assemble({
        soft: chars(soft),
        active: chars(active),
        hard: chars(hard),
      });
      const text = render(candidate);
      if (text.chars === previousChars) break;
      previousChars = text.chars;
      const tokens = await budget.countTokens(text.prompt, text.instructions);
      if (!smallest || tokens < smallest.tokens) smallest = { candidate, tokens };
      if (tokens <= hard && (!fullest || text.chars > fullest.chars)) {
        fullest = { candidate, chars: text.chars };
      }
      const observed = tokens / text.chars;
      if (tokens > hard) {
        tokensPerChar = Math.max(observed, tokensPerChar) * 1.05;
      } else if (observed > tokensPerChar * 1.03 || observed < tokensPerChar * 0.9) {
        tokensPerChar = observed;
      } else {
        return this.commit(candidate, sessionId);
      }
    }
    // Density estimates can oscillate between attempts; keep the most content that still fits.
    if (fullest) return this.commit(fullest.candidate, sessionId);
    if (smallest && smallest.tokens <= hard) return this.commit(smallest.candidate, sessionId);
    // References cost tokens too, so evicting can be larger than sending it all.
    const minimum = assemble({ soft: 0, active: 0, hard: 0 });
    const text = render(minimum);
    const tokens = await budget.countTokens(text.prompt, text.instructions);
    const chosen = smallest && smallest.tokens <= tokens ? smallest.candidate : minimum;
    return this.commit(chosen, sessionId);
  }

  close(): void {
    this.store.close();
  }

  /** Store every turn, reduce tool outputs, and look up related artifacts. */
  private ingest(messages: OpenAIMessage[], sessionId: string): IngestedRequest {
    const latestUser = messages.filter((message) => message.role === "user").at(-1);
    const query = messageText(latestUser ?? { role: "user", content: "" }) ?? "";
    const reduced = new Map(
      this.preprocessor.process(messages).map((message, index) => [messages[index], message]),
    );
    let spilled = false;
    const turns = groupTurns(messages.filter((message) => message.role !== "system")).map(
      (turn): Turn => {
        if (turn.id && turn.messages[0] !== latestUser) {
          this.store.put(turn.body, turn.hasTools ? "tool-output" : "turn", sessionId);
        }
        let complete = true;
        const messages = turn.messages.map((message) => {
          const next = reduced.get(message) ?? message;
          if (next.content === message.content || !turn.id) return next;
          spilled = true;
          complete = false;
          return { ...next, content: `${messageText(next) ?? ""}${spillPointer(turn.id)}` };
        });
        return { ...turn, messages, complete };
      },
    );
    const turnIds = new Set(turns.map((turn) => turn.id));
    const storedElsewhere = this.store.listContentIds(sessionId).some((id) => !turnIds.has(id));

    let hits: MemoryHit[] = this.store.search(query, MEMORY_CANDIDATES, sessionId);
    if (hits.length === 0) {
      const referenced = new Set(
        [...messages, ...turns.flatMap((turn) => turn.messages)].flatMap((message) =>
          [...(messageText(message) ?? "").matchAll(/artifact ([a-f0-9]{64})/g)].map(
            (match) => match[1],
          ),
        ),
      );
      hits = this.store
        .listArtifactIds(sessionId)
        .filter((id) => !referenced.has(id))
        .slice(0, MEMORY_CANDIDATES)
        .flatMap((id) => {
          const body = this.store.get(id, sessionId);
          return body ? [{ id, body }] : [];
        });
    }
    return {
      systems: messages.filter((message) => message.role === "system"),
      turns,
      hits,
      query,
      spilled,
      storedElsewhere,
    };
  }

  private assemble(
    request: IngestedRequest,
    tools: OpenAITool[],
    room: TurnRoom,
    maxRecentTurns: number | undefined,
  ): Candidate {
    const compaction = compactTurns({
      ...request,
      room,
      maxMessages: maxRecentTurns == null ? undefined : maxRecentTurns * 2,
    });
    const active = new Set(
      compaction.conversation.flatMap(
        (message) => message.tool_calls?.map((call) => call.function.name) ?? [],
      ),
    );
    return {
      compaction,
      context: {
        messages: [
          { role: "system", content: RETRIEVAL_HINT },
          ...request.systems,
          ...compaction.context,
          ...compaction.conversation,
        ],
        plainMessages: [...request.systems, ...compaction.plainContext, ...compaction.conversation],
        selfContained: compaction.selfContained,
        tools: this.thinner.thin(tools, active),
        compactedMessages: compaction.evicted.reduce((sum, turn) => sum + turn.messages.length, 0),
      },
    };
  }

  /** Persist what the chosen candidate refers to. */
  private commit({ context, compaction }: Candidate, sessionId: string): VirtualizedContext {
    for (const turn of compaction.evicted) {
      if (!turn.id) continue;
      this.store.put(turn.body, turn.hasTools ? "tool-output" : "turn", sessionId);
      this.store.indexTurn(turn.id, turn.body, sessionId);
    }
    if (compaction.catalog) {
      const id = this.store.put(compaction.catalog, "pointer", sessionId);
      this.store.indexTurn(id, compaction.catalog, sessionId);
    }
    return context;
  }
}
