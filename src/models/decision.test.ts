import { describe, expect, it } from "vitest";
import {
  buildEvidenceTriageRequest,
  createOllamaDecisionProvider,
  isClefModel,
  parseDecisionMapping,
  buildRecommendationRankingRequest,
  buildSemanticRerankRequest,
  parseDecisionConfig,
  parseDecisionResponse,
  parseOpenAiDecisionCompletion,
  resolveDecisionTransport,
  serializeDecisionConfig,
} from "./decision.js";

describe("decision configuration", () => {
  it("disables the decision model when enabled is false", () => {
    const config = parseDecisionConfig("decision:\n  enabled: false\n");
    expect(config.enabled).toBe(false);
    expect(config.model).toBe("clef-flash:latest");
  });

  it("requires a model and http(s) base URL when enabled", () => {
    const config = parseDecisionConfig(
      "decision:\n  enabled: true\n  model: clef-flash:latest\n  baseUrl: http://localhost:11434\n",
    );
    expect(config.enabled).toBe(true);
    expect(config.model).toBe("clef-flash:latest");
    expect(() => parseDecisionConfig("decision:\n  enabled: true\n")).toThrow(/model/);
    expect(() =>
      parseDecisionConfig("decision:\n  enabled: true\n  model: m\n  baseUrl: ftp://h\n"),
    ).toThrow(/baseUrl/);
    expect(() => parseDecisionConfig("decision:\n  enabled: maybe\n")).toThrow(/boolean/);
    expect(() => parseDecisionConfig("other: true\n")).toThrow(/decision/);
  });
});

describe("decision response parsing", () => {
  it("parses noul and choice answers", () => {
    const response = parseDecisionResponse(
      JSON.stringify({
        model: "clef-flash:latest",
        answers: {
          evidence_complete: { type: "noul", noul: 0.02 },
          gate: { type: "choice", choice: "needs-work", confidence: 0.75 },
        },
      }),
    );
    expect(response.answers.evidence_complete?.noul).toBeCloseTo(0.02);
    expect(response.answers.gate?.choice).toBe("needs-work");
  });

  it("rejects malformed responses", () => {
    expect(() => parseDecisionResponse("{}")).toThrow(/Invalid decision response/);
    expect(() =>
      parseDecisionResponse(JSON.stringify({ model: "m", answers: { bad: { type: "weird" } } })),
    ).toThrow(/Invalid decision answer type/);
  });
});

describe("evidence triage request", () => {
  it("asks one completeness question and one advisory gate question", () => {
    const request = buildEvidenceTriageRequest("Plan: implement login. Evidence: none.");
    expect(Object.keys(request.questions)).toEqual(["evidence_complete", "gate"]);
    expect(request.questions.evidence_complete?.type).toBe("noul");
    const gate = request.questions.gate;
    if (gate?.type !== "choice") throw new Error("gate must be a choice question");
    expect(Object.keys(gate.criteria)).toContain("ready");
    expect(Object.keys(gate.criteria)).toContain("needs-work");
  });
});

describe("semantic rerank request", () => {
  it("builds one score question per candidate with the query", () => {
    const request = buildSemanticRerankRequest("how does install work", [
      { id: "match_0", text: "src/install.ts\ninstalls idempotently" },
      { id: "match_1", text: "docs/readme.md\nreadme" },
    ]);
    expect(request.state).toContain("how does install work");
    expect(Object.keys(request.questions)).toEqual(["match_0", "match_1"]);
    const first = request.questions.match_0;
    if (first?.type !== "score") throw new Error("expected score questions");
    expect(first.instructions).not.toContain("how does install work");
    expect(first.instructions).toContain("src/install.ts");
    expect(first.criteria).toHaveLength(2);
  });
});

describe("recommendation ranking request", () => {
  it("builds one score question per recommendation with the profile summary", () => {
    const request = buildRecommendationRankingRequest("languages: typescript; testing: vitest", [
      {
        id: "tdd-development",
        rationale: "Test-first with existing runner",
        evidence: ["testing:vitest"],
      },
      { id: "security-review", rationale: "Security review", evidence: ["language:typescript"] },
    ]);
    expect(request.state).toContain("languages: typescript");
    expect(Object.keys(request.questions)).toEqual(["tdd-development", "security-review"]);
    const question = request.questions["tdd-development"];
    if (question?.type !== "score") throw new Error("expected score questions");
    expect(question.instructions).not.toContain("languages: typescript");
    expect(question.instructions).toContain("Test-first with existing runner");
    expect(question.instructions).toContain("testing:vitest");
  });
});

describe("external decision provider", () => {
  it("checks /v1/models with auth and sends a bearer token on decide", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const provider = createOllamaDecisionProvider(
      {
        enabled: true,
        model: "clef-flash",
        baseUrl: "https://api.example.com",
        apiKeyEnv: "AIW_DEC_KEY",
      },
      async (url, init) => {
        seen.push({ url, init: init ?? {} });
        if (url.endsWith("/v1/models")) return new Response("{}", { status: 200 });
        return new Response(
          JSON.stringify({ model: "clef-flash", answers: { q: { type: "noul", noul: 1 } } }),
          { status: 200 },
        );
      },
      { AIW_DEC_KEY: "tok" },
    );
    expect(await provider.available()).toBe(true);
    await provider.decide(buildEvidenceTriageRequest("artifact"));
    expect(seen[0].url).toBe("https://api.example.com/v1/models");
    expect(seen[1].url).toBe("https://api.example.com/v1/systemone");
    expect((seen[1].init.headers as Record<string, string>).authorization).toBe("Bearer tok");
  });
  it("parses decision apiKeyEnv and rejects invalid names", () => {
    expect(
      parseDecisionMapping({
        enabled: true,
        model: "m",
        baseUrl: "http://h",
        apiKeyEnv: "AIW_DEC_KEY",
      }).apiKeyEnv,
    ).toBe("AIW_DEC_KEY");
    expect(() =>
      parseDecisionMapping({ enabled: true, model: "m", baseUrl: "http://h", apiKeyEnv: "no" }),
    ).toThrow(/decision.apiKeyEnv/);
  });
});

// ---- OPP-007: findings triage + lane scope-watch ----

import {
  buildFindingsTriageRequest,
  buildLaneScopeWatchRequest,
  checkFindingShapes,
  parseReviewFindings,
} from "./decision.js";

describe("review findings shape check (OPP-007)", () => {
  it("passes well-formed findings and fails missing severity or evidence (REQ-001)", () => {
    const findings = parseReviewFindings(
      [
        "id: F-1",
        "severity: severe",
        "claim: lockfile is overwritten",
        "evidence:",
        "  - src/lock.ts:42",
        "---",
        "id: F-2",
        "claim: no severity",
        "evidence:",
        "  - src/other.ts:1",
        "---",
        "id: F-3",
        "severity: severe",
        "claim: no evidence at all",
        "---",
        "id: F-4",
        "severity: minor",
        "claim: fine",
        "evidence:",
        "  - src/minor.ts:2",
      ].join("\n"),
    );
    expect(findings).toHaveLength(4);
    const issues = checkFindingShapes(findings);
    expect(issues.join("\n")).toContain("F-2");
    expect(issues.join("\n")).toContain("F-3");
    expect(issues.join("\n")).not.toContain("F-1");
    expect(issues.join("\n")).not.toContain("F-4");
  });

  it("fails closed on unparseable input without throwing", () => {
    const findings = parseReviewFindings("total garbage\n\nnot a findings file");
    expect(findings).toEqual([]);
    expect(checkFindingShapes(findings)[0]).toContain("No parsable findings");
  });
});

describe("findings triage + lane scope-watch requests (OPP-007)", () => {
  it("asks one batched question per severe finding only (REQ-002)", () => {
    const findings = parseReviewFindings(
      [
        "id: F-1",
        "severity: severe",
        "claim: overflow",
        "evidence:",
        "  - src/a.ts:1",
        "---",
        "id: F-2",
        "severity: minor",
        "claim: style",
        "evidence:",
        "  - src/b.ts:1",
        "---",
        "id: F-3",
        "severity: severe",
        "claim: race",
        "evidence:",
        "  - src/c.ts:9",
      ].join("\n"),
    );
    const request = buildFindingsTriageRequest(findings);
    expect(Object.keys(request.questions).sort()).toEqual(["F-1", "F-3"]);
    const question = request.questions["F-1"];
    expect(question.type).toBe("choice");
    if (question.type === "choice")
      expect(Object.keys(question.criteria).sort()).toEqual(["no", "unclear", "yes"]);
    expect(request.state).toContain("F-2"); // full context travels in one batched state
  });

  it("builds a single-choice lane scope-watch request (REQ-004)", () => {
    const request = buildLaneScopeWatchRequest("3 files changed across src/auth and src/billing");
    expect(Object.keys(request.questions)).toEqual(["multi_subsystem"]);
    expect(request.state).toContain("src/auth");
  });
});

describe("decision resilience and Ollama matching (FLOW-001)", () => {
  it("parses and validates optional timeoutMs", () => {
    const config = parseDecisionMapping({
      enabled: true,
      model: "clef-flash",
      baseUrl: "http://localhost:11434",
      timeoutMs: 4000,
    });
    expect(config.timeoutMs).toBe(4000);
    expect(() =>
      parseDecisionMapping({
        enabled: true,
        model: "clef-flash",
        baseUrl: "http://localhost:11434",
        timeoutMs: 0,
      }),
    ).toThrow(/timeoutMs/);
  });

  it("matches Ollama models without explicit :latest tag and passes an AbortSignal", async () => {
    const seenInits: RequestInit[] = [];
    const provider = createOllamaDecisionProvider(
      {
        enabled: true,
        model: "clef-flash",
        baseUrl: "http://localhost:11434",
        timeoutMs: 2500,
      },
      async (url, init) => {
        seenInits.push(init ?? {});
        if (url.endsWith("/api/tags")) {
          return new Response(JSON.stringify({ models: [{ name: "clef-flash:latest" }] }), {
            status: 200,
          });
        }
        return new Response(
          JSON.stringify({
            model: "clef-flash",
            answers: { gate: { type: "choice", choice: "ready", confidence: 0.9 } },
          }),
          { status: 200 },
        );
      },
    );
    expect(await provider.available()).toBe(true);
    await provider.decide(buildEvidenceTriageRequest("evidence"));
    expect(seenInits).toHaveLength(2);
    expect(seenInits[0].signal).toBeInstanceOf(AbortSignal);
    expect(seenInits[1].signal).toBeInstanceOf(AbortSignal);
  });
});

describe("universal OpenAI-JSON decision driver", () => {
  it("resolves transport automatically from model family and honors explicit overrides", () => {
    expect(isClefModel("clef-flash:latest")).toBe(true);
    expect(isClefModel("jev/clef-flash")).toBe(true);
    expect(isClefModel("qwen2.5:3b")).toBe(false);
    expect(isClefModel("gpt-4o-mini")).toBe(false);

    expect(resolveDecisionTransport({ model: "clef-flash:latest" })).toBe("systemone");
    expect(resolveDecisionTransport({ model: "qwen2.5:3b" })).toBe("openai-json");
    expect(resolveDecisionTransport({ model: "gpt-4o-mini" })).toBe("openai-json");
    expect(resolveDecisionTransport({ model: "clef-flash:latest", transport: "openai-json" })).toBe(
      "openai-json",
    );
    expect(resolveDecisionTransport({ model: "qwen2.5:3b", transport: "systemone" })).toBe(
      "systemone",
    );
  });

  it("parses, validates, and serializes decision.transport", () => {
    const parsed = parseDecisionMapping({
      enabled: true,
      model: "gpt-4o-mini",
      baseUrl: "https://api.openai.com/v1",
      apiKeyEnv: "OPENAI_API_KEY",
      transport: "openai-json",
    });
    expect(parsed.transport).toBe("openai-json");
    const roundTrip = parseDecisionConfig(serializeDecisionConfig(parsed));
    expect(roundTrip).toEqual(parsed);

    expect(() =>
      parseDecisionMapping({
        enabled: true,
        model: "gpt-4o-mini",
        baseUrl: "https://api.openai.com",
        transport: "invalid-driver",
      }),
    ).toThrow(/decision\.transport/);
  });

  it("executes OpenAI-compatible /v1/chat/completions with json_schema without double /v1/v1", async () => {
    const calls: {
      url: string;
      headers: Record<string, string>;
      body?: Record<string, unknown>;
    }[] = [];
    const provider = createOllamaDecisionProvider(
      {
        enabled: true,
        model: "gpt-4o-mini",
        baseUrl: "https://api.openai.com/v1/",
        apiKeyEnv: "OPENAI_API_KEY",
      },
      async (url, init) => {
        calls.push({
          url,
          headers: (init?.headers as Record<string, string>) ?? {},
          body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined,
        });
        if (url.endsWith("/v1/models")) return new Response("{}", { status: 200 });
        return new Response(
          JSON.stringify({
            model: "gpt-4o-mini-2026",
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    answers: {
                      evidence_complete: { type: "noul", noul: 0.92, confidence: 0.88 },
                      gate: { type: "choice", choice: "READY", confidence: 0.85 },
                    },
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
      { OPENAI_API_KEY: "sk-test-token" },
    );

    expect(await provider.available()).toBe(true);
    const result = await provider.decide(buildEvidenceTriageRequest("All tests passed."));
    expect(calls[0].url).toBe("https://api.openai.com/v1/models");
    expect(calls[1].url).toBe("https://api.openai.com/v1/chat/completions");
    expect(calls[1].headers.authorization).toBe("Bearer sk-test-token");
    expect((calls[1].body?.response_format as { type: string }).type).toBe("json_schema");
    expect(result.model).toBe("gpt-4o-mini-2026");
    expect(result.answers.evidence_complete).toEqual({
      type: "noul",
      noul: 0.92,
      confidence: 0.88,
    });
    expect(result.answers.gate).toEqual({
      type: "choice",
      choice: "ready",
      confidence: 0.85,
    });
  });

  it("falls back from json_schema to json_object on 400/422 and parses fenced score answers", async () => {
    const formats: string[] = [];
    const provider = createOllamaDecisionProvider(
      {
        enabled: true,
        model: "qwen2.5:3b",
        baseUrl: "http://localhost:11434",
      },
      async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          response_format?: { type?: string };
        };
        const formatType = body.response_format?.type ?? "none";
        formats.push(formatType);
        if (formatType === "json_schema") {
          return new Response("json_schema not supported", { status: 400 });
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    "```json\n" +
                    JSON.stringify({
                      answers: {
                        "tdd-development": { score: 1.2, confidence: 0.9 },
                        "security-review": { score: 0.4, confidence: 0.7 },
                      },
                    }) +
                    "\n```",
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    );

    const request = buildRecommendationRankingRequest("languages: typescript", [
      { id: "tdd-development", rationale: "vitest detected", evidence: ["testing:vitest"] },
      { id: "security-review", rationale: "security checks", evidence: ["language:typescript"] },
    ]);
    const result = await provider.decide(request);
    expect(formats).toEqual(["json_schema", "json_object"]);
    expect(result.model).toBe("qwen2.5:3b");
    expect(result.answers["tdd-development"]).toEqual({
      type: "score",
      score: 1,
      confidence: 0.9,
    });
    expect(result.answers["security-review"]).toEqual({
      type: "score",
      score: 0.4,
      confidence: 0.7,
    });
  });

  it("rejects malformed or missing answers in OpenAI decision completions", () => {
    const request = buildEvidenceTriageRequest("artifact");
    expect(() =>
      parseOpenAiDecisionCompletion(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  answers: {
                    evidence_complete: { type: "noul", noul: 0.8 },
                    gate: { type: "choice", choice: "invalid-option" },
                  },
                }),
              },
            },
          ],
        }),
        request,
        "qwen2.5:3b",
      ),
    ).toThrow(/Invalid OpenAI decision choice/);
  });
});
