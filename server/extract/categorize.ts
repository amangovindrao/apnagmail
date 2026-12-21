export type Category = 'primary' | 'work' | 'finance' | 'updates' | 'promotions' | 'social' | 'otp';

/** Rule-based smart categories. Users can also create labels manually. */
export function categorizeEmail(input: {
  subject: string;
  text: string;
  fromEmail: string;
  listUnsubscribe?: boolean;
  otp?: string | null;
}): Category {
  const from = (input.fromEmail || '').toLowerCase();
  const subject = (input.subject || '').toLowerCase();
  const text = (input.text || '').slice(0, 1500).toLowerCase();

  if (input.otp) return 'otp';

  const socialDomains = /(facebook|twitter|x\.com|linkedin|instagram|pinterest|tiktok|reddit|youtube|discord|quora|snapchat|threads)/;
  if (socialDomains.test(from)) return 'social';

  const financeDomains = /(bank|paypal|razorpay|stripe|paytm|phonepe|gst|invoice|billing|finance|tax|axis|hdfc|icici|sbi|kotak|amex|visa|mastercard)/;
  if (financeDomains.test(from) || /\b(invoice|payment|receipt|statement|transaction|refund|tax|billing|payout|order confirmation)\b/.test(subject)) {
    return 'finance';
  }

  if (
    input.listUnsubscribe ||
    /\b(unsubscribe|sale|offer|discount|coupon|deal|promo|newsletter|webinar|limited time|% off|free trial|buy now|shop now)\b/.test(subject) ||
    /\b(unsubscribe|view (?:this|in) (?:email|browser)|special offer|shop now|limited time offer)\b/.test(text)
  ) {
    return 'promotions';
  }

  if (
    /^(no-?reply|noreply|notifications?|alerts?|updates?|mailer-daemon|postmaster|system|news|info@(?:github|google|apple|microsoft|amazon|slack|notion|vercel|cloudflare|hostinger))/.test(from) ||
    /\b(verification|verify your|security alert|password|otp|signed in|new login|account update|receipt|shipped|delivered|order|status|report is ready|reminder|notification)\b/.test(subject)
  ) {
    // Hostinger and other transactional mail is "updates" unless it is an OTP (handled above).
    return 'updates';
  }

  if (
    /\b(project|client|invoice|quotation|proposal|contract|deadline|report|meeting|team|review|requirement|deliverable|milestone|feedback|agreement|sprint|ticket)\b/.test(subject) ||
    /\b(regards|dear team|dear sir|please find attached|as discussed|per our conversation|looking forward to work)\b/.test(text)
  ) {
    return 'work';
  }

  return 'primary';
}
