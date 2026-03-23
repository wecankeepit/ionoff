import React from 'react';

interface PlusHumanTextareaProps {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
}

/**
 * +Human Response Textarea
 * 
 * Secondary textarea that appears below the main prompt input
 * when +human toggle is enabled.
 * 
 * Only visible if user has entered text in the main prompt box.
 */
export const PlusHumanTextarea: React.FC<PlusHumanTextareaProps> = ({
  value,
  onChange,
  disabled = false,
  placeholder = "Enter your response here..."
}) => {
  return (
    <div className="w-full">
      <label className="block text-sm font-medium text-gray-700 mb-2">
        Your Response
      </label>
      <textarea
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        placeholder={placeholder}
        className={`
          w-full px-4 py-3 rounded-lg border
          focus:outline-none focus:ring-2 focus:ring-blue-500
          resize-none
          ${disabled 
            ? 'bg-gray-100 text-gray-500 cursor-not-allowed' 
            : 'bg-white text-gray-900'
          }
          border-gray-300
        `}
        rows={4}
        style={{
          minHeight: '100px',
          maxHeight: '300px'
        }}
      />
      <div className="mt-1 text-xs text-gray-500">
        This response will be included in the evaluation alongside AI responses.
      </div>
    </div>
  );
};

