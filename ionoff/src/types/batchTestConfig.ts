/**
 * Batch Test Configuration Types
 * 
 * Types for the system/batchTestConfigs Firestore collection
 */

export interface BatchTestConfig {
  // Identification
  name: string;
  description: string;
  active: boolean;

  // Test Parameters
  batchSize: number;
  addBaseline: boolean;

  // Model Selection
  prioritizeSetting: "free" | "speed" | "balance" | "intelligence";
  aisSetting: number;

  // Feature Toggles
  reasoningSetting: "default" | "low" | "high";
  webGroundingSetting: boolean;
  selfevalSetting: boolean;
  txtSetting: boolean;

  // Metadata
  createdAt: Date;
  lastUsed: Date | null;
  usageCount: number;
}

export interface BatchTestResult {
  conversationId: string;
  promptId: string;
  elapsedSeconds: number;
}

export interface BatchTestExecution {
  configId: string;
  configName: string;
  startTime: Date;
  endTime?: Date;
  status: "running" | "completed" | "failed";
  results: BatchTestResult[];
  error?: string;
}

