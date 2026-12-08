import { parseDocument } from "yaml";
import { debugLog } from "../core/debug.js";
import type { FileSystem } from "../core/types.js";
import { loadSettings } from "../core/settings.js";

export type DecisionTransport = "auto" | "systemone" | "openai-json";

export type DecisionConfig = {
  enabled: boolean;
  model: string;
  baseUrl: string;
  apiKeyEnv?: string;
  timeoutMs?: number;
  transport?: DecisionTransport;
};

export const DEFAULT_DECISION_AVAILABILITY_TIMEOUT_MS = 5_000;
export const DEFAULT_DECISION_TIMEOUT_MS = 15_000;

export type DecisionQuestion =
  | { type: "noul"; instructions: string; criteria?: { true: string; false: string } }
  | {
      type: "choice";
      instructions: string;
      criteria: Record<string, string | null>;
    }
  | { type: "score"; instructions: string; criteria: string[] };

export type DecisionAnswer = {
  type: "noul" | "choice" | "score";
  noul?: number;
  choice?: string;
  score?: number;
  probabilities?: Record<string, number>;
  confidence?: number;
};

export type DecisionRequest = {
  state: string;
  questions: Record<string, DecisionQuestion>;
};

export type DecisionTokenUsage = {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  label: "measured" | "estimated";
};

export type DecisionResponse = {
  model: string;
  answers: Record<string, DecisionAnswer>;
  usage?: DecisionTokenUsage;
};

export const MAX_DECISION_STATE_CHARS = 12_000;

/** Bound oversized state payloads while preserving both leading context and trailing verification summaries. */
export function boundDecisionState(state: string, maxChars = MAX_DECISION_STATE_CHARS): string {
  if (state.length <= maxChars) return state;
  const marker = "\n...[truncated for decision budget]...\n";
  const available = Math.max(200, maxChars - marker.length);
  const headChars = Math.ceil(available * 0.65);
  const tailChars = available - headChars;
  return `${state.slice(0, headChars)}${marker}${state.slice(state.length - tailChars)}`;
}

export type DecisionProvider = {
  available(): Promise<boolean>;
  decide(request: DecisionRequest): Promise<DecisionResponse>;
};

export const DECISION_CONFIG_PATH = "decision.yml";

export const DEFAULT_DECISION_CONFIG: DecisionConfig = {
  enabled: false,
  model: "clef-flash:latest",
  baseUrl: "http://localhost:11434",
};

export function parseDecisionMapping(raw: unknown): DecisionConfig {
  if (!raw || typeof raw !== "object") throw new Error("decision must be a YAML mapping");
  const record = raw as Record<string, unknown>;
  const enabled = record.enabled;
  const model = record.model;
  const baseUrl = record.baseUrl;
  const apiKeyEnv = record.apiKeyEnv;
  const timeoutMs = record.timeoutMs;
  const transport = record.transport;
  if (typeof enabled !== "boolean") throw new Error("decision.enabled must be a boolean");
  if (!enabled) return { ...DEFAULT_DECISION_CONFIG, enabled: false };
  if (
    apiKeyEnv !== undefined &&
    (typeof apiKeyEnv !== "string" || !/^[A-Z_][A-Z0-9_]*$/.test(apiKeyEnv))
  )
    throw new Error("decision.apiKeyEnv must be an uppercase environment variable name");
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 1)
  )
    throw new Error("decision.timeoutMs must be a positive integer");
  if (
    transport !== undefined &&
    transport !== "auto" &&
    transport !== "systemone" &&
    transport !== "openai-json"
  )
    throw new Error("decision.transport must be one of: auto, systemone, openai-json");
  if (typeof model !== "string" || model.trim() === "")
    throw new Error("decision.model must be a non-empty string when decision mapping is enabled");
  if (typeof baseUrl !== "string" || !/^https?:\/\//i.test(baseUrl))
    throw new Error("decision.baseUrl must be an http(s) URL when decision mapping is enabled");
  return {
    enabled: true,
    model,
    baseUrl,
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(transport !== undefined ? { transport } : {}),
  };
}

export function serializeDecisionConfig(config: DecisionConfig): string {
  return `decision:\n  enabled: ${config.enabled}\n  model: ${config.model}\n  baseUrl: ${config.baseUrl}${config.apiKeyEnv ? `\n  apiKeyEnv: ${config.apiKeyEnv}` : ""}${config.timeoutMs !== undefined ? `\n  timeoutMs: ${config.timeoutMs}` : ""}${config.transport !== undefined ? `\n  transport: ${config.transport}` : ""}\n`;
}

export function parseDecisionConfig(text: string): DecisionConfig {
  const document = parseDocument(text);
  const node = document.get("decision");
  if (document.errors.length > 0 || !node || typeof node !== "object")
    throw new Error("Decision configuration must be a YAML object with a `decision` mapping");
  return parseDecisionMapping((node as { toJSON(): unknown }).toJSON());
}

export function loadDecisionConfig(fs: FileSystem, aiwPath: string): DecisionConfig | undefined {
  const settings = loadSettings(fs, aiwPath);
  if (settings !== undefined && "decision" in settings)
    return parseDecisionMapping(settings.decision);
  const configPath = `${aiwPath}/${DECISION_CONFIG_PATH}`;
  if (!fs.exists(configPath)) return undefined;
  return parseDecisionConfig(fs.read(configPath));
}

function parseAnswer(value: unknown): DecisionAnswer {
  if (!value || typeof value !== "object") throw new Error("Invalid decision answer");
  const raw = value as Record<string, unknown>;
  if (raw.type !== "noul" && raw.type !== "choice" && raw.type !== "score")
    throw new Error("Invalid decision answer type");
  return { ...(raw as DecisionAnswer), type: raw.type };
}

export function parseDecisionResponse(text: string): DecisionResponse {
  const parsed = JSON.parse(text) as Record<string, unknown>;
  const answers = parsed.answers;
  if (typeof parsed.model !== "string" || !answers || typeof answers !== "object")
    throw new Error("Invalid decision response");
  const result: Record<string, DecisionAnswer> = {};
  for (const [key, value] of Object.entries(answers as Record<string, unknown>))
    result[key] = parseAnswer(value);
  return { model: parsed.model, answers: result };
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

function hasOllamaModel(
  models: { name?: unknown; model?: unknown }[] | undefined,
  configured: string,
): boolean {
  const names = new Set(
    (models ?? []).flatMap((entry) =>
      [entry?.name, entry?.model].filter((value): value is string => typeof value === "string"),
    ),
  );
  if (names.has(configured)) return true;
  if (!configured.includes(":") && names.has(`${configured}:latest`)) return true;
  return false;
}

export function isClefModel(model: string): boolean {
  const lower = model.trim().toLowerCase();
  return (
    lower === "clef" ||
    lower.startsWith("clef-") ||
    lower.startsWith("clef:") ||
    lower.includes("/clef")
  );
}

export function resolveDecisionTransport(
  config: Pick<DecisionConfig, "model" | "transport">,
): "systemone" | "openai-json" {
  if (config.transport === "systemone") return "systemone";
  if (config.transport === "openai-json") return "openai-json";
  return isClefModel(config.model) ? "systemone" : "openai-json";
}

function joinApiEndpoint(baseUrl: string, path: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (trimmed.endsWith("/v1") && path.startsWith("/v1/")) {
    return `${trimmed}${path.slice(3)}`;
  }
  return `${trimmed}${path}`;
}

export function buildOpenAiDecisionSchema(request: DecisionRequest): Record<string, unknown> {
  const answerProps: Record<string, unknown> = {};
  const questionIds = Object.keys(request.questions);
  for (const [id, question] of Object.entries(request.questions)) {
    if (question.type === "noul") {
      answerProps[id] = {
        type: "object",
        additionalProperties: false,
        properties: {
          type: { type: "string", enum: ["noul"] },
          noul: { type: "number", minimum: 0, maximum: 1 },
          confidence: { type: "number", minimum: 0, maximum: 1 },
        },
        required: ["type", "noul", "confidence"],
      };
    } else if (question.type === "score") {
      answerProps[id] = {
        type: "object",
        additionalProperties: false,
        properties: {
          type: { type: "string", enum: ["score"] },
          score: { type: "number", minimum: 0, maximum: 1 },
          confidence: { type: "number", minimum: 0, maximum: 1 },
        },
        required: ["type", "score", "confidence"],
      };
    } else {
      answerProps[id] = {
        type: "object",
        additionalProperties: false,
        properties: {
          type: { type: "string", enum: ["choice"] },
          choice: { type: "string", enum: Object.keys(question.criteria) },
          confidence: { type: "number", minimum: 0, maximum: 1 },
        },
        required: ["type", "choice", "confidence"],
      };
    }
  }
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      answers: {
        type: "object",
        additionalProperties: false,
        properties: answerProps,
        required: questionIds,
      },
    },
    required: ["answers"],
  };
}

export function buildOpenAiDecisionMessages(
  request: DecisionRequest,
): Array<{ role: "system" | "user"; content: string }> {
  const system = [
    "You are a strict JSON decision classifier. Evaluate the provided `state` against every question in `questions`.",
    'Return ONLY a valid JSON object of the form {"answers": { "<questionId>": ... }} with no markdown or prose.',
    'For type "noul": return {"type":"noul","noul":<number 0..1 where 1=true, 0=false>,"confidence":<number 0..1>}.',
    'For type "choice": return {"type":"choice","choice":"<exact criteria key>","confidence":<number 0..1>}.',
    'For type "score": return {"type":"score","score":<number 0..1>,"confidence":<number 0..1>}.',
  ].join("\n");
  return [
    { role: "system", content: system },
    {
      role: "user",
      content: JSON.stringify({ state: request.state, questions: request.questions }),
    },
  ];
}

function clampUnit(value: unknown): number | undefined {
  const numeric =
    typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(numeric)) return undefined;
  return Math.max(0, Math.min(1, numeric));
}

function extractJsonObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const parsed = JSON.parse(candidate) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("Invalid OpenAI decision JSON payload");
  return parsed as Record<string, unknown>;
}

export function parseOpenAiDecisionCompletion(
  bodyText: string,
  request: DecisionRequest,
  fallbackModel: string,
): DecisionResponse {
  const outer = JSON.parse(bodyText) as {
    model?: unknown;
    choices?: Array<{ message?: { content?: unknown } }>;
    usage?: {
      prompt_tokens?: unknown;
      completion_tokens?: unknown;
      total_tokens?: unknown;
    };
  };
  const content = outer?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || content.trim() === "")
    throw new Error("Invalid OpenAI decision completion: missing message content");
  const payload = extractJsonObject(content);
  const rawAnswers = (
    payload.answers && typeof payload.answers === "object" && !Array.isArray(payload.answers)
      ? payload.answers
      : payload
  ) as Record<string, unknown>;

  const normalized: Record<string, DecisionAnswer> = {};
  for (const [id, question] of Object.entries(request.questions)) {
    const entry = rawAnswers[id];
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      throw new Error(`Invalid OpenAI decision response: missing answer for "${id}"`);
    const record = entry as Record<string, unknown>;
    const confidence = clampUnit(record.confidence);
    if (question.type === "noul") {
      const noul = clampUnit(record.noul ?? record.value ?? record.score);
      if (noul === undefined)
        throw new Error(`Invalid OpenAI decision answer for noul question "${id}"`);
      normalized[id] = {
        type: "noul",
        noul,
        ...(confidence !== undefined ? { confidence } : {}),
      };
    } else if (question.type === "score") {
      const score = clampUnit(record.score ?? record.value);
      if (score === undefined)
        throw new Error(`Invalid OpenAI decision answer for score question "${id}"`);
      normalized[id] = {
        type: "score",
        score,
        ...(confidence !== undefined ? { confidence } : {}),
      };
    } else {
      const allowed = Object.keys(question.criteria);
      const rawChoice = typeof record.choice === "string" ? record.choice.trim() : "";
      const matched =
        allowed.find((key) => key === rawChoice) ??
        allowed.find((key) => key.toLowerCase() === rawChoice.toLowerCase());
      if (!matched)
        throw new Error(
          `Invalid OpenAI decision choice "${rawChoice}" for question "${id}" (expected one of: ${allowed.join(", ")})`,
        );
      normalized[id] = {
        type: "choice",
        choice: matched,
        ...(confidence !== undefined ? { confidence } : {}),
      };
    }
  }
  const rawUsage = outer.usage;
  let usage: DecisionTokenUsage | undefined;
  if (
    rawUsage &&
    typeof rawUsage.prompt_tokens === "number" &&
    Number.isFinite(rawUsage.prompt_tokens) &&
    typeof rawUsage.completion_tokens === "number" &&
    Number.isFinite(rawUsage.completion_tokens)
  ) {
    const promptTokens = Math.max(0, Math.round(rawUsage.prompt_tokens));
    const completionTokens = Math.max(0, Math.round(rawUsage.completion_tokens));
    const totalTokens =
      typeof rawUsage.total_tokens === "number" && Number.isFinite(rawUsage.total_tokens)
        ? Math.max(0, Math.round(rawUsage.total_tokens))
        : promptTokens + completionTokens;
    usage = { promptTokens, completionTokens, totalTokens, label: "measured" };
  }
  return {
    model: typeof outer.model === "string" && outer.model.trim() ? outer.model : fallbackModel,
    answers: normalized,
    ...(usage ? { usage } : {}),
  };
}

export function createOllamaDecisionProvider(
  config: DecisionConfig,
  fetchImpl: FetchLike = (url, init) => fetch(url, init),
  env: Readonly<Record<string, string | undefined>> = process.env,
): DecisionProvider {
  const externalToken = config.apiKeyEnv ? env[config.apiKeyEnv] : undefined;
  const authHeaders = (extra: Record<string, string> = {}): Record<string, string> =>
    externalToken ? { ...extra, authorization: `Bearer ${externalToken}` } : extra;
  const requestTimeoutMs = config.timeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS;
  const availabilityTimeoutMs = Math.min(
    requestTimeoutMs,
    DEFAULT_DECISION_AVAILABILITY_TIMEOUT_MS,
  );
  const transport = resolveDecisionTransport(config);
  return {
    async available(): Promise<boolean> {
      try {
        const signal = AbortSignal.timeout(availabilityTimeoutMs);
        if (config.apiKeyEnv !== undefined) {
          const response = await fetchImpl(joinApiEndpoint(config.baseUrl, "/v1/models"), {
            headers: authHeaders(),
            signal,
          });
          return response.ok;
        }
        const response = await fetchImpl(joinApiEndpoint(config.baseUrl, "/api/tags"), { signal });
        if (!response.ok) return false;
        const body = (await response.json()) as { models?: { name?: string; model?: string }[] };
        return hasOllamaModel(body.models, config.model);
      } catch (error) {
        debugLog("models", `decision availability check failed for ${config.model}`, error);
        return false;
      }
    },
    async decide(request: DecisionRequest): Promise<DecisionResponse> {
      const questionCount = Object.keys(request.questions).length;
      if (questionCount === 0 || questionCount > 64)
        throw new Error("Decision requests must contain between 1 and 64 questions");
      if (transport === "systemone") {
        const response = await fetchImpl(joinApiEndpoint(config.baseUrl, "/v1/systemone"), {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          signal: AbortSignal.timeout(requestTimeoutMs),
          body: JSON.stringify({
            model: config.model,
            state: request.state,
            questions: request.questions,
          }),
        });
        if (!response.ok)
          throw new Error(
            `Decision request failed for model ${config.model}: ${await response.text()}`,
          );
        return parseDecisionResponse(await response.text());
      }
      const endpoint = joinApiEndpoint(config.baseUrl, "/v1/chat/completions");
      const messages = buildOpenAiDecisionMessages(request);
      const sendCompletion = (responseFormat: Record<string, unknown>): Promise<Response> =>
        fetchImpl(endpoint, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          signal: AbortSignal.timeout(requestTimeoutMs),
          body: JSON.stringify({
            model: config.model,
            temperature: 0,
            messages,
            response_format: responseFormat,
          }),
        });
      let response = await sendCompletion({
        type: "json_schema",
        json_schema: {
          name: "aiw_decision_response",
          strict: true,
          schema: buildOpenAiDecisionSchema(request),
        },
      });
      if (!response.ok && (response.status === 400 || response.status === 422)) {
        debugLog(
          "models",
          `json_schema rejected (${response.status}) for ${config.model}; retrying with json_object`,
        );
        response = await sendCompletion({ type: "json_object" });
      }
      if (!response.ok)
        throw new Error(
          `Decision request failed for model ${config.model}: ${await response.text()}`,
        );
      return parseOpenAiDecisionCompletion(await response.text(), request, config.model);
    },
  };
}

export type RecommendationRankingCandidate = {
  id: string;
  rationale: string;
  evidence: string[];
};

export function buildRecommendationRankingRequest(
  profileSummary: string,
  candidates: RecommendationRankingCandidate[],
): DecisionRequest {
  const questions: Record<string, DecisionQuestion> = {};
  for (const candidate of candidates) {
    questions[candidate.id] = {
      type: "score",
      instructions: `Rate relevance (0..1) of ${candidate.id} to the project profile in state. Rationale: ${candidate.rationale}. Evidence: ${candidate.evidence.join(", ")}`,
      criteria: ["0 = irrelevant", "1 = highly relevant"],
    };
  }
  return { state: `Confirmed project profile: ${profileSummary}`, questions };
}

export type SemanticRerankCandidate = { id: string; text: string };

export function buildSemanticRerankRequest(
  query: string,
  candidates: SemanticRerankCandidate[],
): DecisionRequest {
  const questions: Record<string, DecisionQuestion> = {};
  for (const candidate of candidates) {
    questions[candidate.id] = {
      type: "score",
      instructions: `Rate relevance (0..1) of this candidate to the query in state:\n${candidate.text}`,
      criteria: ["0 = irrelevant", "1 = directly answers query"],
    };
  }
  return { state: `Semantic retrieval rerank for query: ${query}`, questions };
}

export function buildEvidenceTriageRequest(artifact: string): DecisionRequest {
  return {
    state: boundDecisionState(artifact),
    questions: {
      evidence_complete: {
        type: "noul",
        instructions:
          "Does this artifact include concrete verification evidence for every stated requirement?",
      },
      gate: {
        type: "choice",
        instructions: "Should this artifact advance to human review?",
        criteria: {
          ready: "Every requirement has matching evidence and validation commands",
          "needs-work": "Evidence is missing, incomplete, or does not cover all requirements",
        },
      },
    },
  };
}

/** OPP-007: a review finding as produced by adversarial-review judges. */
export type ReviewFinding = {
  id: string;
  severity: string;
  claim: string;
  evidence: string[];
};

/** Parse a findings document (YAML `---`-separated entries). Fail-closed: garbage → []. */
export function parseReviewFindings(text: string): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
  for (const block of text.split(/^---$/m)) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    const id = /^id:\s*(\S+)/m.exec(trimmed)?.[1];
    if (!id) continue;
    const severity = /^severity:\s*(.+)$/m.exec(trimmed)?.[1]?.trim() ?? "";
    const claim = /^claim:\s*(.+)$/m.exec(trimmed)?.[1]?.trim() ?? "";
    const evidence = [...trimmed.matchAll(/^\s*-\s*(\S+:\d+|\S+)$/gm)].map((m) => m[1]);
    findings.push({ id, severity, claim, evidence: evidence.filter((e) => !e.startsWith("id:")) });
  }
  return findings;
}

/** REQ-001: deterministic shape check — severity present; evidence or file:line non-empty. */
export function checkFindingShapes(findings: ReviewFinding[]): string[] {
  if (findings.length === 0) return ["No parsable findings: every entry fails the shape check."];
  const issues: string[] = [];
  for (const finding of findings) {
    if (!finding.severity) issues.push(`${finding.id}: severity is missing`);
    if (finding.evidence.length === 0)
      issues.push(`${finding.id}: no proof references or file:line`);
  }
  return issues;
}

/** REQ-002: batched triage — one choice question per SEVERE finding, single request. */
export function buildFindingsTriageRequest(findings: ReviewFinding[]): DecisionRequest {
  const questions: Record<string, DecisionQuestion> = {};
  for (const finding of findings)
    if (finding.severity.toLowerCase() === "severe")
      questions[finding.id] = {
        type: "choice",
        instructions: `Does the cited evidence support the claim "${finding.claim}"?`,
        criteria: {
          yes: "The cited evidence clearly supports the claim",
          no: "The cited evidence does not support the claim",
          unclear: "The evidence is insufficient to decide",
        },
      };
  return { state: JSON.stringify(findings), questions };
}

/** REQ-004: lane scope-watch — one advisory question about subsystem footprint. */
export function buildLaneScopeWatchRequest(changeSummary: string): DecisionRequest {
  return {
    state: changeSummary,
    questions: {
      multi_subsystem: {
        type: "choice",
        instructions: "Does this change footprint span multiple subsystems?",
        criteria: {
          yes: "The change touches more than one subsystem",
          no: "The change is contained in a single subsystem",
          unclear: "The footprint cannot be determined from the summary",
        },
      },
    },
  };
}

/**
 * V150-001: bounded gray-zone scope triage request for the hybrid adaptive engine.
 * Evaluates whether ambiguous scope signals warrant pausing for a plan/design/review
 * escalation vs staying on the current lightweight path.
 */
export function buildAdaptiveScopeDecisionRequest(compactEvidence: string): DecisionRequest {
  const bounded =
    compactEvidence.length > 4000
      ? `${compactEvidence.slice(0, 3980)}\n...[truncated]`
      : compactEvidence;
  return {
    state: bounded,
    questions: {
      scope_action: {
        type: "choice",
        instructions:
          "Based strictly on the cited task evidence, files, and risk signals, should this task stay on its current lightweight plan or pause to propose a scope escalation?",
        criteria: {
          stay: "The change is cohesive, localized, and low-risk enough to continue without adding planning or review gates",
          escalate:
            "The change spans coupled responsibilities, introduces non-obvious risk/contract impact, or has ambiguous requirements that merit human plan review",
          unclear: "The provided evidence is insufficient to decide confidently",
        },
      },
      needs_design: {
        type: "choice",
        instructions:
          "Does the cited evidence imply a public contract, schema, or cross-module architecture decision that merits a brief technical-design/ADR?",
        criteria: {
          yes: "Public API, CLI/schema contract, data model, or architectural boundary changes are implicated",
          no: "Internal implementation change without cross-module contract or architectural shifts",
          unclear: "Cannot tell from the provided evidence",
        },
      },
    },
  };
}
