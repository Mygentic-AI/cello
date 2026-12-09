// Safe formatting for human-operator terminal confirmation prompts.
// Strips ANSI escape sequences and control characters, and slices at the daemon's
// own trailing separator so untrusted text cannot spoof or truncate the preview.

export function hasControlCharacters(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const cp = text.charCodeAt(i);
    if ((cp >= 0x00 && cp <= 0x08) || (cp >= 0x0b && cp <= 0x1f) || (cp >= 0x7f && cp <= 0x9f)) {
      return true;
    }
  }
  return false;
}

export function sanitizeTerminalText(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const cp = text.charCodeAt(i);
    if (cp === 0x1b) {
      const next = text.charCodeAt(i + 1);
      if (next === 0x5b) {
        // CSI: ESC [ [0x30-0x3f]* [0x20-0x2f]* [0x40-0x7e]
        i += 2;
        while (i < text.length && text.charCodeAt(i) >= 0x30 && text.charCodeAt(i) <= 0x3f) i++;
        while (i < text.length && text.charCodeAt(i) >= 0x20 && text.charCodeAt(i) <= 0x2f) i++;
        if (i < text.length && text.charCodeAt(i) >= 0x40 && text.charCodeAt(i) <= 0x7e) i++;
        continue;
      }
      if (next === 0x5d) {
        // OSC: ESC ] ... (BEL | ESC \)
        i += 2;
        while (i < text.length) {
          const c = text.charCodeAt(i);
          if (c === 0x07) { i++; break; }
          if (c === 0x1b && text.charCodeAt(i + 1) === 0x5c) { i += 2; break; }
          i++;
        }
        continue;
      }
      i += next >= 0x20 && next <= 0x7e ? 2 : 1;
      continue;
    }
    if (
      (cp >= 0x00 && cp <= 0x08)
      || (cp >= 0x0b && cp <= 0x1f)
      || (cp >= 0x7f && cp <= 0x9f)
      || (cp >= 0x202a && cp <= 0x202e)
      || (cp >= 0x2066 && cp <= 0x2069)
    ) {
      i++;
      continue;
    }
    out += text[i];
    i++;
  }
  return out;
}

const PREVIEW_MARKER = " Nothing changed.";

export function formatConfirmPreview(refusal: string): string {
  const cut = refusal.lastIndexOf(PREVIEW_MARKER);
  const raw = cut >= 0 ? refusal.slice(0, cut) : refusal;
  return sanitizeTerminalText(raw);
}
