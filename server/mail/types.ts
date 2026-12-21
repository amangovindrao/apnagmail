export interface AccountRow {
  id: number;
  user_id: number;
  email: string;
  display_name: string;
  provider: string;
  imap_host: string;
  imap_port: number;
  imap_secure: number;
  smtp_host: string;
  smtp_port: number;
  smtp_secure: number;
  smtp_starttls: number;
  username: string;
  password_enc: string;
  signature_html: string;
  color: string;
  status: string;
  status_message: string;
  last_sync_at: string | null;
  last_imap_sync_at: string | null;
  domain_id?: number | null;
  notify_prefs_json?: string;
  created_at: string;
}

export interface FolderRow {
  id: number;
  account_id: number;
  path: string;
  name: string;
  special_use: string;
  delimiter: string;
  uidvalidity: number;
  uidnext: number;
  last_uid: number;
  total_count: number;
  unread_count: number;
  selectable: number;
  sort_order: number;
}

export interface MessageRow {
  id: number;
  account_id: number;
  folder_path: string;
  uid: number;
  message_id: string;
  thread_id: string;
  subject: string;
  from_name: string;
  from_email: string;
  to_json: string;
  cc_json: string;
  bcc_json: string;
  reply_to: string;
  in_reply_to: string;
  references_json: string;
  date: string;
  snippet: string;
  body_text: string | null;
  body_html: string | null;
  has_attachments: number;
  size: number;
  is_read: number;
  is_starred: number;
  is_important: number;
  is_draft: number;
  is_archived: number;
  is_answered: number;
  is_forwarded: number;
  body_loaded: number;
  category: string;
  snoozed_until: string | null;
  otp_code: string | null;
  list_unsubscribe: number;
  created_at: string;
  updated_at: string;
}

export interface MailAddress {
  name: string;
  email: string;
}

export interface DraftInput {
  to: MailAddress[];
  cc: MailAddress[];
  bcc: MailAddress[];
  subject: string;
  html: string;
  text?: string;
  attachments?: { filename: string; contentType: string; content: string; contentId?: string }[];
  inReplyTo?: string;
  references?: string[];
  signatureHtml?: string;
  fromName?: string;
}

export interface SendResult {
  messageId: string;
  raw: Buffer;
  envelope: { from: string; to: string[] };
  accepted: string[];
  rejected: string[];
  response: string;
}
