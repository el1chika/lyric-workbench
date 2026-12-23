export type SectionKind = 'verse' | 'prechorus' | 'chorus' | 'bridge' | 'outro' | 'other';

export type VocalMark = 'breath' | 'break' | 'sustain' | 'emphasis' | 'whisper';

export type CommentCategory = 'vocal' | 'word' | 'rhythm' | 'mix' | 'assign' | 'other';

export type CommentStatus = 'open' | 'modified' | 'resolved';

export type UserRole = 'super_admin' | 'group_admin' | 'reviewer' | 'member';

export type SongLanguage = 'ja' | 'zh' | 'en';

export interface MemberBinding {
  groupId: string;
  memberId: string;
}

export interface AuthUser {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  groupIds: string[];
  memberBindings?: MemberBinding[];
  canAssignLyrics?: boolean;
  disabled?: boolean;
  createdAt: string;
  updatedAt: string;
}

export type AssignHistoryKind = 'auto' | 'manual' | 'restore' | 'baseline';

export interface AssignHistorySnapshot {
  id: string;
  songId: string;
  assignVersionId: string;
  assignVersionName: string;
  kind: AssignHistoryKind;
  label?: string;
  summary?: string;
  authorName: string;
  authorUserId?: string;
  authorRole?: UserRole;
  assignments: Record<string, string[]>;
  tokenSurfaces?: Record<string, string>;
  restoredFromId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AudioTrack {
  id: string;
  label: string;
  filename: string;
  bitrateKbps: number;
  sampleRate?: number;
  channels?: number;
  durationSec?: number;
  sizeBytes: number;
  isDefault?: boolean;
  uploadedAt: string;
}

export interface AssignVersion {
  id: string;
  name: string;
  assignments: Record<string, string[]>;
  marks: Record<string, VocalMark[]>;
  createdAt: string;
  updatedAt: string;
}

export interface Member {
  id: string;
  name: string;
  color: string;
  shortName?: string;
}

export interface LLMSettings {
  endpoint: string;
  apiKey: string;
  hasApiKey?: boolean;
  hasStoredKey?: boolean;
  storedEndpointMatches?: boolean;
  hasGlobalFallback?: boolean;
  clearApiKey?: boolean;
  model: string;
}

export interface GroupPreset {
  id: string;
  name: string;
  description?: string;
  members: Member[];
  llm?: Omit<LLMSettings, 'apiKey'>;
  createdAt: string;
}

export interface Token {
  id: string;
  surface: string;
  reading?: string;       // hiragana reading for kanji/words
  romaji?: string;        // optional manual override
  hasKanji?: boolean;
  marks?: VocalMark[];    // lightweight vocal annotations attached after/on token
  assign?: string[];      // member IDs, or ['ALL'] for unison
  breakAfter?: boolean;   // visual phrase break / breath separator
}

export interface LyricLine {
  id: string;
  code: string;           // e.g. L01
  tokens: Token[];
  translation?: string;   // optional Chinese translation
  timestamp?: number;     // seconds in demo audio
  gapBefore?: boolean;    // extra spacing before phrase
  isEnglish?: boolean;
  lineBreakAfter?: number[]; // token indices after which to insert soft <br> in A3 view
}

export interface LyricSection {
  id: string;
  code: string;           // e.g. 1A, 1B, 1C, 2A, 2B, 2C, D, 3C
  label: string;          // e.g. Verse 1, Chorus 1
  kind: SectionKind;
  column?: 1 | 2 | 3;     // A3 landscape column placement
  lines: LyricLine[];
}

export interface ReviewComment {
  id: string;
  lineId: string;         // 'GLOBAL' or line.id
  tokenIds?: string[];
  quote?: string;
  category: CommentCategory;
  status: CommentStatus;
  suggestion?: string;
  body: string;
  timestamp?: number;     // seconds in demo audio
  author?: string;
  authorUserId?: string;
  targetMemberIds?: string[];
  assignVersionId?: string;
  createdAt: string;
  updatedAt?: string;
}

export interface CustomDictEntry {
  surface: string;
  reading: string;
  note?: string;
}

export interface Song {
  id: string;
  groupId: string;
  title: string;
  subtitle?: string;
  version?: string;
  language?: SongLanguage;
  bpm?: number;
  musicalKey?: string;
  notes?: string;
  order?: number;
  members: Member[];      // copied from group preset, customizable per song
  sections: LyricSection[];
  comments: ReviewComment[];
  assignVersions?: AssignVersion[];
  activeAssignVersionId?: string;
  audioTracks?: AudioTrack[];
  shareToken?: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkbenchDB {
  rev?: number;
  version: number;
  groups: GroupPreset[];
  songs: Song[];
  customDict: CustomDictEntry[];
  settings: {
    reviewerName: string;
    llm: LLMSettings;
  };
}

export type WorkspaceMode = 'edit' | 'booth' | 'review' | 'sheet';

export interface LyricDesktopBridge {
  isDesktop: true;
  platform: string;
  getInfo: () => Promise<{ dataDir: string; version: string; platform: string; port: number }>;
  openDataDir: () => Promise<{ ok: boolean; error?: string }>;
  migrateDb: () => Promise<{ canceled?: boolean; ok?: boolean; songs?: number; groups?: number; error?: string }>;
}

declare global {
  interface Window {
    lyricDesktop?: LyricDesktopBridge;
  }
}
