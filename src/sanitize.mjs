// Text cleaning, noise filtering, secret redaction, and snippet helpers.

const WRAPPER_TAG_EXTRACTORS = [
  /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i,
  /<user_query>\s*([\s\S]*?)\s*<\/user_query>/i,
  /<user_input\b[^>]*>\s*([\s\S]*?)\s*<\/user_input>/i,
];

const STRIP_BLOCK_PATTERNS = [
  /<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi,
  /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi,
  /<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi,
  /<user_info>[\s\S]*?<\/user_info>/gi,
  /<environment_context>[\s\S]*?<\/environment_context>/gi,
  /<app-context>[\s\S]*?<\/app-context>/gi,
  /<project_context>[\s\S]*?<\/project_context>/gi,
  /<connector-status>[\s\S]*?<\/connector-status>/gi,
  /<wecom_[^>]*>[\s\S]*?<\/wecom_[^>]*>/gi,
];

const SYSTEM_INJECTED_USER_PREFIXES = [
  /^Current runtime context\./i,
  /^Time sampled while preparing/i,
  /^The following is the Codex agent history/i,
  /^This session is being continued from a previous conversation/i,
  /^<cb_summary>/i,
  /^<conversation_history_summary>/i,
  /^<local-command/i,
  /^<command-name>/i,
  /^<create-pr-command>/i,
  /^Continue from where you left off/i,
  /^\[Request interrupted/i,
  /^Request interrupted by user/i,
  /^Please continue with the conversation based on the summarized context/i,
];

const SECRET_PATTERNS = [
  // OpenAI / Anthropic / generic sk- keys
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, 'sk-***REDACTED***'],
  // Google API keys
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, 'AIza***REDACTED***'],
  // GitHub tokens
  [/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '$1_***REDACTED***'],
  // Proxy URLs with credentials (socks5 / http / vless / vmess / trojan / hy2)
  [/\b(socks5h?|https?):\/\/[^\s:@"'`]+:[^\s@"'`]+@[^\s"'`]+/gi, '$1://***REDACTED***'],
  [/\b(vless|vmess|trojan|hysteria2|hy2|tuic|ss):\/\/[^\s"'`<>]+/gi, '$1://***REDACTED***'],
  // Bearer tokens
  [/\b(Bearer\s+)[A-Za-z0-9._-]{24,}\b/gi, '$1***REDACTED***'],
];

export function flattenContent(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (typeof item === 'string') {
        parts.push(item);
      } else if (item && typeof item === 'object') {
        const t = item.type || '';
        if (t === 'text' || t === 'input_text' || t === 'output_text' || (!t && typeof item.text === 'string')) {
          if (typeof item.text === 'string' && item.text.trim()) {
            parts.push(item.text);
          }
        }
      }
    }
    return parts.join('\n');
  }
  if (typeof content === 'object' && typeof content.text === 'string') {
    return content.text;
  }
  return '';
}

export function stripBinaryNoise(text) {
  if (!text) return '';
  let out = text.replace(/data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]+/g, '[image]');
  // Remove long opaque base64 / encrypted blobs (>= 140 contiguous non-space base64 chars with no CJK)
  out = out.replace(/[A-Za-z0-9+/=_-]{140,}/g, (m) => {
    // Keep normal URLs or paths that contain slashes/dots meaningfully? URLs rarely lack ':' or '.'
    if (m.includes('http://') || m.includes('https://')) return m;
    return '[blob]';
  });
  return out;
}

export function cleanMessageText(rawText, role = 'user') {
  if (!rawText || typeof rawText !== 'string') return '';
  let text = rawText.replace(/\r\n/g, '\n');

  if (role === 'user') {
    // Prefer extracting inner user request if wrapped
    for (const re of WRAPPER_TAG_EXTRACTORS) {
      const m = re.exec(text);
      if (m && m[1]) {
        text = m[1];
        break;
      }
    }
  }

  for (const re of STRIP_BLOCK_PATTERNS) {
    text = text.replace(re, '');
  }

  text = stripBinaryNoise(text).trim();
  if (!text) return '';

  if (role === 'user') {
    for (const re of SYSTEM_INJECTED_USER_PREFIXES) {
      if (re.test(text)) return '';
    }
  }

  // Cap single message size to prevent huge pasted files from bloating index
  if (text.length > 16000) {
    text = text.slice(0, 16000) + '\n…[已截断]';
  }
  return text;
}

export function redactSecrets(text) {
  if (!text) return '';
  let out = text;
  for (const [re, rep] of SECRET_PATTERNS) {
    out = out.replace(re, rep);
  }
  return out;
}

export function makeTitle(candidate, fallbackMessages = []) {
  const clean = (s) =>
    redactSecrets(String(s || ''))
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);

  const c = clean(candidate);
  if (c) return c;
  for (const m of fallbackMessages) {
    if (m.role === 'user' && m.text) {
      const t = clean(m.text);
      if (t) return t;
    }
  }
  return '(无标题会话)';
}

export function normalizeTimestamp(val, fallbackMs = 0) {
  if (typeof val === 'number' && Number.isFinite(val)) {
    if (val <= 0) return fallbackMs;
    // Seconds vs milliseconds
    return val < 1e12 ? Math.round(val * 1000) : Math.round(val);
  }
  if (typeof val === 'string' && val.trim()) {
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) {
      return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
    }
    const parsed = Date.parse(val);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return fallbackMs;
}
