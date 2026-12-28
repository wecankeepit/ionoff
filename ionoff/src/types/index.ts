// User and Authentication Types
export interface User {
  uid: string;
  email?: string;
  displayName?: string;
  createdAt: Date;
  balanceUSD: number;
  arenaCredits: number;
}

// Custom Review Rubric Types
export interface CustomRubric {
  id: string;
  name: string;
  createdAt: Date;
  updatedAt: Date;
  inputType: 'excellence' | 'failure' | 'both';
  excellenceInput?: string;
  failureInput?: string;
  descriptions: {
    A: string;  // Excellence description
    B: string;
    C: string;
    D: string;
    F: string;  // Failure description
  };
}

// Conversation and Message Types
export interface Conversation {
  id: string;
  userId: string;
  title: string;
  createdAt: Date;
  lastUpdatedAt: Date;
  modelParameters: ModelParameters;
  batchRunID?: string; // Links conversations created from same batch test run
  hmaicbTimestamp?: string; // ISO timestamp from human-meets-ai-chatbot collection if prompt sourced from there
  
  // Published conversation feature
  published?: boolean; // Whether conversation is publicly readable
  forkedFrom?: string; // Conversation ID this was forked from (if applicable)
  
  // +Human feature state
  plusHumanActive?: boolean; // Current prompt has +human enabled
  
  // TxT pause/resume state
  txtPaused?: boolean;
  txtPausePhase?: 'awaiting-model-grades' | 'awaiting-ionoff-grade' | null;
  txtModelGradesRequired?: number; // Default 2
  txtModelGradesReceived?: number;
  txtModelResumeMessageId?: string; // Last model response message ID
  txtIonoffGradeRequired?: number; // Default 1
  txtIonoffGradeReceived?: number;
  txtIonoffResumeMessageId?: string; // Ionoff response message ID
  txtCanResume?: boolean; // Computed: can user click resume?
  
  // Phase 1: Multi-prompt processing
  activePrompts?: string[]; // Array of message IDs currently processing
  promptCancellations?: {
    [messageId: string]: {
      cancelProcessing: boolean;
      cancelRequestedAt: Date;
    }
  };
}

export interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  reasoning?: { // Reasoning tokens (stored but never displayed in UI)
    text?: string;
    details?: any[];
    format?: string;
  };
  timestamp: Date;
  costUSD?: number;
  costMethod?: 'delta' | 'fallback' | 'header'; // How ionoff cost was calculated (delta=OR usage diff, fallback=sum of headers, header=single API cost)
  costCalculated?: boolean; // True once ionoff cost has been calculated and persisted
  userPromptMessageId?: string; // ID of user prompt that triggered this response (assistant messages only) - CRITICAL for parallel prompt processing
  isSynthesized?: boolean;
  synthesizing?: boolean; // True while synthesis is in progress (placeholder message)
  synthesisVariant?: string; // For alternate synthesis responses: 'synthesis-a-final', 'synthesis-new', etc.
  ionoffVersion?: string; // ionoff version identifier: "ionoff-grading-v1-synthesis-v1-new-plain"
  feedback?: 'thumbs_up' | 'thumbs_down';
  modelUsed?: string; // displayedModelID for grading/display: "Creator/AA Model Name" (e.g., "Google/Gemini 2.5 Flash")
  actualModelId?: string; // openrouterId for API calls: "creator/model-id" (e.g., "google/gemini-2.5-flash-lite-preview-09-2025")
  modelSwap?: { // For retry fallback: which model was removed and added
    removed: string;
    added: string;
  };
  isGradingResponse?: boolean; // Whether this is a grading API response
  judgeType?: 'decision'; // Level 0: this grading message is from a decision-model judge (modelUsed is its OpenRouter ID)
  graderIdx?: number; // Index of the grader model
  graderModelId?: string; // OpenRouter ID of grader model
  candidatesEvaluated?: number[]; // Indices of models being graded
  candidateModels?: string[]; // OpenRouter IDs of evaluated models
  candidateMapping?: Array<{
    candidateNum: number;
    modelIdx: number;
    modelId: string;
    isSelf?: boolean;
  }>; // Maps candidate numbers to model indices
  isExtractionResponse?: boolean; // Whether this is a Gemini extraction
  extractedFrom?: number; // Index of grader this extraction is from
  extractedFromModelId?: string; // OpenRouter ID of grader model
  isCostSummary?: boolean;
  isGradeMatrix?: boolean; // Whether this is the final cost summary from ionoff
  isDebugInfo?: boolean; // Whether this is a debug info message
  isShannonDebug?: boolean; // Legacy: Shannon surprise debug message (feature retired 2026-11); still hidden
  isPromptAnalysisDebug?: boolean; // Whether this is a prompt analysis debug message
  isPromptResponse?: boolean; // ✅ Whether this is an actual prompt response (AI model OR final ionoff synthesis) - set by backend
  debugIds?: { // Debug identifiers for log retrieval
    messageId: string;
    conversationId: string;
    userPromptMessageId: string;
    timestamp: string;
  };
  
  // +Human response fields (assistant messages only)
  isHumanResponse?: boolean; // Whether this is a human-written response
  humanUserId?: string; // User ID of the human who wrote this response
  excludeFromGlobalLeaderboard?: boolean; // Whether to exclude from global +human aggregate
  
  // Human-assigned grade (star rating converted to letter grade)
  humanGrade?: {
    grade: 'A' | 'B' | 'C' | 'D' | 'F';
    assignedAt: Date;
    assignedBy: string; // userId of the grader
    txtModeActive: boolean; // Whether this was assigned in TxT mode
  };
  // Toggle states (user messages only)
  webEnabled?: boolean; // Whether to use :online modifier in OpenRouter API calls
  selfEvalEnabled?: boolean; // Whether to run self-evaluation after ionoff response
  txtEnabled?: boolean; // Whether to use full round-robin tournament grading
  prioritizeSetting?: 'free' | 'speed' | 'balance' | 'value' | 'intelligence' | 'custom'; // Priority setting for this prompt
  aisSetting?: number; // Number of AIs (targetCount) for this prompt
  reasoningSetting?: 'default' | 'low' | 'medium' | 'high'; // Reasoning effort for this prompt
  sendConfig?: { // Full configuration at time of send (user messages only)
    prioritize: 'free' | 'speed' | 'balance' | 'value' | 'intelligence' | 'custom';
    ais: number;
    reasoning: 'default' | 'low' | 'medium' | 'high';
    webGrounding: boolean;
    selfeval: boolean;
    txt: boolean;
    enterSends: boolean;
    selfGradeEnabled?: boolean; // Whether self-grading was enabled (system-level setting at time of send)
    promptSource: 'manual' | 'url' | 'dataset'; // Whether prompt was manually entered, sourced from URL, or pulled from dataset
    baselineFromUrl: boolean; // Whether baseline response was provided via URL
    plusHumanEnabled: boolean; // Whether +human was enabled for this prompt
    humanLeaderboardEnabled?: boolean; // Whether human grades contribute to global leaderboard (only present if plusHumanEnabled)
    humanDatasetDocId?: string; // Document ID when prompt/response came from the human dataset
    humanDatasetCardId?: string; // Card ID when prompt/response came from the human dataset
    humanDatasetSessionId?: string; // Session ID when prompt/response came from the human dataset
    humanDatasetSessionTitle?: string; // Session title when prompt/response came from the human dataset
    activeRubricId?: string; // Custom review rubric ID if custom review is enabled
    region?: 'eea'; // The visitor's browser is in Europe, where some free AI may not be used
    tab?: boolean; // The visitor's browser can run a harness, so free AIs may work there
    instantJudging?: boolean; // Level 0: a panel of decision models grades instead of the AIs (absent/false otherwise)
    selectedModels: Array<{
      openrouterId: string;
      name: string;
      creator: string;
    }>;
  };
  
  // Level 0 (instant judging), written to the user message by the backend before any grade
  instantJudgePanel?: string[]; // OpenRouter IDs of the judges actually used, in order
  instantJudgingFallback?: boolean; // True if the switch was off and the turn ran as level 1
  searching?: string; // Written by the backend: the words it searches the web for, before the free AIs answer
  gradingDone?: boolean; // Written by the backend: no more peer grades will come, even if some are missing
  status?: string; // "failed": no answer will come to this prompt
  failureMessage?: string; // What the visitor reads then
  failureReason?: string; // FREE_USED_UP, FREE_FAILED, COPILOT_FAILED or PLANS_FAILED: no AI gave an answer

  // +Human response content (user messages only, when plusHumanEnabled)
  plusHumanContent?: string;
  
  // Phase 1: Prompt lifecycle fields (user messages only)
  eop?: boolean; // End of processing reached (ionoff response or self-eval matrix complete)
  eopReachedAt?: Date; // When EOP was reached
  stoppedBeforeEOP?: boolean; // User clicked stop before EOP
  stoppedAt?: Date; // When stop was clicked
  firstResponseReceivedAt?: Date; // When first model response arrived (enables Pn+1)
  firstResponseLatencyMs?: number; // Time from send to first response (for metrics)
  prePromptOrUsage?: number; // OR sub-key usage before this prompt (for ionoff cost calculation)
  useFallbackCost?: boolean; // True if delta unreliable (stop/parallel/edit) - use header estimates
  
  // Phase 2: Edit and overwrite tracking (user messages only)
  overwritten?: boolean; // This message superseded by an edit
  overwrittenBy?: string; // Message ID that replaced this
  overwrittenAt?: Date; // When marked overwritten
  isEditOf?: string; // If this is an edit, ID of original message
  editGeneration?: number; // 0 = original, 1 = first edit, 2 = second edit, etc.
  
  
  // Prompt classification (user messages only) - from workhorse model stack
  promptReadingLevel?: string; // Flesch-Kincaid grade level (e.g., "5", "8-10", "12+")
  promptCommunicationType?: string; // "human" | "code" | "other"
  promptTypeCount?: number; // sentences (human), lines (code), or words (other)
  
  debug?: {
    thinkingTokens: number;
    responseTokens: number;
    promptTokens: number;
    totalTokens: number;
    costUSD: number;
    modelUsed: string;
    openrouterRequest: any;
    openrouterResponse?: string; // Raw API response content (for grading messages)
    attemptsBeforeSuccess: number;
    modelsTriedBefore: string[];
    elapsedSeconds?: number;
    parallelQuery?: boolean;
    queryIndex?: number;
    totalParallelQueries?: number;
    reasoningEffort?: 'default' | 'low' | 'high';
    provider?: string; // API provider: "OpenRouter" or "Gemini"
    // Peer grading metadata
    peerGraded?: boolean;
    progressiveGrading?: boolean;
    gradingInProgress?: boolean;
    medianGrade?: string;
    rank?: number;
    gradesReceived?: Array<{
      graderIdx: number;
      grade: string;
      isTestRetest?: boolean;
    }>;
    gradesGiven?: Array<{
      peerIdx: number;
      grade: string;
      isTestRetest?: boolean;
    }>;
    gradingApiCalls?: Array<{
      graderIdx: number;
      graderModel: string;
      timestamp: Date;
      model: string;
      elapsedSeconds: number;
      usage: {
        prompt_tokens: number;
        completion_tokens: number;
        total_tokens: number;
      };
      costUSD: number;
      candidateIndices: number[];
    }>;
    // Synthesis metadata
    synthesisPromptVersion?: string;
    synthesisPromptVariant?: string;
    synthesisMethods?: string[];
    synthesisApiCall?: {
      model: string;
      provider: string; // "Gemini" or "OpenRouter"
      usage: {
        prompt_tokens: number;
        completion_tokens: number;
        total_tokens: number;
      };
      costUSD: number;
      elapsedSeconds: number;
    };
  };
}

// Model and Algorithm Types
export interface ModelParameters {
  targetCount: number; // PARAM_T from SRS
  reasoningEffort: 'default' | 'low' | 'high'; // PARAM_R for reasoning control
  selectedModels?: string[]; // Array of OpenRouter IDs explicitly selected by user
}

export interface AIModel {
  id: string;
  name: string; // AA model name (from Artificial Analysis)
  modelCreator: string;
  intelligenceIndex: number;
  openrouterId: string; // For OpenRouter API calls (e.g., "google/gemini-2.5-flash-lite-preview-09-2025")
  displayedModelId?: string; // For grading/display: "Creator/AA Model Name" (computed)
  defaultReasoningEffort?: 'low' | 'high'; // Extracted from AA model names
}

export interface CollabogradeResponse {
  synthesizedResponse: string;
  originalResponses: string[];
  modelRankings: ModelRanking[];
  totalCost: number;
}

export interface ModelRanking {
  modelId: string;
  medianGrade: string;
  originalRank: number;
}

// LM Arena Types
export interface ArenaBattle {
  id: string;
  initiatingUserId: string;
  messageId: string;
  prompt: string;
  responseR1: string; // Synthesized response
  responseRx: string; // User-selected preferred response
  status: 'active' | 'resolved';
  winner?: 'R1' | 'Rx';
  createdAt: Date;
  resolvedAt?: Date;
}

export interface ArenaVote {
  id: string;
  adjudicatorUserId: string;
  vote: 'A' | 'B' | 'Tie';
  timestamp: Date;
}

// Payment and Transaction Types
export interface Transaction {
  id: string;
  type: 'credit' | 'debit';
  amountUSD: number;
  timestamp: Date;
  relatedMessageId?: string;
}

// API Response Types
export interface OpenRouterResponse {
  id: string;
  choices: Array<{
    message: {
      content: string;
    };
  }>;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

export interface ArtificialAnalysisResponse {
  id: string;
  name: string;
  model_creator: string;
  evaluations: {
    intelligence_index: number;
  };
  openrouter_id: string;
}

// UI State Types
export interface ChatState {
  conversations: Conversation[];
  activeConversationId?: string;
  messages: Message[];
  isLoading: boolean;
  isStreaming: boolean;
}

export interface UserSettings {
  targetCount: number;
  theme: 'light' | 'dark';
  notifications: boolean;
}
