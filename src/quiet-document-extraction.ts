import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizePiModel } from "./pi-rpc-protocol.js";
import type { AgentConfig } from "./types.js";

export const DOCUMENT_TEXT_BYTES = 16 * 1024;
const MAX_PAGES = 4;
const MAX_SEGMENTS = 4;
const MONTHS = [
  "jan january января", "feb february февраля", "mar march марта", "apr april апреля", "may мая", "jun june июня",
  "jul july июля", "aug august августа", "sep sept september сентября", "oct october октября", "nov november ноября", "dec december декабря",
].map(names => names.split(" "));
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

export type DocumentFormat = "pdf" | "text";
export type DocumentPair = readonly [string, string];
export type DocumentExtractor = (
  agent: AgentConfig, cwd: string, documents: DocumentPair, signal: AbortSignal,
) => Promise<string>;

interface Poppler {
  pdfinfo: string;
  pdftotext: string;
}

export function resolveDocumentPoppler(): Poppler | undefined {
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute);
  const executable = (name: string) => dirs.map(dir => join(dir, name)).find(path => {
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch { return false; }
  });
  const pdfinfo = executable("pdfinfo");
  const pdftotext = executable("pdftotext");
  return pdfinfo && pdftotext ? { pdfinfo, pdftotext } : undefined;
}

function runPiped(
  file: string, args: string[], input: Buffer | string, maxBytes: number, signal: AbortSignal,
  options: { env: NodeJS.ProcessEnv; cwd?: string; rejectStderr?: boolean },
): Promise<Buffer> {
  signal.throwIfAborted();
  const { rejectStderr, ...spawnOptions } = options;
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { ...spawnOptions, signal, killSignal: "SIGKILL", stdio: ["pipe", "pipe", rejectStderr ? "pipe" : "ignore"] });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failed = false;
    child.on("error", () => { failed = true; });
    child.stdin!.on("error", () => { failed = true; child.kill("SIGKILL"); });
    child.stderr?.on("data", () => { failed = true; child.kill("SIGKILL"); });
    child.stdout!.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        failed = true;
        child.kill("SIGKILL");
      } else {
        chunks.push(chunk);
      }
    });
    child.on("close", code => {
      if (code !== 0 || failed || signal.aborted) reject(new Error("Document processing failed"));
      else resolve(Buffer.concat(chunks, bytes));
    });
    child.stdin!.end(input);
  });
}

export async function readDocumentText(
  bytes: Buffer, format: DocumentFormat, poppler: Poppler | undefined, signal: AbortSignal,
): Promise<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  if (format === "text") {
    if (bytes.length > DOCUMENT_TEXT_BYTES) throw new Error("Document text limit");
    const text = decoder.decode(bytes);
    if (text.includes("\f")) throw new Error("Invalid plain text");
    return text;
  }
  if (!poppler || bytes.subarray(0, 5).toString("ascii") !== "%PDF-") throw new Error("PDF unavailable");
  const options = { env: { LC_ALL: "C", PATH: process.env.PATH }, rejectStderr: true };
  const info = (await runPiped(poppler.pdfinfo, ["-"], bytes, 4096, signal, options)).toString("ascii");
  const pageFields = [...info.matchAll(/^Pages:[ \t]*(.*)$/gm)];
  const encryptionFields = [...info.matchAll(/^Encrypted:[ \t]*(.*)$/gm)];
  const pageValue = pageFields[0]?.[1].trim();
  const pages = Number(pageValue);
  if (pageFields.length !== 1 || !pageValue || !/^[1-9]\d*$/.test(pageValue) || pages > MAX_PAGES
    || encryptionFields.length !== 1 || encryptionFields[0][1].trim() !== "no") {
    throw new Error("Unsupported PDF metadata");
  }
  const text = decoder.decode(await runPiped(poppler.pdftotext, ["-enc", "UTF-8", "-", "-"], bytes, DOCUMENT_TEXT_BYTES, signal, options));
  const parts = text.split("\f");
  if (parts.pop() !== "" || parts.length !== pages || parts.some(page => !page.trim())) throw new Error("PDF page text unavailable");
  return parts.join("\f");
}

export const runQuietDocumentPi: DocumentExtractor = async (agent, cwd, documents, signal) => {
  const output = await runPiped(process.execPath, [fileURLToPath(new URL("./quiet-intake-pi.js", import.meta.url))],
    JSON.stringify({ mode: "documents", model: normalizePiModel(agent.model), thinking: agent.thinking ?? "off", input: { documents } }),
    12 * 1024, signal, { cwd, env: {
      HOME: homedir(), PATH: process.env.PATH, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
      PI_OFFLINE: "1", PI_TELEMETRY: "0", PI_SKIP_VERSION_CHECK: "1",
    } });
  return output.toString("utf8");
};

export type Endpoint = {
  airport: string;
  place?: string;
  date: string;
  time: string;
} & ({ offset: string } | { timeBasis: "airport-local" });

const DEPARTURE = /^(?:Departure|Departs|Вылет|Отправление):[ \t]*/iu;
const ARRIVAL = /^(?:Arrival|Arrives|Прил[её]т|Прибытие):[ \t]*/iu;
const RECEIPT_HEADING = /^(?:Flight itinerary|Your flights|Маршрут перел[её]та|Ваши рейсы)$/iu;
const RECEIPT_FOOTER = /^(?:Fare and payment|Payment details|Important information|Данные об оплате|Информация об оплате|Важная информация)$/iu;
const FLIGHT = /^(?:Flight|Рейс) ([A-Z]{3}|[A-Z][A-Z0-9]|[0-9][A-Z]) ?(\d{1,4})([A-Z]?)$/iu;
const FLIGHT_PREFIX = /^(?:Flight|Рейс) (?:[A-Z0-9]{2,3} ?)?\d{1,4}[A-Z]?\b/iu;
const BOOKING_STATUS = /^(?:Status|Booking status|Статус|Статус бронирования):[ \t]*(.*)$/iu;
const LOCAL_TIMES = /^(?:All times are (?:shown in local time|local(?: to the (?:respective|departure and arrival) airports)?)|Время указано местное(?: для каждого аэропорта)?|Время указано по местному времени каждого аэропорта)\.?$/iu;

function readDate(date: string): string | undefined {
  const weekday = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat), /i.exec(date);
  if (weekday) date = date.slice(weekday[0].length);
  if (date.includes(" ")) {
    const [first, second, year] = date.toLowerCase().replace(",", "").split(" ");
    const [day, month] = /^\d/.test(first) ? [first, second] : [second, first];
    const index = MONTHS.findIndex(names => names.includes(month));
    if (index < 0) return;
    date = `${year}-${String(index + 1).padStart(2, "0")}-${day.padStart(2, "0")}`;
  }
  const day = Date.parse(date);
  if (date.startsWith("0000") || !Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== date) return;
  if (weekday && WEEKDAYS[new Date(day).getUTCDay()] !== weekday[1].toLowerCase()) return;
  return date;
}

function readEndpoint(line: string, label: RegExp, receipt: boolean, localTimes: boolean): Endpoint | undefined {
  if (!label.test(line)) return;
  const body = line.replace(label, "");
  const location = receipt
    ? /^(?:([A-Z]{3})|([\p{L}][\p{L}\p{M} .,'’\-]{0,59}) \(([A-Z]{3})\)), (.+)$/u.exec(body)
    : /^([A-Z]{3}) (.+)$/.exec(body);
  if (!location) return;
  const match = /^((?:(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat), )?(?:\d{4}-\d{2}-\d{2}|\d{1,2} \p{L}{3,9} \d{4}|\p{L}{3,9} \d{1,2}, \d{4}))(?: (?:at|в) |, | )(\d{1,2}):([0-5]\d)(?: ([AP]M))?(?: (Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00)))?$/iu.exec(location.at(-1)!);
  if (!match) return;
  const [, nativeDate, hours, minutes, meridiem, nativeOffset] = match;
  const date = readDate(nativeDate);
  let hour = Number(hours);
  if (!date || (meridiem ? hour < 1 || hour > 12 : hour > 23) || nativeOffset === "-00:00" || (!nativeOffset && !localTimes)) return;
  if (meridiem) hour = hour % 12 + (meridiem.toUpperCase() === "PM" ? 12 : 0);
  const place = receipt ? location[2] : undefined;
  const endpoint = { airport: location[1] || location[3], ...(place && { place }), date, time: `${String(hour).padStart(2, "0")}:${minutes}` };
  return nativeOffset ? { ...endpoint, offset: nativeOffset.toUpperCase() } : { ...endpoint, timeBasis: "airport-local" };
}

interface SegmentEvidence {
  departure: string;
  arrival: string;
}

interface Itinerary {
  segments: { departure: Endpoint; arrival: Endpoint; flightNumber?: string }[];
  evidence: SegmentEvidence[];
  passenger?: string;
  status?: "confirmed";
  localNotice?: string;
}

function addLeg(itinerary: Itinerary, evidence: SegmentEvidence, flightNumber?: string): boolean {
  const receipt = flightNumber !== undefined;
  const departure = readEndpoint(evidence.departure, DEPARTURE, receipt, !!itinerary.localNotice);
  const arrival = readEndpoint(evidence.arrival, ARRIVAL, receipt, !!itinerary.localNotice);
  if (!departure || !arrival || departure.airport === arrival.airport || itinerary.segments.length === MAX_SEGMENTS) return false;
  const instant = (endpoint: Endpoint) => "offset" in endpoint ? Date.parse(`${endpoint.date}T${endpoint.time}:00${endpoint.offset}`) : NaN;
  const previous = itinerary.segments.at(-1);
  // Only printed offsets establish comparable instants. A connection can
  // also be checked when both clocks are local to the same airport.
  if (instant(arrival) <= instant(departure) || (previous && instant(departure) < instant(previous.arrival))) return false;
  const priorArrival = previous?.arrival;
  if (priorArrival && departure.airport === priorArrival.airport
    && "timeBasis" in departure && "timeBasis" in priorArrival
    && `${departure.date}T${departure.time}` <= `${priorArrival.date}T${priorArrival.time}`) return false;
  itinerary.segments.push({ departure, arrival, flightNumber });
  itinerary.evidence.push(evidence);
  return true;
}

function readCompactItinerary(pages: string[][]): Itinerary | undefined {
  const itinerary: Itinerary = { segments: [], evidence: [] };
  let reference = false;
  for (const [pageIndex, lines] of pages.entries()) {
    if (lines[0] === "Itinerary") lines.shift();
    else if (pageIndex === 0) return;

    if (pageIndex === 0) {
      while (lines.length && !DEPARTURE.test(lines[0])) {
        const line = lines.shift()!;
        if (line === "Status: Confirmed" && !itinerary.status) itinerary.status = "confirmed";
        else if (/^Booking reference: [A-Z0-9]{1,12}$/.test(line) && !reference) reference = true;
        else if (/^Passenger: \p{Lu}[\p{L}\p{M}'’-]{0,23}(?: \p{Lu}[\p{L}\p{M}'’-]{0,23}){1,2}$/u.test(line) && !itinerary.passenger) {
          itinerary.passenger = line;
        } else return;
      }
    }
    if (!lines.length || lines.length % 2 !== 0) return;
    for (let index = 0; index < lines.length; index += 2) {
      if (!addLeg(itinerary, { departure: lines[index], arrival: lines[index + 1] })) return;
    }
  }
  return itinerary;
}

function readItinerary(text: string): Itinerary | undefined {
  const pages = text.split("\f").map(page => page.split(/\r?\n/).map(line => line.trim()).filter(Boolean));
  const lines = pages.flat();
  const start = lines.findIndex(line => RECEIPT_HEADING.test(line));
  if (start < 0) return readCompactItinerary(pages);
  if (lines.filter(line => RECEIPT_HEADING.test(line) || line === "Itinerary").length !== 1) return;
  const end = lines.findIndex((line, index) => index > start && RECEIPT_FOOTER.test(line));
  if (end < 0) return;
  const outside = [...lines.slice(0, start), ...lines.slice(end + 1)];
  if (outside.some(line => DEPARTURE.test(line) || ARRIVAL.test(line) || FLIGHT_PREFIX.test(line))) return;
  const itinerary: Itinerary = { segments: [], evidence: [] };
  for (const line of outside) {
    const status = BOOKING_STATUS.exec(line)?.[1];
    if (status === undefined) continue;
    if (itinerary.status || !/^(?:Confirmed|Подтвержд[её]но)$/iu.test(status)) return;
    itinerary.status = "confirmed";
  }
  const section = lines.slice(start + 1, end);
  if (LOCAL_TIMES.test(section[0])) itinerary.localNotice = section.shift();
  else if (LOCAL_TIMES.test(section.at(-1)!)) itinerary.localNotice = section.pop();
  if (!section.length || section.length % 3 !== 0) return;
  for (let index = 0; index < section.length; index += 3) {
    const [flight, departure, arrival] = section.slice(index, index + 3);
    const identity = FLIGHT.exec(flight);
    if (!identity) return;
    const [, carrier, number, suffix] = identity;
    if (!addLeg(itinerary, { departure, arrival }, `${carrier.toUpperCase()}${Number(number)}${suffix.toUpperCase()}`)) return;
  }
  return itinerary;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function matchesEvidence(value: unknown, itinerary: Itinerary, index: number): boolean {
  const source = object(value);
  const segments = source?.segments;
  if (!source || source.source !== index + 1 || source.state !== "resolved" || source.passenger !== (itinerary.passenger ?? null)
    || Object.keys(source).length !== 4 || !Array.isArray(segments) || segments.length !== itinerary.evidence.length) return false;
  return itinerary.evidence.every((expected, segmentIndex) => {
    const segment = object(segments[segmentIndex]);
    return segment && Object.keys(segment).length === 2 && segment.departure === expected.departure && segment.arrival === expected.arrival;
  });
}

function evidenceForPi({ localNotice, passenger, evidence }: Itinerary): string {
  return [localNotice, passenger, ...evidence.map(({ departure, arrival }) => `${departure}\n${arrival}`)].filter(Boolean).join("\n\n");
}

/** Use the model's evidence only if it covers the independently parsed source and each complete leg. */
export async function extractDocumentFacts(
  documents: DocumentPair, extract: (documents: DocumentPair) => Promise<string>,
) {
  const first = readItinerary(documents[0]);
  const second = readItinerary(documents[1]);
  if (!first || !second) return;
  const allSegments = [...first.segments, ...second.segments];
  const segmentKeys = allSegments.map(({ departure, arrival }) =>
    [departure.airport, departure.date, departure.time, arrival.airport, arrival.date, arrival.time].join(" "));
  const flightKeys = allSegments.flatMap(({ departure, flightNumber }) =>
    flightNumber ? [`${departure.date} ${departure.airport} ${flightNumber}`] : []);
  if (new Set(segmentKeys).size !== segmentKeys.length || new Set(flightKeys).size !== flightKeys.length) return;
  const response = object(JSON.parse(await extract([evidenceForPi(first), evidenceForPi(second)])));
  if (!response || Object.keys(response).length !== 1 || !Array.isArray(response.sources) || response.sources.length !== 2
    || !matchesEvidence(response.sources[0], first, 0) || !matchesEvidence(response.sources[1], second, 1)) return;
  return [first, second].map(({ segments, passenger, status }) => ({
    segments: segments.map(({ departure, arrival }) => ({ departure, arrival })),
    passenger: passenger?.slice("Passenger: ".length), status,
  }));
}
