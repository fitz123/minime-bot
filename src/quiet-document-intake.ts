import type { Api } from "grammy";
import {
  extractDocumentFacts, readDocumentText, type DocumentFormat, type DocumentPair, type resolveDocumentPoppler,
} from "./quiet-document-extraction.js";

const MAX_REFERENCES = 64;
const TTL_SECONDS = 15 * 60;
const MAX_DOWNLOAD_BYTES = 4 * 1024 * 1024;
export const DOCUMENT_REQUEST_MS = 45_000;

interface Upload {
  id: number;
  date: number;
  lane: string;
  uploader: number;
  document: { file_id: string; mime_type?: string; file_size?: number };
}

interface DocumentReference {
  fileId: string;
  format?: DocumentFormat;
  size?: number;
}

interface Entry {
  id: number;
  date: number;
  lane: string;
  uploader: number;
  reference?: DocumentReference;
}

export class QuietDocumentIntake {
  private readonly entries = new Map<number, Entry>();
  private overflowUntil = 0;
  private readonly cutoff: number;

  constructor(activationSecond: number, private readonly now = Date.now) {
    this.cutoff = Math.max(activationSecond, Math.floor(performance.timeOrigin / 1000));
  }

  prune(): void {
    const now = this.now();
    for (const [id, entry] of this.entries) {
      if ((entry.date + TTL_SECONDS) * 1000 <= now) this.entries.delete(id);
    }
  }

  record({ id, date, lane, uploader, document }: Upload): void {
    if (!this.isCurrent(date) || !Number.isSafeInteger(id) || id <= 0 || this.entries.has(id)) return;
    this.prune();
    const format = document.mime_type === "application/pdf" ? "pdf" : document.mime_type === "text/plain" ? "text" : undefined;
    this.remember({ id, date, lane, uploader, reference: {
      fileId: typeof document.file_id === "string" && document.file_id.length <= 512 ? document.file_id : "",
      format, size: document.file_size,
    } });
  }

  private remember(entry: Entry): void {
    if (this.entries.size === MAX_REFERENCES) {
      const oldest = this.entries.values().next().value!;
      // Consumed entries are receipts as well. Losing a live receipt must not
      // allow a redelivered upload to take part in an otherwise valid claim.
      this.overflowUntil = Math.max(this.overflowUntil, (oldest.date + TTL_SECONDS) * 1000);
      this.entries.delete(oldest.id);
    }
    this.entries.set(entry.id, entry);
  }

  priorPair(lane: string, uploader: number, id: number, date: number) {
    this.prune();
    if (!this.isCurrent(date) || !Number.isSafeInteger(id) || id <= 0 || this.entries.has(id) || this.now() < this.overflowUntil) return;
    const eligible = [...this.entries.values()].filter(entry => entry.reference && entry.lane === lane && entry.uploader === uploader
      && entry.id < id && entry.date <= date).sort((left, right) => left.id - right.id);
    if (eligible.length !== 2) return;
    return {
      pdf: eligible.some(entry => entry.reference?.format === "pdf"),
      expires: (Math.min(...eligible.map(entry => entry.date)) + TTL_SECONDS) * 1000,
      // Called synchronously after queue admission, so later updates cannot
      // observe an accepted slot with the same pair still available.
      claim: (): [DocumentReference, DocumentReference] | undefined => {
        const [first, second] = eligible.map(entry => entry.reference);
        if (!first || !second) return;
        for (const entry of eligible) entry.reference = undefined;
        this.remember({ id, date, lane, uploader });
        return [first, second];
      },
    };
  }

  private isCurrent(date: number): boolean {
    const now = this.now();
    return Number.isSafeInteger(date) && date > this.cutoff && date * 1000 <= now + 5_000
      && (date + TTL_SECONDS) * 1000 > now;
  }
}

export function matchQuietDocumentRequest(text: string, botUsername: string): "en" | "ru" | undefined {
  const match = /^@([a-z0-9_]+)[ \t]+(add both(?: documents)? to the trip calendar|(?:внеси|добавь) оба(?: документа)? в календарь поездки)[.!]?$/iu.exec(text.trim());
  if (match?.[1].toLowerCase() !== botUsername.toLowerCase()) return;
  return /^add /i.test(match[2]) ? "en" : "ru";
}

async function downloadDocument(
  api: Pick<Api, "getFile">, token: string, reference: DocumentReference, remaining: number, signal: AbortSignal,
): Promise<Buffer> {
  signal.throwIfAborted();
  const file = await api.getFile(reference.fileId, signal as Parameters<Api["getFile"]>[1]);
  const path = file.file_path;
  const size = file.file_size ?? reference.size;
  if (!path || !/^[\w.-]+(?:\/[\w.-]+)*$/.test(path) || path.split("/").some(part => part === "." || part === "..")
    || (size !== undefined && (!Number.isSafeInteger(size) || size <= 0 || size > remaining))
    || (file.file_size !== undefined && reference.size !== undefined && file.file_size !== reference.size)) {
    throw new Error("Document unavailable");
  }
  const response = await fetch(`https://api.telegram.org/file/bot${token}/${path}`, { signal, redirect: "error", cache: "no-store" });
  if (response.status !== 200 || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new Error("Document unavailable");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const result = await reader.read();
      if (result.done) break;
      bytes += result.value.byteLength;
      if (bytes > remaining || (size !== undefined && bytes > size)) throw new Error("Document download limit");
      chunks.push(result.value);
    }
    if (!bytes || (size !== undefined && bytes !== size)) throw new Error("Incomplete document");
    return Buffer.concat(chunks, bytes);
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function prepareQuietDocumentPair(
  api: Pick<Api, "getFile">, token: string, pair: readonly [DocumentReference, DocumentReference], maxMediaBytes: number,
  poppler: ReturnType<typeof resolveDocumentPoppler>, signal: AbortSignal, extract: (documents: DocumentPair) => Promise<string>,
) {
  const [first, second] = pair;
  let remaining = Math.min(maxMediaBytes, MAX_DOWNLOAD_BYTES);
  if (!first.fileId || !second.fileId || first.fileId === second.fileId || !first.format || !second.format
    || pair.some(ref => ref.size !== undefined && (!Number.isSafeInteger(ref.size) || ref.size <= 0))
    || (first.size ?? 0) + (second.size ?? 0) > remaining) return;

  const read = async (reference: DocumentReference, format: DocumentFormat) => {
    const buffer = await downloadDocument(api, token, reference, remaining, signal);
    remaining -= buffer.length;
    try { return await readDocumentText(buffer, format, poppler, signal); }
    finally { buffer.fill(0); }
  };
  const documents: DocumentPair = [await read(first, first.format), await read(second, second.format)];
  signal.throwIfAborted();
  const facts = await extractDocumentFacts(documents, extract);
  signal.throwIfAborted();
  return facts;
}
