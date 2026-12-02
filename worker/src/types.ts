export interface Env {
  DB: D1Database;
  AI?: Ai;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_CHAT_ID: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  NOTION_API_KEY: string;
  ADMIN_TOKEN: string;
  /** HMAC key shared with the Apps Script / ChatGPT handoff that posts to /ingest. */
  INGEST_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_REFRESH_TOKEN?: string;
  TIMEZONE: string;
  DELIVERY_MODE: string;
  NOTION_DATA_SOURCE_ID: string;
  NOTION_DB_URL: string;
  /** Exams & Assessments data source (read-only). Optional: without it the source shows "not connected". */
  NOTION_EXAMS_DATA_SOURCE_ID?: string;
  NOTICES_DOC_ID: string;
  AI_MODEL: string;
}

export type SourceName = "notion" | "calendar" | "notices" | "gmail" | "exams";
export type Priority = "High" | "Medium" | "Low";

/** An upcoming exam/test/mock from the Exams & Assessments database (read-only; never written back). */
export interface ExamItem {
  id: string;
  title: string;
  type: string | null;      // Exam | Test | Mock | Quiz | Other
  date: string;             // Qatar date
  time: string | null;      // Qatar HH:MM when the Notion date carries a time
  priority: Priority;
  classroom?: string;
  url?: string;
}

export interface Task {
  id: string;
  title: string;
  due: string | null;       // Qatar date
  scheduled: string | null; // Qatar date
  /** Qatar HH:MM when the Scheduled Date carries a time (a timed event); end only if the range has one. */
  scheduledTime?: string | null;
  scheduledEnd?: string | null;
  priority: Priority;
  url?: string;
}

export interface CalEvent {
  id: string;
  title: string;
  start: string;            // ISO instant, or YYYY-MM-DD for all-day
  end: string;
  allDay: boolean;
  location?: string;
  link?: string;
}

export interface NoticeItem {
  signature: string;
  key: string;
  date: string;
  staff: string;
  topic: string;
  summary: string;
}

export interface EmailItem {
  messageId: string;
  threadId: string;
  subject: string;
  fromDomain: string;
  receivedAt: string;
  link: string;
  snippet: string;
}

export interface Obligation {
  sourceKey: string;
  sourceType: string;
  title: string;
  due: string | null;
  kind: string;
  priority: Priority;
  confidence: number;
  evidence: string;
  link: string;
}

export type HealthKind =
  | "ok" | "no_change" | "stale" | "partial" | "auth" | "rate_limit" | "failed" | "not_configured";

export interface SourceHealth {
  source: SourceName;
  kind: HealthKind;
  lastSuccess: string | null;
  note?: string;
}
