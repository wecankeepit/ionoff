/**
 * Which AI answers this user's prompts: an account of their own, what is left of an ionoff balance, or free AI.
 */

import { getFunctions, httpsCallable } from 'firebase/functions';
import { chatsOn } from '../wikiware/ionoffAccount';

export type Pays = 'own' | 'copilot' | 'plans' | 'balance' | 'free';

export interface UserBalanceResult {
  success: boolean;
  pays?: Pays;
  canSend: boolean;
  hasKey: boolean;
  balance: number;
  limit: number;
  usage: number;
  message?: string;
  /** Max AIs on free AI, on a GitHub Copilot plan and on subscriptions asked through onebrowser (null = no cap) */
  maxAis?: number | null;
  /** The AIs that answer on free AI right now, as OpenRouter ids */
  seats?: string[];
  /** OpenRouter management key credits remaining (GET /credits), updated each global send */
  openRouterManagementRemaining?: number | null;
  /** Change vs previous send-triggered sample */
  openRouterManagementDelta?: number | null;
  openRouterManagementUpdatedAt?: string | null;
}

/** Some free AI may not serve visitors in Europe (the EEA with its islands, the UK, Switzerland). Only this much is sent, not the time zone itself. */
export const inEurope = (): boolean => /^(Europe\/|Atlantic\/(Reykjavik|Canary|Madeira|Azores)|Arctic\/Longyearbyen|Asia\/(Nicosia|Famagusta)|Africa\/Ceuta|America\/(Cayenne|Martinique|Guadeloupe|Marigot)|Indian\/(Reunion|Mayotte))/.test(Intl.DateTimeFormat().resolvedOptions().timeZone);

/** The same number is in functions/src/copilotCouncil.ts and, for subscriptions asked through onebrowser, in plansCouncil.ts. */
export const COPILOT_MAX_AIS = 3;
/** Free AI takes as many (FREE_MAX_AIS in functions/src/accounting/payer.ts). */
export const FREE_MAX_AIS = 3;

// Cache balance check results for 30 seconds to avoid excessive API calls
let cachedResult: UserBalanceResult | null = null;
let cacheTimestamp: number = 0;
const CACHE_TTL_MS = 30000; // 30 seconds

/**
 * Check if user has sufficient balance to send prompts
 * 
 * @returns UserBalanceResult with canSend flag and balance info
 */
export async function checkUserBalance(): Promise<UserBalanceResult> {
  const pays = chatsOn();
  if (pays) return { success: true, pays, canSend: true, hasKey: false, balance: 0, limit: 0, usage: 0, maxAis: pays === 'own' ? null : COPILOT_MAX_AIS };

  // Return cached result if still valid
  const now = Date.now();
  if (cachedResult && (now - cacheTimestamp) < CACHE_TTL_MS) {
    console.log('📊 [UserBalance] Returning cached result');
    return cachedResult;
  }

  try {
    console.log('📊 [UserBalance] Checking user balance...');
    
    const functions = getFunctions();
    const checkBalance = httpsCallable(functions, 'checkUserBalanceEndpoint');
    
    const result = await checkBalance(inEurope() ? { region: 'eea' } : {});
    const data = result.data as UserBalanceResult;

    // Cache the result
    cachedResult = data;
    cacheTimestamp = now;

    console.log('📊 [UserBalance] Result:', {
      canSend: data.canSend,
      balance: data.balance,
      hasKey: data.hasKey,
    });

    return data;
  } catch (error: any) {
    console.error('📊 [UserBalance] Error checking balance:', error);
    
    // On error, return a safe default (can't send)
    return {
      success: false,
      canSend: false,
      hasKey: false,
      balance: 0,
      limit: 0,
      usage: 0,
      message: 'Unable to verify balance. Please try again.',
    };
  }
}

/**
 * Clear the cached balance result
 * Call this when who pays may have changed
 */
export function invalidateBalanceCache(): void {
  cachedResult = null;
  cacheTimestamp = 0;
  console.log('📊 [UserBalance] Cache invalidated');
}
