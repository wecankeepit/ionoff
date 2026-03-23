import React from 'react';

interface LeaderboardToggleProps {
  enabled: boolean;
  onToggle: (enabled: boolean) => void;
  disabled?: boolean;
}

/**
 * Leaderboard Toggle Button
 * 
 * Controls whether human grades contribute to global +human leaderboard.
 * Only visible when +human is enabled.
 * Default: ON
 */
export const LeaderboardToggle: React.FC<LeaderboardToggleProps> = ({
  enabled,
  onToggle,
  disabled = false
}) => {
  return (
    <button
      onClick={() => onToggle(!enabled)}
      disabled={disabled}
      className={`
        px-3 py-1.5 rounded-md text-sm font-medium
        transition-all duration-200
        ${enabled 
          ? 'bg-green-600 text-white hover:bg-green-700' 
          : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
        }
        ${disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'}
        flex items-center gap-1.5
      `}
      title={enabled 
        ? 'Your grades will contribute to global +human leaderboard' 
        : 'Your grades will NOT contribute to global +human leaderboard'
      }
    >
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M16 16v6M8 16v6M12 2v14M3 10h18" />
      </svg>
      <span>leaderboard</span>
    </button>
  );
};

