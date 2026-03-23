import { useMemo } from 'react';
import { Message } from '../types';

/**
 * Determines if a user prompt message is editable
 * 
 * Rules:
 * - If stopped before EOP → editable immediately
 * - If reached EOP → editable until next prompt sent  
 * - After next prompt sent → never editable
 * - Never editable if already marked as overwritten
 */
export function usePromptEditability(
  prompt: Message,
  messages: Message[]
): boolean {
  return useMemo(() => {
    // Must be a user message
    if (prompt.role !== 'user') return false;
    
    // Never editable if already overwritten by an edit
    if (prompt.overwritten) return false;
    
    // Find if there's a next user prompt after this one (not overwritten)
    const userPrompts = messages
      .filter(m => m.role === 'user' && !m.overwritten)
      .sort((a, b) => (a.timestamp?.getTime() || 0) - (b.timestamp?.getTime() || 0));
    
    const promptIndex = userPrompts.findIndex(m => m.id === prompt.id);
    const hasNextPrompt = promptIndex >= 0 && promptIndex < userPrompts.length - 1;
    
    // If there's a next prompt, this prompt is never editable
    if (hasNextPrompt) return false;
    
    // If stopped before EOP, it's editable
    if (prompt.stoppedBeforeEOP) return true;
    
    // If reached EOP (and no next prompt), it's editable
    if (prompt.eop) return true;
    
    // Otherwise, not editable (still processing)
    return false;
  }, [prompt, messages]);
}



