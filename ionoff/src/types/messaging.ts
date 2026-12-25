export type PromptSource =
  | 'manual'
  | 'url'
  | 'dataset';

export interface SendMessageOptions {
  promptSourceOverride?: PromptSource;
  baselineFromUrlOverride?: boolean;
  plusHumanEnabled?: boolean;
  humanLeaderboardEnabled?: boolean;
  selfEvalEnabled?: boolean;
  txtEnabled?: boolean;
  instantJudgingOverride?: boolean; // Set false by URL test overrides that turn a review toggle on: send this prompt as a non-level-0 turn
  humanDatasetDocId?: string;
  humanDatasetCardId?: string;
  humanDatasetSessionId?: string;
  humanDatasetSessionTitle?: string;
  hmaicbTimestamp?: string; // ISO timestamp from human-meets-ai-chatbot collection
  // Override state values (useful for URL parameter auto-submission)
  prioritizeOverride?: 'free' | 'speed' | 'balance' | 'value' | 'intelligence' | 'custom';
  targetCountOverride?: number;
  reasoningEffortOverride?: 'default' | 'low' | 'medium' | 'high';
  webEnabledOverride?: boolean;
  // 🎯 PHASE 2: Prompt editing
  isEditOf?: string; // ID of original prompt this is an edit of
}


