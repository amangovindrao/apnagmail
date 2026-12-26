export interface User {
  id: number;
  email: string;
  name: string;
  timezone: string;
  createdAt: string;
}

export interface Settings {
  theme: 'light' | 'dark' | 'system';
  viewMode: 'list' | 'grid';
  pageSize: number;
  signatureHtml: string;
  otpPreviews: boolean;
  otpInNotifications: boolean;
  notifyNewMail: boolean;
  notifyImportant: boolean;
  notifyOtp: boolean;
  notifyMeetings: boolean;
  notifyTasks: boolean;
  notifyFailures: boolean;
  undoSeconds: number;
  [key: string]: any;
}

export interface Account {
  id: number;
  email: string;
  displayName: string;
  provider: string;
  imapHost: string;
  imapPort: number;
  imapSecure: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpStarttls: boolean;
  signatureHtml: string;
  color: string;
  status: string;
  statusMessage: string;
  lastSyncAt: string | null;
  domainId?: number | null;
  domain?: string;
  notifyPrefs?: Record<string, boolean>;
  createdAt: string;
}

export interface DomainMailbox {
  id: number;
  email: string;
  displayName: string;
  provider: string;
  color: string;
  status: string;
  statusMessage: string;
  lastSyncAt: string | null;
}

export interface DomainItem {
  id: number;
  domain: string;
  displayName: string;
  verificationToken: string;
  verificationStatus: 'unverified' | 'pending' | 'verified' | 'failed';
  verificationMethod: string;
  verificationError: string;
  verifiedAt: string | null;
  lastCheckedAt: string | null;
  mxHostinger: boolean;
  createdAt: string;
  updatedAt: string;
  mailboxCount: number;
  mailboxes: DomainMailbox[];
  txtRecord: {
    host: string;
    fullHost: string;
    altHost: string;
    type: string;
    value: string;
  };
}

export interface FolderInfo {
  accountId: number;
  path: string;
  name: string;
  specialUse: string;
  unread: number;
  total: number;
  sortOrder: number;
}

export interface Label {
  id: number;
  name: string;
  color: string;
  count?: number;
}

export interface Summary {
  counts: {
    inboxUnread: number;
    inboxTotal: number;
    starred: number;
    snoozed: number;
    important: number;
    spam: number;
    trash: number;
    allMail: number;
    drafts: number;
    scheduled: number;
    otpUnread: number;
    tasksOpen: number;
    tasksSuggested: number;
    meetingsSuggested: number;
    meetingsUpcoming: number;
    notificationsUnread: number;
    contacts: number;
    followUpsDue?: number;
  };
  vipEmails?: string[];
  mutedEmails?: string[];
  accounts: Account[];
  folders: FolderInfo[];
  labels: Label[];
  serverTime: string;
}

export interface Address {
  name: string;
  email: string;
}

export interface ListLabel {
  id: number;
  name: string;
  color: string;
}

export interface MailItem {
  id: number;
  account_id: number;
  folder_path: string;
  uid: number;
  thread_id: string;
  subject: string;
  from_name: string;
  from_email: string;
  to_json: string;
  cc_json: string;
  date: string;
  snippet: string;
  has_attachments: number;
  size: number;
  is_read: number;
  is_starred: number;
  is_important: number;
  is_draft: number;
  is_archived: number;
  is_answered: number;
  body_loaded: number;
  category: string;
  snoozed_until: string | null;
  otp_code: string | null;
  account_email: string;
  account_color: string;
  account_name: string;
  folder_special: string;
  folder_name: string;
  labels: ListLabel[];
  thread_count: number;
  thread_unread: number;
  thread_starred: number;
  thread_important: number;
  insights?: { tasks: number; meetings: number };
}

export interface MailListResponse {
  messages: MailItem[];
  total: number;
  page: number;
  limit: number;
  hasMore: boolean;
  view: string;
}

export interface Attachment {
  id: number;
  filename: string;
  content_type: string;
  size: number;
  is_inline: number;
}

export interface EmailSummary {
  tldr: string;
  bullets: string[];
  tone: 'action' | 'meeting' | 'otp' | 'finance' | 'update' | 'promo' | 'info';
  readingTime: string;
  source: 'ai' | 'local';
  generatedAt: string;
}

export interface ThreadMessage {
  id: number;
  account_id: number;
  folder_path: string;
  uid: number;
  message_id: string;
  thread_id: string;
  subject: string;
  from_name: string;
  from_email: string;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  reply_to: string;
  in_reply_to: string;
  references: string[];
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
  body_loaded: number;
  category: string;
  snoozed_until: string | null;
  otp_code: string | null;
  list_unsubscribe: number;
  account_email: string;
  account_color: string;
  attachments: Attachment[];
  labels: number[];
  folder_special?: string;
  summary?: EmailSummary | null;
  trackersBlocked?: number;
  trustWarning?: string | null;
}

export interface ThreadResponse {
  threadId: string;
  accountId: number;
  messages: ThreadMessage[];
}

export interface LocalDraft {
  id: number;
  accountId: number;
  mode: 'new' | 'reply' | 'reply_all' | 'forward';
  messageId: number | null;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  subject: string;
  bodyHtml: string;
  attachments: { filename: string; contentType: string; size: number; content: string }[];
  updatedAt: string;
}

export interface AppNotification {
  id: number;
  type: string;
  title: string;
  body: string;
  link: string;
  is_read: number;
  created_at: string;
}

export interface OtpItem {
  id: number;
  otp_code: string;
  subject: string;
  from_name: string;
  from_email: string;
  date: string;
  is_read: number;
  account_id: number;
  folder_path: string;
  account_email: string;
}

export interface TaskItem {
  id: number;
  accountId: number | null;
  messageId: number | null;
  title: string;
  description: string;
  deadline: string | null;
  remindAt?: string | null;
  priority: 'high' | 'normal' | 'low';
  status: 'suggested' | 'confirmed' | 'done' | 'dismissed';
  source: string;
  createdAt: string;
  email: { id: number; subject: string; fromName: string; fromEmail: string; date: string; snippet: string; accountEmail: string } | null;
}

export interface MeetingItem {
  id: number;
  accountId: number | null;
  messageId: number | null;
  title: string;
  startsAt: string | null;
  timeKnown: boolean;
  timezone: string;
  location: string;
  link: string;
  participants: string[];
  purpose: string;
  status: 'suggested' | 'confirmed' | 'dismissed';
  source: string;
  displayTime: string;
  email: { id: number; subject: string; fromName: string; fromEmail: string; date: string; snippet: string; accountEmail: string } | null;
}

export interface ContactItem {
  id: number;
  email: string;
  name: string;
  organization: string;
  notes: string;
  lastContactedAt: string | null;
  messageCount: number;
  createdAt: string;
}

export interface ViewState {
  name: string;
  param?: string;
  title?: string;
}

export interface SearchState {
  q: string;
  from: string;
  to: string;
  subject: string;
  keyword: string;
  dateFrom: string;
  dateTo: string;
  hasAttachment: boolean;
  unread: '' | '1' | '0';
  important: boolean;
  starred: boolean;
  labelId: string;
  category: string;
  sort?: 'newest' | 'oldest' | 'unread' | 'sender' | 'largest';
}

export const EMPTY_SEARCH: SearchState = {
  q: '', from: '', to: '', subject: '', keyword: '', dateFrom: '', dateTo: '',
  hasAttachment: false, unread: '', important: false, starred: false, labelId: '', category: '', sort: 'newest',
};

export interface ScheduledItem {
  id: number;
  accountId: number;
  accountEmail: string;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  subject: string;
  bodyHtml: string;
  sendAt: string;
  status: string;
  error: string;
  createdAt: string;
  sentAt: string | null;
}
