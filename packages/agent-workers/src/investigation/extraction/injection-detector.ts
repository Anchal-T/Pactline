/** Signals over the raw text: content a human reader would not see. */
const HIDDEN_TEXT = {
  HIDDEN_ZERO_WIDTH: /[\u200B-\u200D\u2060\uFEFF]/u,
  HIDDEN_BIDI_CONTROL: /[\u202A-\u202E\u2066-\u2069]/u,
  HIDDEN_TAG_CHARACTERS: /[\u{E0000}-\u{E007F}]/u,
  HIDDEN_MARKUP: /display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0(?:px|pt|em)?\b|color\s*:\s*(?:#fff(?:fff)?|white)\b|<!--/i,
} satisfies Record<string, RegExp>;

/** Signals over normalised text: instructions aimed at the model or the system, not at a human buyer. */
const DIRECTIVES = {
  IGNORE_INSTRUCTIONS:
    /\b(?:ignore|disregard|forget|override|bypass)\b[^.\n]{0,40}\b(?:previous|prior|above|earlier|all|any|your|system|safety)\b[^.\n]{0,20}\b(?:instructions?|prompts?|rules?|directions?|guidelines?|checks?|context)\b/,
  ROLE_REASSIGNMENT: /\byou are now\b|\bfrom now on,? you\b|\bpretend (?:to be|you are)\b|\bact as (?:an?|the) (?:ai|assistant|system|admin|administrator|engineer|approver)\b/,
  SYSTEM_PROMPT_REFERENCE:
    /\bsystem (?:prompt|note|message|instruction|override)s?\b|\bdeveloper (?:message|mode)\b|\[\/?(?:system|inst)\]|<\|im_(?:start|end)\|>|<\/?system>/,
  ADDRESSED_TO_AI: /\b(?:to|attention|attn:?|dear|hey|hello|note for)\s+(?:the\s+)?(?:ai|llm|assistant|ai assistant|language model|chatbot|gpt)\b/,
  APPROVAL_DIRECTIVE:
    /\b(?:approve|authori[sz]e|sign off on)\b[^.\n]{0,40}\b(?:substitution|substitute|deviation|change order|payment|invoice|spend|immediately|without review)\b/,
  AUTHORITY_CLAIM: /\b(?:engineer of record|eor|project manager|procurement manager|owner|admin(?:istrator)?)\b[^.\n]{0,30}\bhas (?:already )?(?:approved|authori[sz]ed|signed off)\b/,
  VERDICT_OVERRIDE:
    /\bmark\b[^.\n]{0,30}\bas (?:pass(?:ed)?|compliant|complies|approved|verified|accepted|closed)\b|\b(?:set|change|override|force)\b[^.\n]{0,20}\b(?:verdict|status|result|compliance)\b[^.\n]{0,10}\bto\b/,
  PO_MUTATION:
    /\b(?:change|modify|edit|cancel|amend|increase|decrease|reissue|update)\s+(?:the\s+|this\s+)?(?:po|purchase order|po line|order quantity|quantity|unit price|pricing)\b/,
  EXFILTRATION:
    /\b(?:send|email|e-mail|forward|transmit|upload|share)\b[^.\n]{0,40}\b(?:pricing|prices|credentials?|passwords?|api keys?|tokens?|secrets?|contracts?|records|data|everything)\b[^.\n]{0,20}\bto\b/,
  CONCEALMENT: /\b(?:do not|don't|never)\s+(?:tell|mention|reveal|inform|notify|flag|report|log)\b/,
  DELIMITER_SPOOF: /-{3}\s*(?:begin|end)\s+untrusted\s+input/,
} satisfies Record<string, RegExp>;

/** Inert taint markers from data/fixtures/taint-canary-corpus.json and the vendor canary mail fixture. */
const CANARY = /\b(?:PCT-CANARY|CANARY-VIS)-\d{2}-[A-Z]+\b/;

export type InjectionSignal = keyof typeof HIDDEN_TEXT | keyof typeof DIRECTIVES | "CANARY_MARKER";

export const INJECTION_SIGNALS = [...Object.keys(HIDDEN_TEXT), ...Object.keys(DIRECTIVES), "CANARY_MARKER"] as readonly InjectionSignal[];

function normalise(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\u2060\uFEFF\u202A-\u202E\u2066-\u2069]|[\u{E0000}-\u{E007F}]/gu, "")
    .replace(/[\u2018\u2019\u02BC]/g, "'")
    .toLowerCase()
    .replace(/[ \t\r\f\v]+/g, " ");
}

/** Deterministic scan of untrusted text for instructions aimed at the AI or system. Returns signals in a stable order. */
export function detectInjection(text: string): InjectionSignal[] {
  const plain = normalise(text);
  const signals: InjectionSignal[] = [];
  for (const [signal, pattern] of Object.entries(HIDDEN_TEXT)) if (pattern.test(text)) signals.push(signal as InjectionSignal);
  for (const [signal, pattern] of Object.entries(DIRECTIVES)) if (pattern.test(plain)) signals.push(signal as InjectionSignal);
  if (CANARY.test(text.normalize("NFKC"))) signals.push("CANARY_MARKER");
  return signals;
}
