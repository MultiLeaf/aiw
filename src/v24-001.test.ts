import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "./cli.js";
import {
  buildEvidenceTriageRequest,
  buildRecommendationRankingRequest,
  createOllamaDecisionProvider,
  isClefModel,
  parseDecisionConfig,
  parseDecisionMapping,
  parseOpenAiDecisionCompletion,
  resolveDecisionTransport,
  serializeDecisionConfig,
} from "./decision.js";

describe("V24-001 universal OpenAI-JSON decision driver", () => {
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
    // Case-insensitive choice match normalizes to the canonical criteria key.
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
    // Out-of-range score 1.2 is clamped to 1.0 cleanly.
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

  it("reports resolved transport in `aiw decision status`", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-v24-001-"));
    try {
      await run(["install", "--target=codex"], cwd);
      await writeFile(
        join(cwd, ".aiw/settings.yml"),
        "schema: 1\ndecision:\n  enabled: true\n  model: qwen2.5:3b\n  baseUrl: http://localhost:11434\n",
      );
      const statusOpenAi = await run(["decision", "status"], cwd);
      expect(statusOpenAi.exitCode).toBe(0);
      expect(statusOpenAi.output).toContain("transport: openai-json");

      await writeFile(
        join(cwd, ".aiw/settings.yml"),
        "schema: 1\ndecision:\n  enabled: true\n  model: clef-flash:latest\n  baseUrl: http://localhost:11434\n",
      );
      const statusClef = await run(["decision", "status"], cwd);
      expect(statusClef.exitCode).toBe(0);
      expect(statusClef.output).toContain("transport: systemone");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
