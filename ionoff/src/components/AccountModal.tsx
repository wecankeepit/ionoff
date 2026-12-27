/**
 * Which AI answers on ionoff, and how to change that: free AI, or an account of the visitor's own.
 * People who had an ionoff account before can sign back in here for their conversations and what is left of their balance.
 */

import React, { useState } from 'react';
import { X, Mail, Loader2, CheckCircle } from 'lucide-react';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { sendMagicLink, signOut } from '../services/authService';
import { chatsOn, chooseAccount, own } from '../wikiware/ionoffAccount';

interface AccountModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** The email the visitor is signed in to ionoff with, if any */
  email?: string | null;
  /** Why the window opened by itself, such as free AI being used up */
  message?: string | null;
}

type SignInState = 'idle' | 'sending' | 'sent' | 'not_recognized';

export const AccountModal: React.FC<AccountModalProps> = ({ isOpen, onClose, email: signedInAs, message }) => {
  const [email, setEmail] = useState('');
  const [state, setState] = useState<SignInState>('idle');
  const [error, setError] = useState('');

  if (!isOpen) return null;

  const sendLink = async () => {
    const address = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
      setError('Please enter a valid email address.');
      return;
    }
    setError('');
    setState('sending');
    try {
      const { data } = await httpsCallable<object, { canSend: boolean }>(getFunctions(), 'canSendMagicLink')({ email: address });
      if (!data.canSend) {
        setState('not_recognized');
        return;
      }
      await sendMagicLink(address);
      setState('sent');
    } catch (err: any) {
      setError(err.message || 'Failed to send sign-in link. Please try again.');
      setState('idle');
    }
  };

  const wide = 'w-full px-4 py-3 text-sm rounded transition-colors';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      onClick={onClose}
      onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}
    >
      <div
        data-private=""
        data-wikiware-keep=""
        role="dialog"
        aria-label="Which AI answers"
        className="relative bg-background border border-border rounded-lg p-6 w-full max-w-md mx-4 max-h-[92vh] overflow-y-auto shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          onClick={onClose}
          className="absolute top-4 right-4 p-1 rounded-full text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
          aria-label="Close"
        >
          <X className="w-5 h-5" />
        </button>

        {own.on ? (
          <>
            {message && <p className="text-sm font-medium mb-3 pr-6">{message}</p>}
            <p className="text-sm mb-4 pr-6">{own.line.text}</p>
            {chatsOn() === 'plans' && (
              <p className="text-sm text-muted-foreground mb-4">
                Up to three of your plans answer each prompt, grade each other, and the best one writes the combined answer. Your plans
                decide which models that are.
              </p>
            )}
            {chatsOn() === 'copilot' && (
              <p className="text-sm text-muted-foreground mb-4">
                Up to three AIs answer each prompt on your plan. On GitHub&rsquo;s free plan, GitHub picks one.
              </p>
            )}
            <button type="button" onClick={() => { void own.signOut(); onClose(); }} className={`${wide} border border-border hover:bg-muted`}>
              Stop using this account
            </button>
          </>
        ) : (
          <>
            {message && <p className="text-sm font-medium mb-3 pr-6">{message}</p>}
            <p className="text-sm text-muted-foreground mb-4 pr-6">
              ionoff is a family hobby project and takes no money. Free AI answers with up to three free models. To choose the
              models and settings yourself, use an AI account of your own.
            </p>
            <button
              type="button"
              onClick={() => { onClose(); chooseAccount({ chat: true }); }}
              className={`${wide} bg-primary text-primary-foreground hover:opacity-90`}
            >
              Use AI you&rsquo;ve already paid for
            </button>
          </>
        )}

        <div className="border-t border-border mt-6 pt-6 text-sm">
          {signedInAs ? (
            <div className="flex items-center justify-between gap-3">
              <span className="text-muted-foreground truncate">{signedInAs}</span>
              <button
                type="button"
                onClick={() => { void signOut(); onClose(); }}
                className="text-xs px-2 py-1 rounded bg-muted hover:bg-muted/80 text-muted-foreground transition-colors"
              >
                logout
              </button>
            </div>
          ) : state === 'sending' ? (
            <div className="text-center py-4 text-muted-foreground">
              <Loader2 className="w-6 h-6 mx-auto mb-2 animate-spin text-primary" />
              Sending sign-in link...
            </div>
          ) : state === 'sent' ? (
            <div className="text-center py-4">
              <CheckCircle className="w-8 h-8 mx-auto mb-2 text-green-500" />
              <p className="font-medium mb-1">Check your email!</p>
              <p className="text-muted-foreground">We sent a sign-in link to <span className="font-medium">{email}</span></p>
            </div>
          ) : (
            <>
              <h3 className="text-center font-semibold mb-4 text-muted-foreground">Already have an ionoff account?</h3>
              <div className="relative mb-3">
                <Mail className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                <input
                  type="email"
                  placeholder="you@example.com"
                  aria-label="Email"
                  value={email}
                  onChange={(e) => { setEmail(e.target.value); setState('idle'); }}
                  onKeyDown={(e) => { if (e.key === 'Enter') void sendLink(); }}
                  className="w-full pl-10 pr-4 py-2 border border-border rounded bg-background focus:outline-none focus:ring-2 focus:ring-primary"
                />
              </div>
              {error && <p className="text-red-500 mb-3">{error}</p>}
              {state === 'not_recognized' && <p className="text-muted-foreground mb-3">There is no ionoff account for that email.</p>}
              <button
                type="button"
                onClick={() => void sendLink()}
                disabled={!email.trim()}
                className="w-full px-4 py-2 border border-border rounded hover:bg-muted transition-colors disabled:opacity-50"
              >
                Send sign-in link
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
