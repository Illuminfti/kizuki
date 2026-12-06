import { freezeManifest, isPlainObject, policyForConnector, validateEventInput } from "@kizuki/core";
import type { AttachmentRef, CaptureEventInput, Manifest } from "@kizuki/core";
import type { ImportParseResult, ImportRecordError } from "../import-report";
import { IMPORT_SNAPSHOT_CURSOR_SCHEMA, SnapshotImportConnector } from "../import-snapshot";
import type { SnapshotParse } from "../import-snapshot";
import { encodeSourceRecordId, fallbackSourcePart } from "../source-id";
import { isNonNegSafeInt, isoToRfc3339, nonEmptyString, parseJsonArray } from "../util";

export const CLAUDE_IMPORT_CONNECTOR_ID = "kizuki.import-claude" as const;

export interface ClaudeImportConfig {
  path: string;
}

export const CLAUDE_FIXTURE_EXPORT = [
  {
    uuid: "fixture-conversation-1",
    name: "Local memory",
    created_at: "2026-01-01T09:00:00Z",
    chat_messages: [
      {
        uuid: "human-1",
        sender: "human",
        text: "Where should the data live?",
        created_at: "2026-01-01T09:00:01Z",
      },
      {
        uuid: "assistant-1",
        sender: "assistant",
        text: "On the owner's disk.",
        created_at: "2026-01-01T09:00:02Z",
      },
    ],
  },
] as const;

const MANIFEST: Manifest = freezeManifest({
  schema: "kizuki.connector/v1",
  connector_id: CLAUDE_IMPORT_CONNECTOR_ID,
  version: "0.2.0",
  contract_minor: 1,
  implementation: "@kizuki/connectors",
  allowed_egress: [],
  cursor_schema: IMPORT_SNAPSHOT_CURSOR_SCHEMA,
  kinds: ["message"],
  capabilities: {
    backfill: true,
    sync: true,
    tombstones: false,
    purge: false,
    fixture: true,
  },
  required_secrets: [],
  emits_sensitivity_hint: false,
  ...policyForConnector(CLAUDE_IMPORT_CONNECTOR_ID),
  auth_modes: ["none"],
});

const SNAPSHOT: SnapshotParse = {
  connectorId: CLAUDE_IMPORT_CONNECTOR_ID,
  parse: parseClaudeExport,
};
const SUPPORTED_SENDERS = new Set(["human", "assistant"]);
const OVERSIZED_EXTRACTED_CONTENT = "oversized_extracted_content";
const OVERSIZED_ATTACHMENTS = "oversized_attachments";

export class ClaudeImportConnector extends SnapshotImportConnector {
  protected readonly spec = SNAPSHOT;
  protected readonly connectorManifest = MANIFEST;

  constructor(config: ClaudeImportConfig) {
    super(config, CLAUDE_IMPORT_CONNECTOR_ID);
  }

  async fixture(): Promise<CaptureEventInput[]> {
    return parseClaudeExport(JSON.stringify(CLAUDE_FIXTURE_EXPORT), "2026-01-01T00:00:00.000Z").events;
  }
}

export function createClaudeImportConnector(config: ClaudeImportConfig): ClaudeImportConnector {
  return new ClaudeImportConnector(config);
}

export function parseClaudeExport(source: string, observedAt: string): ImportParseResult {
  const conversations = parseJsonArray(source, CLAUDE_IMPORT_CONNECTOR_ID);
  const errors: ImportRecordError[] = [];
  const events: CaptureEventInput[] = [];
  const seen = new Map<string, string>();
  const fail = (location: string, code: string, reason: string) => {
    errors.push({ location, code, reason });
  };

  conversations.forEach((rawConversation, conversationIndex) => {
    if (!isPlainObject(rawConversation)) {
      fail(`conversations[${conversationIndex}]`, "not_object", "conversation is not an object");
      return;
    }
    const title = typeof rawConversation["name"] === "string" ? rawConversation["name"] : "";
    const rawConvId = nonEmptyString(rawConversation["uuid"]);
    const conversationId =
      rawConvId ??
      fallbackSourcePart("conversation", [
        title,
        String(rawConversation["created_at"] ?? ""),
        messageFingerprint(rawConversation["chat_messages"]),
      ]);
    if (rawConvId === undefined) {
      fail(`conversations[${conversationIndex}]`, "missing_id", "conversation uuid is missing; used a content fallback");
    }
    const messages = rawConversation["chat_messages"];
    if (messages === undefined) {
      fail(conversationId, "missing_messages", "conversation has no chat_messages array");
      return;
    }
    if (!Array.isArray(messages)) {
      fail(conversationId, "malformed_messages", "chat_messages is not an array");
      return;
    }

    messages.forEach((rawMessage, messageIndex) => {
      const location = `${conversationId}[${messageIndex}]`;
      if (!isPlainObject(rawMessage)) {
        fail(location, "not_object", "message is not an object");
        return;
      }
      const sender = rawMessage["sender"];
      if (typeof sender !== "string" || !SUPPORTED_SENDERS.has(sender)) {
        fail(location, "unsupported_sender", "message sender is not human or assistant");
        return;
      }
      const extracted = extractClaudeContent(rawMessage, location);
      if (extracted.error !== undefined) {
        errors.push(extracted.error);
        return;
      }
      if (
        extracted.text.trim().length === 0 &&
        extracted.attachments.length === 0 &&
        extracted.extracts.length === 0
      ) {
        pushUnsupported(errors, location, extracted.unsupported);
        fail(location, "empty_content", "message has no text or attachments");
        return;
      }

      let occurredAt: string;
      try {
        occurredAt = isoToRfc3339(rawMessage["created_at"], location);
      } catch {
        pushUnsupported(errors, location, extracted.unsupported);
        fail(location, "invalid_timestamp", "message created_at is missing or invalid");
        return;
      }

      const sourceText = joinedClaudeText(extracted.text, extracted.extracts);
      const rawMsgId = nonEmptyString(rawMessage["uuid"]);
      const messageId =
        rawMsgId ?? fallbackSourcePart("message", [conversationId, sender, sourceText, occurredAt]);
      if (rawMsgId === undefined) {
        fail(location, "missing_id", "message uuid is missing; used a content fallback");
      }
      const sourceRecordId = encodeSourceRecordId([conversationId, messageId]);
      const fingerprint = JSON.stringify({
        attachments: extracted.attachments,
        occurred_at: occurredAt,
        text: sourceText,
        unsupported: extracted.unsupported,
      });
      const prior = seen.get(sourceRecordId);
      if (prior !== undefined) {
        pushUnsupported(errors, location, extracted.unsupported);
        fail(
          sourceRecordId,
          prior === fingerprint ? "duplicate_id" : "conflicting_id",
          prior === fingerprint
            ? "export repeats the same source_record_id"
            : "export reuses a source_record_id for different content",
        );
        return;
      }
      seen.set(sourceRecordId, fingerprint);

      const fitted = fitClaudeDraft(
        {
          location,
          sourceRecordId,
          title,
          sender,
          occurredAt,
          nativeText: extracted.text,
          extracts: extracted.extracts,
          attachments: extracted.attachments,
          unsupported: extracted.unsupported,
        },
        observedAt,
      );
      errors.push(...fitted.errors);
      if (fitted.event !== undefined) events.push(fitted.event);
    });
  });

  return { events, errors };
}

interface ClaudeDraft {
  location: string;
  sourceRecordId: string;
  title: string;
  sender: string;
  occurredAt: string;
  nativeText: string;
  extracts: string[];
  attachments: AttachmentRef[];
  unsupported: string[];
}

interface ExtractedContent {
  text: string;
  extracts: string[];
  attachments: AttachmentRef[];
  unsupported: string[];
  error?: ImportRecordError;
}

const joinedClaudeText = (nativeText: string, extracts: readonly string[]): string =>
  nativeText.length === 0 ? extracts.join("\n") : [nativeText, ...extracts].join("\n");

function pushUnsupported(errors: ImportRecordError[], location: string, flags: readonly string[]): void {
  if (flags.length > 0) {
    errors.push({ location, code: "unsupported_part", reason: `unsupported content blocks: ${flags.join(",")}` });
  }
}

function fitClaudeDraft(
  draft: ClaudeDraft,
  observedAt: string,
): { event?: CaptureEventInput; errors: ImportRecordError[] } {
  const handle = draft.sender === "human" ? "self" : "assistant";
  const unsupported = [...draft.unsupported];
  const build = (text: string, attachments: readonly AttachmentRef[]): CaptureEventInput => ({
    schema: "kizuki.event/v1",
    connector_id: CLAUDE_IMPORT_CONNECTOR_ID,
    source_record_id: draft.sourceRecordId,
    kind: "message",
    occurred_at: draft.occurredAt,
    observed_at: observedAt,
    text,
    subjects: [{ subject_id: `claude:${handle}`, role: "from" }],
    deleted: false,
    attachments: [...attachments],
    metadata: {
      handle,
      namespace: "claude",
      conversation_title: draft.title,
      unsupported_parts: [...unsupported],
      export: "claude-conversations.json",
    },
  });
  const oversizedRecord: ImportRecordError = {
    location: draft.location,
    code: "oversized_record",
    reason: "message exceeds frozen ingress limits without extracted content",
  };
  const errors: ImportRecordError[] = [];

  if (!validateEventInput(build(draft.nativeText, [])).ok) {
    pushUnsupported(errors, draft.location, unsupported);
    errors.push(oversizedRecord);
    return { errors };
  }

  const attachments: AttachmentRef[] = [];
  for (const attachment of draft.attachments) {
    if (validateEventInput(build(draft.nativeText, [...attachments, attachment])).ok) {
      attachments.push(attachment);
    } else if (!unsupported.includes(OVERSIZED_ATTACHMENTS)) {
      unsupported.push(OVERSIZED_ATTACHMENTS);
    }
  }

  let text = draft.nativeText;
  for (const extract of draft.extracts) {
    const nextText = joinedClaudeText(text, [extract]);
    if (validateEventInput(build(nextText, attachments)).ok) {
      text = nextText;
    } else if (!unsupported.includes(OVERSIZED_EXTRACTED_CONTENT)) {
      unsupported.push(OVERSIZED_EXTRACTED_CONTENT);
    }
  }

  const event = build(text, attachments);
  const hasBody = event.text.trim().length > 0 || event.attachments.length > 0;
  pushUnsupported(errors, draft.location, unsupported);
  if (!hasBody || !validateEventInput(event).ok) {
    errors.push(
      hasBody
        ? oversizedRecord
        : { location: draft.location, code: "empty_content", reason: "message has no text or attachments" },
    );
    return { errors };
  }
  return { event, errors };
}

function extractClaudeContent(rawMessage: Record<string, unknown>, location: string): ExtractedContent {
  const attachments: AttachmentRef[] = [];
  const unsupported: string[] = [];
  const byId = new Map<string, AttachmentRef>();
  const textBlocks: string[] = [];
  let unnamedDocuments = 0;
  let unnamedImages = 0;

  const remember = (candidate: AttachmentRef): void => {
    let id = candidate.attachment_id;
    const existing = byId.get(id);
    if (existing !== undefined) {
      if (
        existing.media_type === candidate.media_type &&
        existing.filename === candidate.filename &&
        existing.byte_size === candidate.byte_size
      ) {
        return;
      }
      let suffix = 1;
      while (byId.has(`${candidate.attachment_id}:${suffix}`)) suffix += 1;
      id = `${candidate.attachment_id}:${suffix}`;
    }
    const stored = id === candidate.attachment_id ? candidate : { ...candidate, attachment_id: id };
    byId.set(id, stored);
    attachments.push(stored);
  };

  const blocks = rawMessage["content"];
  if (blocks !== undefined && !Array.isArray(blocks)) {
    return {
      text: "",
      extracts: [],
      attachments: [],
      unsupported: [],
      error: { location, code: "malformed_content", reason: "content is not an array" },
    };
  }
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      if (!isPlainObject(block)) {
        unsupported.push("non_object_block");
        continue;
      }
      const type = typeof block["type"] === "string" ? block["type"] : "unknown";
      if (type === "text") {
        if (typeof block["text"] === "string") textBlocks.push(block["text"]);
        else unsupported.push("malformed_text");
        continue;
      }
      if (type === "image" || type === "document") {
        const source = isPlainObject(block["source"]) ? block["source"] : undefined;
        const filename = nonEmptyString(block["file_name"]) ?? nonEmptyString(block["filename"]);
        const named = nonEmptyString(block["id"]) ?? nonEmptyString(block["file_id"]) ?? filename;
        remember({
          attachment_id: named ?? `${type}:${type === "image" ? unnamedImages++ : unnamedDocuments++}`,
          media_type:
            nonEmptyString(source?.["media_type"]) ??
            nonEmptyString(block["media_type"]) ??
            (type === "image" ? "image/*" : "application/octet-stream"),
          ...(filename !== undefined ? { filename } : {}),
        });
        continue;
      }
      unsupported.push(type);
    }
  }

  const text = claudeMessageText(typeof rawMessage["text"] === "string" ? rawMessage["text"] : "", textBlocks);
  const extracts: string[] = [];

  const readListed = (listed: unknown, kind: "attachments" | "files"): void => {
    if (listed === undefined) return;
    if (!Array.isArray(listed)) {
      unsupported.push(kind === "attachments" ? "malformed_attachments" : "malformed_files");
      return;
    }
    listed.forEach((item, index) => {
      if (!isPlainObject(item)) {
        unsupported.push(kind === "attachments" ? "non_object_attachment" : "non_object_file");
        return;
      }
      const name =
        nonEmptyString(item["file_name"]) ??
        nonEmptyString(item["filename"]) ??
        `${kind === "files" ? "file" : "attachment"}:${index}`;
      const byteSize = isNonNegSafeInt(item["file_size"]) ? item["file_size"] : undefined;
      remember({
        attachment_id: name,
        media_type: nonEmptyString(item["file_type"]) ?? "application/octet-stream",
        filename: name,
        ...(byteSize !== undefined ? { byte_size: byteSize } : {}),
      });
      const val = item["extracted_content"];
      if (typeof val === "string" && val.trim().length > 0) {
        const parts = text.length > 0 ? [text, ...extracts] : extracts;
        if (val !== parts.join("\n") && !parts.includes(val)) extracts.push(val);
      }
    });
  };

  readListed(rawMessage["attachments"], "attachments");
  readListed(rawMessage["files"], "files");
  return { text, extracts, attachments, unsupported };
}

function claudeMessageText(topLevel: string, blockTexts: string[]): string {
  if (blockTexts.length === 0) return topLevel;
  const joined = blockTexts.join("\n");
  if (topLevel.length === 0 || topLevel === joined) return joined;
  let prefix = "";
  for (const block of blockTexts) {
    prefix = prefix.length === 0 ? block : `${prefix}\n${block}`;
    if (prefix === topLevel) return joined;
  }
  return `${topLevel}\n${joined}`;
}

function messageFingerprint(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  return messages
    .map((m) =>
      isPlainObject(m)
        ? [
            typeof m["uuid"] === "string" ? m["uuid"] : "",
            typeof m["text"] === "string" ? m["text"] : "",
            typeof m["created_at"] === "string" ? m["created_at"] : "",
          ].join("\n")
        : "",
    )
    .join("\n---\n");
}
