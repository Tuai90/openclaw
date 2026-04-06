import { findCodeRegions, isInsideCode } from "./code-regions.js";
import { stripReasoningTagsFromText } from "./reasoning-tags.js";

const MEMORY_TAG_RE = /<\s*(\/?)\s*relevant[-_]memories\b[^<>]*>/gi;
const MEMORY_TAG_QUICK_RE = /<\s*\/?\s*relevant[-_]memories\b/i;
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/u;
const SUSPICIOUS_PREAMBLE_QUICK_RE =
  /<\s*final\b|<\s*think\b|\b(?:let me|i need to|i should|i'm going to|i am going to|the user|sophie[, ]|cybera[, ]|shodan[, ]|for the record)\b|[\u3400-\u9fff\uf900-\ufaff]/iu;
const SUSPICIOUS_LINE_RE =
  /^\s*(?:[-*]\s+)?(?:let me\b|i need to\b|i should\b|i'm going to\b|i am going to\b|need to\b|sophie[, :]?\b|cybera[, :]?\b|shodan[, :]?\b|for the record\b|now i\b|supporting evidence\b|root cause\b)/iu;

function stripRelevantMemoriesTags(text: string): string {
  if (!text || !MEMORY_TAG_QUICK_RE.test(text)) {
    return text;
  }
  MEMORY_TAG_RE.lastIndex = 0;

  const codeRegions = findCodeRegions(text);
  let result = "";
  let lastIndex = 0;
  let inMemoryBlock = false;

  for (const match of text.matchAll(MEMORY_TAG_RE)) {
    const idx = match.index ?? 0;
    if (isInsideCode(idx, codeRegions)) {
      continue;
    }

    const isClose = match[1] === "/";
    if (!inMemoryBlock) {
      result += text.slice(lastIndex, idx);
      if (!isClose) {
        inMemoryBlock = true;
      }
    } else if (isClose) {
      inMemoryBlock = false;
    }

    lastIndex = idx + match[0].length;
  }

  if (!inMemoryBlock) {
    result += text.slice(lastIndex);
  }

  return result;
}

function stripCodeForScoring(text: string): string {
  const codeRegions = findCodeRegions(text);
  if (codeRegions.length === 0) {
    return text;
  }

  let result = "";
  let lastIndex = 0;
  for (const region of codeRegions) {
    result += text.slice(lastIndex, region.start);
    lastIndex = region.end;
  }
  result += text.slice(lastIndex);
  return result;
}

function scoreSuspiciousPreamble(text: string): number {
  const scorableText = stripCodeForScoring(text);
  if (!scorableText.trim()) {
    return 0;
  }
  let score = 0;
  if (/<\s*think\b|<\s*final\b|chain[- ]of[- ]thought|internal reasoning/iu.test(scorableText)) {
    score += 3;
  }
  const lines = scorableText
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 8);
  let suspiciousLineCount = 0;
  for (const line of lines) {
    if (SUSPICIOUS_LINE_RE.test(line)) {
      suspiciousLineCount += 1;
      score += 1;
    }
  }
  if (CJK_RE.test(scorableText)) {
    score += suspiciousLineCount > 0 ? 2 : 1;
  }
  if (suspiciousLineCount >= 2) {
    score += 1;
  }
  return score;
}

function looksUserFacingStart(text: string): boolean {
  const trimmed = text.trimStart();
  if (!trimmed) {
    return false;
  }
  if (trimmed.startsWith("```") || /^<\s*(think|final)\b/i.test(trimmed)) {
    return false;
  }
  const firstLine = trimmed.split("\n", 1)[0] ?? "";
  if (SUSPICIOUS_LINE_RE.test(firstLine)) {
    return false;
  }
  return true;
}

function hasFencedCode(text: string): boolean {
  // If text contains any fence markers, don't use it as a discardable prefix
  // — we'd be dropping fenced code blocks that are part of the actual reply.
  return /^\s*```/m.test(text);
}

function stripLeakedReasoningPreamble(text: string): string {
  if (!text || !SUSPICIOUS_PREAMBLE_QUICK_RE.test(text)) {
    return text;
  }

  const codeRegions = findCodeRegions(text);

  // Paragraph-split pass
  const paragraphBreakRe = /\n{2,}/g;
  let paragraphMatch: RegExpExecArray | null;
  let paragraphCount = 0;
  while ((paragraphMatch = paragraphBreakRe.exec(text)) !== null && paragraphCount < 4) {
    const splitIndex = paragraphMatch.index + paragraphMatch[0].length;
    if (isInsideCode(splitIndex, codeRegions)) {
      continue;
    }

    const prefix = text.slice(0, paragraphMatch.index).trim();
    const suffix = text.slice(splitIndex).trimStart();
    if (!prefix || !suffix) {
      continue;
    }

    paragraphCount += 1;
    if (hasFencedCode(prefix)) continue;
    if (scoreSuspiciousPreamble(prefix) >= 3 && looksUserFacingStart(suffix)) {
      return suffix;
    }
  }

  // Line-split pass uses the same threshold (≥3)
  // to avoid false positives on common conversational openers.
  const lineBreakRe = /\n/g;
  let lineMatch: RegExpExecArray | null;
  let lineCount = 0;
  while ((lineMatch = lineBreakRe.exec(text)) !== null && lineCount < 6) {
    const splitIndex = lineMatch.index + lineMatch[0].length;
    if (isInsideCode(splitIndex, codeRegions)) {
      continue;
    }

    const prefix = text.slice(0, lineMatch.index);
    const suffix = text.slice(splitIndex).trimStart();
    if (!prefix.trim() || !suffix) {
      continue;
    }

    lineCount += 1;
    if (hasFencedCode(prefix)) continue;
    if (scoreSuspiciousPreamble(prefix) >= 3 && looksUserFacingStart(suffix)) {
      return suffix;
    }
  }

  return text;
}

// ---------------------------------------------------------------------------
// Structural contamination detector
// Catches garbled reasoning bleed that the preamble stripper misses — duplicated
// metadata blocks, system/instruction fragments, code debris, CSS leaks, etc.
// ---------------------------------------------------------------------------

/** Matches blocks that look like duplicated conversation metadata envelopes.
 *  Requires the first object to contain a `"schema"` key (the OpenClaw metadata marker)
 *  to avoid stripping legitimate adjacent JSON records in documentation. */
const CONTAM_ENVELOPE_RE =
  /\{\s*"schema"[^}]*\}(?:\s*\{\s*"(?:message_id|sender_id|label|name|username)"[^}]*\})+/gs;

/** Matches CSS/HTML-style debris (font-family declarations, color definitions, etc.). */
const CONTAM_CSS_RE = /(?:^|\n)\s*(?:[a-z-]+\s*:\s*[^;]+;\s*){3,}(?:\n|$)/gm;

/** Matches empty backtick fence pairs with no content (```  ```).
 *  Does NOT match inline backtick spans with content (e.g. ```json```) */
const CONTAM_FENCE_RE = /```\s*```/g;

/** Matches lines that are purely code-like debris (e.g. `.copyOf(randID));`).
 *  Only matches dot-prefix method chains — does not match closing braces
 *  or word.word() patterns to avoid stripping valid code examples. */
const CONTAM_CODE_DEBRIS_RE = /(?:^|\n)\s*\.\w+\([^)]*\)\)?;?/gm;

/** Matches copyright / powered-by / notification-settings footers that leaked. */
const CONTAM_FOOTER_RE =
  /(?:^|\n)(?:Copyright ©|Powered by|Manage your notification settings).*$/gim;

function isInsideCodeAt(offset: number, length: number, text: string): boolean {
  const codeRegions = findCodeRegions(text);
  for (const region of codeRegions) {
    if (offset < region.end && offset + length > region.start) {
      return true;
    }
  }
  return false;
}

function stripStructuralContamination(text: string): string {
  if (!text || text.length < 50) {
    return text;
  }

  // 1. Strip duplicated metadata JSON envelopes
  let result = text.replace(CONTAM_ENVELOPE_RE, (match, offset) => {
    if (isInsideCodeAt(offset, match.length, text)) {
      return match;
    }
    return "";
  });

  // 2. Strip CSS/HTML debris blocks
  result = result.replace(CONTAM_CSS_RE, (match, offset) => {
    if (isInsideCodeAt(offset, match.length, result)) {
      return match;
    }
    return "";
  });

  // 3. Strip empty/repeated fence markers
  result = result.replace(CONTAM_FENCE_RE, (match, offset) => {
    if (isInsideCodeAt(offset, match.length, result)) return match;
    return "";
  });

  // 4. Strip leaked code debris lines
  result = result.replace(CONTAM_CODE_DEBRIS_RE, (match, offset) => {
    if (isInsideCodeAt(offset, match.length, result)) {
      return match;
    }
    return "";
  });

  // 5. Strip leaked footer lines (copyright, powered-by, etc.)
  result = result.replace(CONTAM_FOOTER_RE, (match, offset) => {
    if (isInsideCodeAt(offset, match.length, result)) {
      return match;
    }
    return "";
  });

  // 6. Collapse excessive blank lines left behind
  result = result.replace(/\n{3,}/g, "\n\n");

  return result.trim();
}

export function stripAssistantInternalScaffolding(text: string): string {
  const withoutReasoning = stripReasoningTagsFromText(text, { mode: "preserve", trim: "start" });
  const withoutMemories = stripRelevantMemoriesTags(withoutReasoning);
  const withoutPreamble = stripLeakedReasoningPreamble(withoutMemories);
  const withoutContamination = stripStructuralContamination(withoutPreamble);
  return withoutContamination;
}

// Expose for testing
export { stripStructuralContamination };
