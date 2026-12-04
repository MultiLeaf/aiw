import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { HumanApprovalStage } from "../core/types.js";
import { APPROVAL_STAGES } from "../sdd/human-approval.js";
import type { DashboardSyncChange, DashboardSyncPreview } from "./dashboard-model.js";

export class HttpRouteError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export function verifyCsrfToken(expected: string, provided: string | undefined): void {
  if (!provided) throw new HttpRouteError(403, "Dashboard session token is missing.");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new HttpRouteError(403, "Dashboard session token is invalid.");
  }
}

export function assertSameOriginPost(
  request: IncomingMessage,
  expectedOrigin: string,
  label: string,
): void {
  if (request.headers.origin !== expectedOrigin) {
    throw new HttpRouteError(400, `${label} requests must originate from this dashboard.`);
  }
  if (
    !/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(
      request.headers["content-type"] ?? "",
    )
  ) {
    throw new HttpRouteError(400, `${label} request content type is invalid.`);
  }
}

export function parseStrictForm(
  body: string,
  allowedKeys: readonly string[],
  requiredKeys: readonly string[],
  label: string,
): Record<string, string> {
  const allowedSet = new Set(allowedKeys);
  const values = new Map<string, string>();
  if (body.length > 0) {
    for (const pair of body.split("&")) {
      const separator = pair.indexOf("=");
      if (!pair || separator <= 0 || separator !== pair.lastIndexOf("=")) {
        throw new HttpRouteError(400, `${label} request form is malformed.`);
      }
      const decode = (value: string): string => decodeURIComponent(value.replaceAll("+", " "));
      let key: string;
      let value: string;
      try {
        key = decode(pair.slice(0, separator));
        value = decode(pair.slice(separator + 1));
      } catch {
        throw new HttpRouteError(400, `${label} request form encoding is invalid.`);
      }
      if (!allowedSet.has(key) || values.has(key)) {
        throw new HttpRouteError(400, `${label} request fields are invalid or duplicated.`);
      }
      values.set(key, value);
    }
  }
  for (const required of requiredKeys) {
    if (!values.has(required)) {
      throw new HttpRouteError(400, `${label} request fields are incomplete.`);
    }
  }
  const result: Record<string, string> = {};
  for (const [key, value] of values) result[key] = value;
  return result;
}

export function assertApprovalStage(stage: string | undefined): HumanApprovalStage {
  if (!stage || !APPROVAL_STAGES.includes(stage as HumanApprovalStage)) {
    throw new HttpRouteError(400, "Select a valid workflow stage.");
  }
  return stage as HumanApprovalStage;
}

export function parseSyncPreviewOutput(raw: string): DashboardSyncPreview {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpRouteError(409, "Sync preview output could not be parsed.");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new HttpRouteError(409, "Sync preview output was malformed.");
  }
  const rootObj = parsed as Record<string, unknown>;
  const plan = rootObj.plan as Record<string, unknown> | undefined;
  const fingerprint = typeof rootObj.fingerprint === "string" ? rootObj.fingerprint : "";
  if (!plan || !/^sha256-[a-f0-9]{64}$/i.test(fingerprint)) {
    throw new HttpRouteError(409, "Sync preview did not include a valid plan fingerprint.");
  }
  const rawChanges = Array.isArray(plan.changes) ? plan.changes : [];
  const changes: DashboardSyncChange[] = rawChanges
    .filter((entry): entry is Record<string, unknown> =>
      Boolean(entry && typeof entry === "object"),
    )
    .map((entry) => ({
      path: String(entry.path ?? ""),
      action: entry.action === "add" ? "add" : "update",
      ...(typeof entry.contentFingerprint === "string"
        ? { contentFingerprint: entry.contentFingerprint }
        : {}),
    }));
  const conflicts = Array.isArray(plan.conflicts) ? plan.conflicts.map(String) : [];
  const preservedCount = Array.isArray(plan.preserved) ? plan.preserved.length : 0;
  const selected = Array.isArray(plan.selected) ? plan.selected.map(String) : [];
  const externalPending = Array.isArray(plan.externalPending)
    ? plan.externalPending.map((item) =>
        item && typeof item === "object" && "id" in item
          ? String((item as Record<string, unknown>).id)
          : String(item),
      )
    : [];
  return {
    target: typeof plan.target === "string" ? plan.target : "unknown",
    fingerprint,
    selected,
    changes,
    preservedCount,
    conflicts,
    externalPending,
    generatedAt: new Date().toISOString(),
  };
}

export async function requestBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const value = Buffer.from(chunk);
    size += value.length;
    if (size > 4096) throw new HttpRouteError(400, "Request body is too large.");
    chunks.push(value);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

export function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

export function renderResponse(response: ServerResponse, status: number, html: string): void {
  response.statusCode = status;
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.end(html);
}
