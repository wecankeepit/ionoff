import React, { useState } from 'react';
import { Download } from 'lucide-react';

interface TranscriptButtonProps {
  /** The element whose children are the conversation's messages */
  getMessages: () => HTMLElement | null;
  title: string;
}

/** Downloads the whole conversation, as the page shows it now, as a letter-size PDF. As big as the P1 button. */
export function TranscriptButton({ getMessages, title }: TranscriptButtonProps) {
  const [state, setState] = useState<'ready' | 'making' | 'failed'>('ready');

  const save = async () => {
    const messages = getMessages();
    if (!messages || state === 'making') return;
    setState('making');
    try {
      const { downloadTranscript } = await import('../../lib/transcriptPdf');
      await downloadTranscript(messages, {
        title,
        url: `${window.location.origin}${window.location.pathname}`,
        savedAt: new Date(),
      });
      setState('ready');
    } catch (error) {
      console.error('Transcript PDF failed:', error);
      setState('failed');
    }
  };

  const label = state === 'making' ? 'Making the PDF…'
    : state === 'failed' ? 'The PDF could not be made. Click to try again.'
    : 'Download this conversation as a PDF';
  return (
    <button
      type="button"
      onClick={save}
      disabled={state === 'making'}
      className="flex shrink-0 items-center justify-center gap-0.5 h-5 w-10 px-1.5 rounded transition-all cursor-pointer bg-foreground/10 hover:bg-foreground/15 disabled:cursor-wait"
      title={label}
      aria-label={label}
    >
      <span className={`text-[10px] font-medium ${
        state === 'failed' ? 'text-red-500' : 'text-muted-foreground'
      } ${state === 'making' ? 'animate-pulse' : ''}`}>
        {state === 'failed' ? 'retry' : 'PDF'}
      </span>
      {state !== 'failed' && (
        <Download className={`h-2 w-2 text-muted-foreground ${state === 'making' ? 'animate-pulse' : ''}`} strokeWidth={3} />
      )}
    </button>
  );
}
