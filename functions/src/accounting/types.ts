/**
 * Accounting Module - TypeScript Interfaces
 * Manages cost tracking, contributions, and balance monitoring
 */

import {Timestamp} from "firebase-admin/firestore";

/**
 * Main accounting document in system/accounting
 */
export interface SystemAccounting {
  openRouterBalance: number; // Last known OpenRouter balance
  virtualStripePool: number; // Pending Stripe funds not yet transferred to OR
  balanceAdjustment: number; // Fixed offset for display balance (e.g., -10.60)
  paypalPledged: number; // Honor-system PayPal pledges (can be adjusted)
  lastBalanceCheck: Timestamp; // For rate limiting checks
  lastBalanceFetch: number; // Last fetched OR balance (for comparison)
  totalContributions: number; // All-time Stripe contributions
  totalSpent: number; // All-time actual API costs
  totalRefills: number; // All-time manual refills to OR
  alertThreshold: number; // Alert when balance drops below this (default $10)
  activeUserCount: number; // Users with at least one active conversation
  // Coopital fields
  totalAiUsage: number; // Running sum of all user AI costs (coopital denominator)
  totalAnonymousUsageCost: number; // Running sum of anonymous try-before-pay costs
  totalSystemOverheadCost: number; // Running sum of daily-lists system overhead
  coopitalMarginRate: number; // Current majority-judgment-winning margin % (default 0)
  coopitalPool: number; // Accumulated cooperative dividend pool
  tryBeforePayThreshold: number; // Current majority-judgment-winning prompt count
  createdAt: Timestamp;
  updatedAt: Timestamp;
  /** Optional: management-key GET /credits snapshot (merge), updated each processUserMessage */
  openRouterManagementRemaining?: number;
  openRouterManagementPreviousRemaining?: number | null;
  openRouterManagementDelta?: number;
  openRouterManagementUpdatedAt?: Timestamp;
  openRouterManagementLastTriggerConversationId?: string;
  openRouterManagementLastTriggerMessageId?: string;
}

/**
 * Append-only send-triggered snapshot at
 * system/accounting/openRouterManagementSnapshots/{autoId}
 */
export interface OpenRouterManagementSnapshotLog {
  recordedAt: Timestamp;
  remaining: number;
  totalCredits: number;
  totalUsage: number;
  previousRemaining: number | null;
  delta: number;
  conversationId: string;
  messageId: string;
  triggerUserId: string | null;
}

/**
 * Balance check result
 */
export interface BalanceCheckResult {
  displayBalance: number; // openRouterBalance + virtualStripePool
  openRouterBalance: number;
  virtualStripePool: number;
  isLow: boolean; // true if displayBalance < alertThreshold
  isCritical: boolean; // true if displayBalance <= 0
}

/**
 * Manual refill log entry in system/accounting/refills/{refillId}
 */
export interface RefillLog {
  refillId: string;
  amount: number;
  adminUserId: string;
  timestamp: Timestamp;
  notes: string;
  openRouterBalanceBefore: number;
  openRouterBalanceAfter: number;
  virtualPoolBefore: number;
  virtualPoolAfter: number;
}

/**
 * Contribution record in system/accounting/contributions/{contributionId}
 */
export interface ContributionLog {
  contributionId: string;
  userId: string;
  email: string; // Customer email from Stripe (primary identifier)
  amount: number; // Net amount (after all fees/taxes)
  amountGross?: number; // Gross amount (what user paid)
  stripeFee?: number; // Stripe processing fee (2.9% + $0.30)
  openRouterTax?: number; // OpenRouter MD sales tax (3%)
  stripePaymentId: string;
  stripeSessionId: string;
  timestamp: Timestamp;
  status: "completed" | "refunded";
  refundedAt?: Timestamp;
}

/**
 * API call cost record in system/accounting/costs/{YYYYMMDD}/calls/{callId}
 */
export interface ApiCostLog {
  callId: string;
  conversationId: string;
  modelId: string;
  userId: string;
  costUSD: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  timestamp: Timestamp;
  openRouterModel: string; // e.g., "anthropic/claude-3.5-sonnet"
  success: boolean;
  callType?: string; // response | grading | synthesis | selfEval | ...
  provider?: string; // OpenRouter | Gemini
  cachedTokens?: number; // prompt tokens served from prefix cache
  cacheWriteTokens?: number; // prompt tokens written to cache
}

/**
 * Balance history snapshot in system/accounting/history/{timestamp}
 */
export interface BalanceHistory {
  timestamp: Timestamp;
  displayBalance: number;
  openRouterBalance: number;
  virtualStripePool: number;
  totalSpent: number;
  active: boolean; // For filtering in sparkline, managed by reset scripts
}

/**
 * User contribution stats in users/{userId}/accounting/stats
 */
export interface UserAccountingStats {
  totalContributions: number; // Sum of all contributions (NET, after fees)
  totalContributionsGross?: number; // Sum of what user actually paid
  totalStripeFees?: number; // Sum of all Stripe fees paid (2.9% + $0.30)
  totalOpenRouterTax?: number; // Sum of all OR MD sales tax (3%)
  contributionCount: number; // Number of contributions
  lastContributionAt?: Timestamp;
  totalCosts: number; // Sum of all API costs for this user
  impact: number; // totalContributions - totalCosts (can be negative)
  lastCostUpdate: Timestamp; // Last time costs were aggregated
  // Coopital fields
  totalAiUsage: number; // Cumulative AI usage cost (mirrors OpenRouter key usage)
  firstPromptAt?: Timestamp; // When this user sent their first prompt (cost-sharing start)
  coopitalShare?: number; // Cached share (recomputed per balance check)
  systemOverheadBaseline?: number; // totalSystemOverheadCost at firstPromptAt
  anonymousCostBaseline?: number; // totalAnonymousUsageCost at firstPromptAt
  anonymousPromptCount?: number; // Number of try-before-pay prompts used
}

/**
 * User contribution record in users/{userId}/contributions/{contributionId}
 */
export interface UserContribution {
  contributionId: string;
  amount: number; // Net amount (after all fees/taxes)
  amountGross?: number; // What user paid
  stripeFee?: number; // Stripe processing fee (2.9% + $0.30)
  openRouterTax?: number; // OpenRouter MD sales tax (3%)
  timestamp: Timestamp;
  status: "completed" | "refunded";
}

/**
 * Stripe webhook event data
 */
export interface StripeWebhookEvent {
  type: string;
  data: {
    object: {
      id: string;
      amount_total?: number;
      client_reference_id?: string;
      payment_intent?: string;
      // Add more fields as needed
      [key: string]: any;
    };
  };
}

/**
 * OpenRouter API response (for cost extraction)
 */
export interface OpenRouterResponse {
  id: string;
  model: string;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
  // OpenRouter may provide cost in different ways
  cost?: number; // If directly provided
  // Or extract from headers
}

/**
 * Stripe checkout session creation parameters
 */
export interface CreateCheckoutSessionParams {
  amount: number; // USD cents
  userId: string;
  successUrl?: string;
  cancelUrl?: string;
}

/**
 * Admin refill parameters
 */
export interface LogRefillParams {
  amount: number;
  notes?: string;
  adminUserId: string;
}

