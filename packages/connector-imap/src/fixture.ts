import type { CaptureEventInput } from "@kizuki/core";
import { messageEvent } from "./events";
import { UTF8_ENCODER } from "./text";

export const FIXTURE_OBSERVED_AT = "2026-03-01T00:00:00.000Z";
export const FIXTURE_FOLDER_WIRE = "INBOX";
export const FIXTURE_FOLDER_DISPLAY = "INBOX";
export const FIXTURE_UIDVALIDITY = 42;

export interface FixtureMessage {
  uid: number;
  internaldate: string;
  raw: string | Uint8Array;
  section: "" | "HEADER";
}

function latin1Bytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i) & 0xff;
  return bytes;
}

export function fixtureBytes(message: FixtureMessage): Uint8Array {
  return typeof message.raw === "string" ? UTF8_ENCODER.encode(message.raw) : message.raw;
}

interface FixtureSpec {
  uid: number;
  time: string;
  from: string;
  to: string;
  cc?: string;
  subject: string;
  date?: string;
  messageId: string;
  extra?: string[];
  contentType?: string;
  encoding?: string;
  body?: string[];
  section?: "" | "HEADER";
  latin1?: boolean;
}

function buildFixture(spec: FixtureSpec): FixtureMessage {
  const lines = [
    `From: ${spec.from}`,
    `To: ${spec.to}`,
    ...(spec.cc ? [`Cc: ${spec.cc}`] : []),
    `Subject: ${spec.subject}`,
    `Date: ${spec.date ?? `Sun, 01 Mar 2026 ${spec.time} +0000`}`,
    `Message-ID: ${spec.messageId}`,
    ...(spec.extra ?? []),
    `Content-Type: ${spec.contentType ?? "text/plain; charset=utf-8"}`,
    ...(spec.encoding ? [`Content-Transfer-Encoding: ${spec.encoding}`] : []),
    "",
    ...(spec.body ? [...spec.body, ""] : []),
  ];
  const wire = lines.join("\r\n");
  return {
    uid: spec.uid,
    internaldate: `01-Mar-2026 ${spec.time} +0000`,
    section: spec.section ?? "",
    raw: spec.latin1 ? latin1Bytes(wire) : wire,
  };
}

/** Synthetic RFC 5322 sample shared by offline fixtures and the fake IMAP server. */
export const FIXTURE_MESSAGES: FixtureMessage[] = [
  buildFixture({
    uid: 1, time: "08:00:00", from: "Ada <ada@acme.example>", to: "Grace <grace@acme.example>",
    subject: "Weekly sync", messageId: "<plain-1@acme.example>",
    contentType: "text/plain; charset=us-ascii", body: ["Notes are in the shared folder."],
  }),
  buildFixture({
    uid: 2, time: "08:05:00", from: "Grace <grace@acme.example>", to: "ada@acme.example",
    cc: "Linus <linus@example.org>", subject: "Release notes", messageId: "<html-1@acme.example>",
    contentType: "text/html; charset=utf-8", body: ["<html><body><p>Shipped</p><p>Tagged</p></body></html>"],
  }),
  buildFixture({
    uid: 3, time: "08:10:00", from: "Ada <ada@acme.example>", to: "team@acme.example",
    subject: "Both flavours", messageId: "<alt-1@acme.example>",
    extra: ["List-Id: Team list <team.acme.example>"],
    contentType: "multipart/alternative; boundary=ALT",
    body: [
      "--ALT", "Content-Type: text/plain; charset=utf-8", "", "Plain wins.",
      "--ALT", "Content-Type: text/html; charset=utf-8", "", "<p>HTML loses.</p>", "--ALT--",
    ],
  }),
  buildFixture({
    uid: 4, time: "08:15:00", from: "Linus <linus@example.org>", to: "ada@acme.example",
    subject: "Celebration", messageId: "<b64-1@example.org>",
    encoding: "base64", body: ["V2Ugc2hpcHBlZCEg8J+Ygg=="],
  }),
  buildFixture({
    uid: 5, time: "08:20:00", from: "Grace <grace@acme.example>", to: "ada@acme.example",
    subject: "Cafe notes", messageId: "<qp-1@acme.example>",
    contentType: "text/plain; charset=windows-1252", encoding: "quoted-printable",
    body: ["Met at the caf=E9 on the corner."],
  }),
  buildFixture({
    uid: 6, time: "08:25:00", from: "=?utf-8?B?w4RkYSBM?= <ada@acme.example>", to: "grace@acme.example",
    subject: "=?utf-8?B?Q2Fmw6k=?= =?windows-1252?Q?_r=E9sum=E9?=", messageId: "<words-1@acme.example>",
    body: ["Encoded words above."],
  }),
  buildFixture({
    uid: 7, time: "08:30:00", from: "Grace <grace@acme.example>", to: "Ada <ada@acme.example>",
    subject: "Re: Weekly sync", messageId: "<reply-1@acme.example>",
    extra: ["In-Reply-To: <plain-1@acme.example>", "References: <plain-1@acme.example> <alt-1@acme.example>"],
    body: ["Reading them now."],
  }),
  buildFixture({
    uid: 8, time: "08:35:00", from: "Ada <ada@acme.example>", to: "linus@example.org",
    subject: "Quarterly report", messageId: "<attach-1@acme.example>",
    contentType: "multipart/mixed; boundary=MIX",
    body: [
      "--MIX", "Content-Type: text/plain; charset=utf-8", "", "Attached.",
      "--MIX", "Content-Type: application/pdf",
      "Content-Disposition: attachment; filename*0*=utf-8''caf%C3%A9%20; filename*1*=report.pdf",
      "Content-Transfer-Encoding: base64", "", "JVBERi0xLjQK", "--MIX--",
    ],
  }),
  buildFixture({
    uid: 9, time: "08:40:00", from: "Linus <linus@example.org>", to: "ada@acme.example",
    subject: "Logo draft", messageId: "<inline-1@example.org>",
    contentType: "multipart/related; boundary=REL",
    body: [
      "--REL", "Content-Type: text/plain; charset=utf-8", "", "See the mark below.",
      "--REL", "Content-Type: image/png; name=mark.png", "Content-ID: <mark@example.org>",
      "Content-Transfer-Encoding: base64", "", "iVBORw0KGgo=", "--REL--",
    ],
  }),
  buildFixture({
    uid: 10, time: "08:45:00", from: "Grace <grace@acme.example>", to: "ada@acme.example",
    subject: "Legacy encoding", messageId: "<charset-1@acme.example>",
    contentType: "text/plain; charset=iso-8859-2", body: ["Legacy bytes here."],
  }),
  buildFixture({
    uid: 11, time: "08:50:00", from: "Ada <ada@acme.example>", to: "grace@acme.example",
    subject: "Very large export", messageId: "<big-1@acme.example>",
    contentType: "application/zip; name=export.zip", section: "HEADER",
  }),
  buildFixture({
    uid: 12, time: "08:55:00", from: "Linus <linus@example.org>", to: "ada@acme.example",
    subject: "Clock trouble", date: "not a date at all", messageId: "<baddate-1@example.org>",
    body: ["My mail client has opinions."],
  }),
  buildFixture({
    uid: 13, time: "09:00:00", from: "Ada <ada@acme.example>", to: "grace@acme.example",
    subject: "Dated with a comment", date: "Sun, 01 Mar 2026 09:00:00 +0000 (UTC)",
    messageId: "<comment-1@acme.example>", body: ["The zone is spelled out in a comment."],
  }),
  buildFixture({
    uid: 14, time: "09:05:00", from: "Linus <linus@example.org>", to: "ada@acme.example",
    subject: "Caf\u00e9 order", messageId: "<eightbit-1@acme.example>",
    contentType: "text/plain; charset=iso-8859-1", encoding: "8bit",
    body: ["Une pi\u00e8ce de r\u00e9sistance."], latin1: true,
  }),
];

export function fixtureEvents(): CaptureEventInput[] {
  return FIXTURE_MESSAGES.map((message) => {
    const raw = fixtureBytes(message);
    return messageEvent({
      folderWire: FIXTURE_FOLDER_WIRE,
      folderDisplay: FIXTURE_FOLDER_DISPLAY,
      uidvalidity: FIXTURE_UIDVALIDITY,
      uid: message.uid,
      internaldate: message.internaldate,
      size: raw.byteLength,
      raw,
      section: message.section,
      observedAt: FIXTURE_OBSERVED_AT,
    });
  });
}
