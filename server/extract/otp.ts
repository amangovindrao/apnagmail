/**
 * OTP detection. Scans subject + plain text for verification codes.
 * It needs an explicit OTP/verification keyword near the code to avoid false positives.
 */

const KEYWORD = String.raw`(?:otp|o\.t\.p|one[\s-]?time\s+(?:password|code|pin)|verification\s+code|verify\s+code|verification\s+pin|security\s+code|login\s+code|log[\s-]?in\s+code|sign[\s-]?in\s+code|confirmation\s+code|authentication\s+code|auth\s+code|access\s+code|passcode|pass\s+code|2fa\s+code|mfa\s+code|sms\s+code|secret\s+code|activation\s+code|reset\s+code)`;

const CODE = String.raw`([A-Z0-9]{4,8})`;

const PATTERNS: { re: RegExp; group: number; strong: boolean }[] = [
  // "verification code: 123456", "OTP is 482913", "your code - AB12CD"
  { re: new RegExp(`${KEYWORD}[\\s:：#-]{0,10}(?:is\\s+)?[\\s:：#-]{0,10}${CODE}`, 'gi'), group: 1, strong: true },
  // "123456 is your verification code"
  { re: new RegExp(`\\b${CODE}\\b\\s*(?:is\\s+)?(?:your|the)\\s+(?:[a-z-]+\\s+){0,3}${KEYWORD}`, 'gi'), group: 1, strong: true },
  // "382842 is your Instagram code" / "482913 is your Google login code"
  { re: /\b([0-9]{4,8})\b\s+is\s+(?:your|the)\s+(?:[a-z0-9'.-]+\s+){0,3}code\b/gi, group: 1, strong: true },
  // "Use 123456 to verify your email" / "Enter code 123456"
  { re: new RegExp(`\\b(?:use|enter|type|submit|input)\\s+(?:the\\s+)?(?:code\\s+)?${CODE}\\b`, 'gi'), group: 1, strong: true },
  // "code: 123456" (weaker)
  { re: new RegExp(`\\b(?:code|pin)\\s*[:#-]\\s*${CODE}\\b`, 'gi'), group: 1, strong: false },
];

function isPlausible(code: string, strong: boolean): boolean {
  if (!code) return false;
  if (code.length < 4 || code.length > 8) return false;
  if (!/[0-9]/.test(code)) return false; // every real OTP has at least one digit
  if (/^(19|20)\d{2}$/.test(code) && code.length === 4) return false; // a year
  if (/^0+$/.test(code)) return false;
  if (!strong) {
    // Weak context needs a numeric 4-8 digit code, or mixed letters+digits of length >= 6.
    if (/^\d{4,8}$/.test(code)) return true;
    return code.length >= 6 && /[A-Z]/.test(code);
  }
  return /^[A-Z0-9]{4,8}$/.test(code);
}

export function detectOtp(subject: string, text: string): string | null {
  const haystackTop = subject || '';
  for (const p of PATTERNS) {
    p.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = p.re.exec(haystackTop)) !== null) {
      const code = (m[p.group] || '').toUpperCase();
      if (isPlausible(code, p.strong)) return code;
    }
  }
  const textSample = (text || '').slice(0, 6000);
  for (const p of PATTERNS) {
    p.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = p.re.exec(textSample)) !== null) {
      const code = (m[p.group] || '').toUpperCase();
      if (isPlausible(code, p.strong)) return code;
    }
  }
  return null;
}
