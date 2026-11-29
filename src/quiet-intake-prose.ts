// Redact high-confidence spans while preserving normal prose and dates.
export function redactQuietIntakeText(text: string): string {
  return text.replace(/\r\n?/g, "\n")
    .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, char => char === "\n" || char === "\t" ? char : " ")
    .replace(/\b(?:(?:https?|ftp|tg):\/\/|mailto:|www\.)[^\s<>()]+/giu, " ")
    .replace(/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/gu, " ")
    .replace(/(^|\s)@[a-z0-9_]{1,32}\b/gi, "$1")
    .replace(/(?<![\w-])(?:\+1[ .-]?)?(?:\(\d{3}\)[ .-]?|\d{3}[ .-])\d{3}[ .-]\d{4}(?![\w-])/g, " ")
    .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, " ")
    .replace(/\b(?:api[ _-]?key|private[ _-]?key|access[ _-]?token|refresh[ _-]?token|password|passphrase|passcode|document[ _-]?id|secret)(?:\*{1,2}|_{1,2})?\s*(?:[:=]|\bis\b)\s*[^\n]*/gi, " ")
    .replace(/\bbearer\s+[a-z0-9._~+/=-]{8,}/gi, " ");
}
