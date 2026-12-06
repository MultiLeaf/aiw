import { createHash } from "node:crypto";
import {
  shouldExcludeSemanticFile,
  type BuildSemanticIndexOptions,
  type EmbeddingProvider,
  type SemanticConfig,
  type SemanticIndex,
  type SemanticIndexChunk,
} from "./semantic-config.js";

export type TextChunkWithLines = {
  text: string;
  startLine: number;
  endLine: number;
};

export const DEFAULT_CHUNK_OVERLAP_LINES = 4;

/**
 * Split content into chunks bounded by `chunkChars`, tracking 1-based inclusive
 * `startLine`/`endLine` and carrying up to `overlapLines` across boundaries so
 * split functions/sections retain semantic context.
 */
export function chunkTextWithLines(
  content: string,
  chunkChars: number,
  overlapLines = DEFAULT_CHUNK_OVERLAP_LINES,
): TextChunkWithLines[] {
  const lines = content.split("\n");
  const chunks: TextChunkWithLines[] = [];
  let startIdx = 0;
  while (startIdx < lines.length) {
    let endIdx = startIdx;
    let length = 0;
    while (endIdx < lines.length) {
      const nextLen = lines[endIdx].length + 1;
      if (length + nextLen > chunkChars && endIdx > startIdx) break;
      length += nextLen;
      endIdx += 1;
    }
    const slice = lines.slice(startIdx, endIdx);
    const text = slice.join("\n");
    if (text.trim().length > 0) {
      chunks.push({
        text,
        startLine: startIdx + 1,
        endLine: endIdx,
      });
    }
    if (endIdx >= lines.length) break;
    // Carry overlap lines without exceeding 25% of chunkChars and always advancing >= 1 line.
    const maxOverlapChars = Math.floor(chunkChars * 0.25);
    let overlapCount = 0;
    let overlapChars = 0;
    const maxOverlap = Math.min(overlapLines, endIdx - startIdx - 1);
    while (overlapCount < maxOverlap) {
      const candidateLine = lines[endIdx - 1 - overlapCount];
      if (overlapChars + candidateLine.length + 1 > maxOverlapChars) break;
      overlapChars += candidateLine.length + 1;
      overlapCount += 1;
    }
    startIdx = endIdx - overlapCount;
  }
  return chunks;
}

export function chunkText(content: string, chunkChars: number): string[] {
  const lines = content.split("\n");
  const chunks: string[] = [];
  let current: string[] = [];
  let length = 0;
  for (const line of lines) {
    if (length + line.length + 1 > chunkChars && current.length > 0) {
      chunks.push(current.join("\n"));
      current = [];
      length = 0;
    }
    current.push(line);
    length += line.length + 1;
  }
  if (current.length > 0 && current.join("").trim().length > 0) chunks.push(current.join("\n"));
  return chunks;
}

/** Normalize a vector to unit L2 length and quantize to Float32 precision. */
export function normalizeVectorFloat32(vector: readonly number[] | undefined): number[] {
  if (!vector || vector.length === 0) return [];
  let normSq = 0;
  for (let i = 0; i < vector.length; i += 1) normSq += vector[i] * vector[i];
  const f32 = new Float32Array(vector.length);
  if (normSq > 0) {
    const invNorm = 1 / Math.sqrt(normSq);
    for (let i = 0; i < vector.length; i += 1) f32[i] = vector[i] * invNorm;
  }
  return Array.from(f32);
}

export function encodeFloat32Base64(vector: readonly number[]): string {
  const f32 = Float32Array.from(vector);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength).toString("base64");
}

export function decodeFloat32Base64(encoded: string): number[] {
  const buf = Buffer.from(encoded, "base64");
  if (buf.byteLength % 4 !== 0) throw new Error("Invalid Float32 base64 vector length");
  const aligned = new Uint8Array(buf.byteLength);
  aligned.set(buf);
  return Array.from(new Float32Array(aligned.buffer));
}

export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length && index < b.length; index += 1) {
    dot += a[index] * b[index];
    normA += a[index] * a[index];
    normB += b[index] * b[index];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function hashFileContent(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

export async function buildSemanticIndex(
  files: string[],
  readContent: (file: string) => Promise<string | undefined>,
  provider: EmbeddingProvider,
  config: SemanticConfig,
  options: BuildSemanticIndexOptions = {},
): Promise<SemanticIndex> {
  const existing = options.existingIndex;
  const canReuse =
    existing !== undefined &&
    existing.schema === 2 &&
    existing.model === config.model &&
    (existing.chunkChars === undefined || existing.chunkChars === config.chunkChars) &&
    existing.fileHashes !== undefined;
  const existingByFile = new Map<string, SemanticIndexChunk[]>();
  if (canReuse && existing) {
    for (const chunk of existing.chunks) {
      const list = existingByFile.get(chunk.file);
      if (list) list.push(chunk);
      else existingByFile.set(chunk.file, [chunk]);
    }
  }

  const reusedChunks: SemanticIndexChunk[] = [];
  const pendingEntries: { file: string; text: string; startLine: number; endLine: number }[] = [];
  const fileHashes: Record<string, string> = {};
  let reusedFiles = 0;
  let embeddedFiles = 0;
  let excludedFiles = 0;

  for (const file of files) {
    if (shouldExcludeSemanticFile(file, config)) {
      excludedFiles += 1;
      continue;
    }
    const content = await readContent(file);
    if (content === undefined) continue;
    const digest = hashFileContent(content);
    fileHashes[file] = digest;
    if (canReuse && existing?.fileHashes?.[file] === digest) {
      const prior = existingByFile.get(file) ?? [];
      reusedChunks.push(...prior);
      reusedFiles += 1;
      continue;
    }
    const chunks = chunkTextWithLines(content, config.chunkChars);
    for (const chunk of chunks) {
      pendingEntries.push({
        file,
        text: chunk.text,
        startLine: chunk.startLine,
        endLine: chunk.endLine,
      });
    }
    if (chunks.length > 0) embeddedFiles += 1;
  }

  const vectors =
    pendingEntries.length > 0
      ? await provider.embed(pendingEntries.map((entry) => entry.text))
      : [];
  const embeddedChunks: SemanticIndexChunk[] = pendingEntries.map((entry, index) => ({
    file: entry.file,
    text: entry.text,
    startLine: entry.startLine,
    endLine: entry.endLine,
    vector: normalizeVectorFloat32(vectors[index]),
  }));
  const allChunks = [...reusedChunks, ...embeddedChunks];
  options.onStats?.({
    totalChunks: allChunks.length,
    reusedChunks: reusedChunks.length,
    embeddedChunks: embeddedChunks.length,
    embeddedChars: embeddedChunks.reduce((total, chunk) => total + chunk.text.length, 0),
    reusedFiles,
    embeddedFiles,
    excludedFiles,
  });
  return {
    schema: 2,
    model: config.model,
    chunkChars: config.chunkChars,
    fileHashes,
    chunks: allChunks,
  };
}

export function serializeSemanticIndex(index: SemanticIndex): string {
  if (index.schema === 1) return JSON.stringify(index);
  return JSON.stringify({
    schema: 2,
    model: index.model,
    ...(index.chunkChars !== undefined ? { chunkChars: index.chunkChars } : {}),
    ...(index.fileHashes !== undefined ? { fileHashes: index.fileHashes } : {}),
    chunks: index.chunks.map((chunk) => ({
      file: chunk.file,
      text: chunk.text,
      ...(chunk.startLine !== undefined ? { startLine: chunk.startLine } : {}),
      ...(chunk.endLine !== undefined ? { endLine: chunk.endLine } : {}),
      vectorB64: encodeFloat32Base64(chunk.vector),
    })),
  });
}

export function parseSemanticIndex(text: string): SemanticIndex {
  const parsed = JSON.parse(text) as {
    schema?: unknown;
    model?: unknown;
    chunkChars?: unknown;
    fileHashes?: unknown;
    chunks?: unknown;
  };
  if (
    (parsed.schema !== 1 && parsed.schema !== 2) ||
    typeof parsed.model !== "string" ||
    !Array.isArray(parsed.chunks)
  )
    throw new Error("Invalid semantic index");
  if (
    parsed.chunkChars !== undefined &&
    (typeof parsed.chunkChars !== "number" || !Number.isInteger(parsed.chunkChars))
  )
    throw new Error("Invalid semantic index chunkChars");
  if (
    parsed.fileHashes !== undefined &&
    (typeof parsed.fileHashes !== "object" ||
      parsed.fileHashes === null ||
      Array.isArray(parsed.fileHashes) ||
      Object.values(parsed.fileHashes as Record<string, unknown>).some(
        (value) => typeof value !== "string",
      ))
  )
    throw new Error("Invalid semantic index fileHashes");

  const chunks: SemanticIndexChunk[] = [];
  for (const raw of parsed.chunks) {
    if (!raw || typeof raw !== "object") throw new Error("Invalid semantic index chunk");
    const chunk = raw as Record<string, unknown>;
    if (typeof chunk.file !== "string" || typeof chunk.text !== "string")
      throw new Error("Invalid semantic index chunk");
    let vector: number[];
    if (parsed.schema === 2 && typeof chunk.vectorB64 === "string") {
      vector = decodeFloat32Base64(chunk.vectorB64);
    } else if (
      Array.isArray(chunk.vector) &&
      chunk.vector.every((value) => typeof value === "number")
    ) {
      vector = chunk.vector as number[];
    } else {
      throw new Error("Invalid semantic index chunk");
    }
    const startLine =
      typeof chunk.startLine === "number" && Number.isInteger(chunk.startLine)
        ? chunk.startLine
        : undefined;
    const endLine =
      typeof chunk.endLine === "number" && Number.isInteger(chunk.endLine)
        ? chunk.endLine
        : undefined;
    chunks.push({
      file: chunk.file,
      text: chunk.text,
      ...(startLine !== undefined ? { startLine } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
      vector,
    });
  }
  return {
    schema: parsed.schema,
    model: parsed.model,
    ...(parsed.chunkChars !== undefined ? { chunkChars: parsed.chunkChars as number } : {}),
    ...(parsed.fileHashes !== undefined
      ? { fileHashes: parsed.fileHashes as Record<string, string> }
      : {}),
    chunks,
  };
}
