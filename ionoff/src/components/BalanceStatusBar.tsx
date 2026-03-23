/**
 * Balance Status Bar - Displays community balance, user impact, and honor system message
 * 
 * Design: Minimalist, monochrome, single-line (wraps on narrow screens)
 * Placed above the P1, P2, P3 response dots row
 */

import React, { useEffect, useState } from 'react';
import { BalanceSparkline } from './BalanceSparkline';
import {
  subscribeToSystemBalance,
  formatCurrency,
  BalanceData,
} from '../services/accountingService';

interface BalanceStatusBarProps {
  userId: string | undefined;
  onContributeClick: () => void;
}

export const BalanceStatusBar: React.FC<BalanceStatusBarProps> = ({
  userId,
  onContributeClick,
}) => {
  const [balanceData, setBalanceData] = useState<BalanceData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const unsubscribe = subscribeToSystemBalance(
      userId,
      (data) => {
        setBalanceData(data);
        setError(null);
      },
      (err) => {
        console.error('Balance subscription error:', err);
        setError('Unable to load balance data');
      }
    );

    return unsubscribe;
  }, [userId]);

  if (error) {
    return (
      <div className="px-4 py-2 text-center text-xs text-muted-foreground">
        {error}
      </div>
    );
  }

  if (!balanceData) {
    return (
      <div className="px-4 py-2 text-center text-xs text-muted-foreground">
        Loading balance...
      </div>
    );
  }

  return (
    <div className="px-4 py-2 flex items-center justify-center text-xs text-muted-foreground">
      <div className="flex items-center gap-x-2 gap-y-0.5 flex-wrap justify-center leading-tight">
        {/* Community Balance: label, sparkline, value */}
        <span>community balance:</span>
        <BalanceSparkline data={balanceData.sparklineData} />
        <span>{formatCurrency(balanceData.displayBalance)}.</span>
        
        {/* User Impact */}
        <span>
          your impact: {formatCurrency(balanceData.userImpact, true)}.
        </span>
        
        {/* Honor System Message with Contribute Link */}
        <span>
          honor system: please{' '}
          <button
            onClick={onContributeClick}
            className="underline hover:text-foreground transition-colors cursor-pointer"
          >
            contribute
          </button>
          {' '}to make your impact positive. proceeds go only to covering cost of use by all ({balanceData.activeUserCount}).
        </span>
      </div>
    </div>
  );
};

