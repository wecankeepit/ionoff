import React from 'react';

interface PlusHumanToggleProps {
  enabled: boolean;
  onToggle: (enabled: boolean) => void;
  disabled?: boolean;
}

/**
 * +Human Toggle Button
 * 
 * Enables/disables human response input.
 * When enabled:
 * - Shows secondary textarea for human response
 * - Forces self-eval to ON (cannot be turned off)
 * - Shows leaderboard toggle
 */
export const PlusHumanToggle: React.FC<PlusHumanToggleProps> = ({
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
          ? 'bg-blue-600 text-white hover:bg-blue-700' 
          : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
        }
        ${disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'}
        flex items-center gap-1.5
      `}
      title={enabled ? 'Disable human response' : 'Enable human response'}
    >
      <span className="text-base">+</span>
      <span>human</span>
    </button>
  );
};

