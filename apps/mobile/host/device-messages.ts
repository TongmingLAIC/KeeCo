/** Only unmodified service addresses qualify. A country code or punctuation can change the sender. */
export function serviceAddress(number: unknown): boolean {
  return (
    typeof number === 'string' &&
    /^(?:106[589][0-9]{4,16}|10000|10010|10086|12306|955[0-9]{2})$/u.test(number)
  );
}

/** A code and its label can occur in different fields. Keep only metadata for a suspected
 * challenge; digit substitution alone cannot safely cover split or alphanumeric codes. */
export function withoutVerificationCode<T extends object>(record: T): T {
  const fields = Object.entries(record).filter(
    (entry): entry is [string, string] =>
      ['subject', 'body', 'title', 'text'].includes(entry[0]) && typeof entry[1] === 'string'
  );
  const content = fields
    .map(([, value]) => value)
    .join('\n')
    .normalize('NFKC')
    .replace(/[\u200b-\u200f\u2060\ufeff]/gu, '');
  const challenge =
    /验证码|驗證碼|校验码|校驗碼|动态码|動態碼|动态密码|動態密碼|一次性密[码碼]|口令|認證碼|认证码|verification|passcode|one[- ]time|(?<![a-z])otp(?![a-z])|\bcode\b|認証コード|인증번호|c[oó]digo|رمز التحقق/iu;
  if (
    !('redacted' in record && record.redacted === true) &&
    !challenge.test(content.replace(/\s+/gu, ' ')) &&
    !challenge.test(content.replace(/\s+/gu, '')) &&
    !fields.some(([, value]) => /^\s*(?:\p{Nd}[ -]?){4,8}\s*$/u.test(value))
  )
    return record;
  return {
    ...record,
    ...Object.fromEntries(fields.map(([key, value]) => [key, value ? '••••' : ''])),
    redacted: true
  };
}
