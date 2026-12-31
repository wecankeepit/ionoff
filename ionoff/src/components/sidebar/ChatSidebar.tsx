import React, { useState, useEffect } from 'react';
import { Button } from '../ui/button';
import { MultiColorIonoff } from '../ui/MultiColorIonoff';
import { X, Plus, Minus, Pencil, Check, XCircle, ChevronLeft, ChevronDown, ChevronUp, Eye, EyeOff } from 'lucide-react';
import { Conversation } from '../../types';
import { useHighlighting } from '../../hooks/useHighlighting';
import { ConversationSearch } from './ConversationSearch';
import { useQuestionMarks } from '../../hooks/useQuestionMarks';
import { useInteractedControls } from '../../hooks/useInteractedControls';
import { HelpTooltip, HoverHelpTooltip } from '../ui/HelpTooltip';

interface ChatSidebarProps {
  isOpen: boolean;
  onToggle: () => void;
  conversations: Conversation[];
  publishedConversations?: Conversation[]; // NEW: Published conversations
  currentConversationId?: string;
  onSelectConversation: (conversationId: string) => void;
  onNewConversation: () => void;
  onRenameConversation: (conversationId: string, newTitle: string) => Promise<void>;
  onPublishConversation?: (conversationId: string) => Promise<void>; // NEW: Publish conversation
  onUnpublishConversation?: (conversationId: string) => Promise<void>; // NEW: Unpublish conversation
  onRight2Privacy?: () => Promise<{ conversationsUpdated: number; messagesUpdated: number } | void>; // NEW: Right to privacy - replaces all user content
  highlighting: ReturnType<typeof useHighlighting>;
  tagColors: string[]; // Ordered colors for T models
  width?: number; // Custom width in pixels (defaults to 256px / w-64)
  pendingConversationId?: string | null;
  currentUserId?: string; // NEW: Current user ID for "you" display
}

export const ChatSidebar: React.FC<ChatSidebarProps> = ({ 
  isOpen, 
  onToggle,
  conversations,
  publishedConversations = [], // NEW: Published conversations
  currentConversationId,
  onSelectConversation,
  onNewConversation,
  onRenameConversation,
  onPublishConversation, // NEW: Publish conversation
  onUnpublishConversation, // NEW: Unpublish conversation
  onRight2Privacy, // NEW: Right to privacy handler
  highlighting,
  tagColors,
  currentUserId,
  width = 256, // Default to 256px (w-64)
  pendingConversationId
}) => {
  const [recentExpanded, setRecentExpanded] = useState<boolean>(true);
  const [conversationLimit, setConversationLimit] = useState<number | null>(10); // 10 = show first 10, null = show all
  const [publishedExpanded, setPublishedExpanded] = useState<boolean>(true); // Published section expanded by default
  const [publishedLimit, setPublishedLimit] = useState<number | null>(10); // 10 = show first 10, null = show all
  
  // Conversation editing state
  const [editingConversationId, setEditingConversationId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');
  
  // Right2Privacy confirmation state
  const [showPrivacyConfirm, setShowPrivacyConfirm] = useState(false);
  const [privacyLoading, setPrivacyLoading] = useState(false);

  // Question mark help system
  const { getHelpText, hasHelp } = useQuestionMarks();
  const { markInteracted, shouldShowHelp } = useInteractedControls();

  const hasPendingConversation = Boolean(pendingConversationId);
  useEffect(() => {
    console.log('🧪 Pending conversation state:', {
      pendingConversationId,
      conversationCount: conversations.length,
      titles: conversations.slice(0, 3).map(c => ({ id: c.id, title: c.title }))
    });
  }, [pendingConversationId, conversations]);

  // Conversation editing handlers
  const handleStartEdit = (conversation: Conversation, e: React.MouseEvent) => {
    e.stopPropagation(); // Prevent conversation selection
    setEditingConversationId(conversation.id);
    setEditingTitle(conversation.title);
  };

  const handleSaveEdit = async (conversationId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (editingTitle.trim() && editingTitle !== conversations.find(c => c.id === conversationId)?.title) {
      try {
        await onRenameConversation(conversationId, editingTitle.trim());
      } catch (error) {
        console.error('Error renaming conversation:', error);
      }
    }
    setEditingConversationId(null);
    setEditingTitle('');
  };

  const handleCancelEdit = (e: React.MouseEvent) => {
    e.stopPropagation();
    setEditingConversationId(null);
    setEditingTitle('');
  };

  const handleKeyDown = async (e: React.KeyboardEvent, conversationId: string) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (editingTitle.trim() && editingTitle !== conversations.find(c => c.id === conversationId)?.title) {
        try {
          await onRenameConversation(conversationId, editingTitle.trim());
        } catch (error) {
          console.error('Error renaming conversation:', error);
        }
      }
      setEditingConversationId(null);
      setEditingTitle('');
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setEditingConversationId(null);
      setEditingTitle('');
    }
  };

  return (
    <>
      {/* Mobile overlay */}
      {isOpen && (
        <div
          className="fixed inset-0 bg-black/50 z-40 lg:hidden"
          onClick={onToggle}
        />
      )}

      {/* Sidebar */}
      <aside
        inert={!isOpen}
        className={`
          fixed top-0 bottom-[var(--wikiware-room,0px)] left-0 z-50
          bg-muted border-r border-border sidebar
          transform transition-transform duration-200 ease-in-out
          ${isOpen ? 'translate-x-0' : '-translate-x-full'}
          flex flex-col
        `}
        style={{ width: `${width}px`, minWidth: `${width}px`, maxWidth: `${width}px` }}
      >
        {/* Header with close button */}
        <div className="flex items-center justify-end px-4 pt-2 pb-2 lg:hidden">
          <Button
            variant="ghost"
            size="sm"
            onClick={onToggle}
            aria-label="Hide sidebar"
            className="h-8 w-8 p-0"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        {/* ionoff Brand - top-justified */}
        <div className="px-4 pt-3 lg:pt-2 pb-3 border-b border-border">
          <div className="flex items-center justify-center">
            <div className="text-lg select-none">
            {tagColors.length > 0 ? (
              <MultiColorIonoff colors={tagColors} size="large" />
            ) : (
              <span className="inline-flex gap-1 items-center" style={{ fontFamily: "'Special Elite', serif" }}>
                <span className="inline-flex items-center justify-center bg-black text-[#ffe119] rounded text-[1.125rem] font-bold" style={{ padding: '0.25rem 0.5rem', minWidth: '1.5rem' }}>i</span>
                <span className="inline-flex items-center justify-center bg-black text-[#3cb44b] rounded text-[1.125rem] font-bold" style={{ padding: '0.25rem 0.5rem', minWidth: '1.5rem' }}>on</span>
                <span className="inline-flex items-center justify-center bg-black text-[#fabed4] rounded text-[1.125rem] font-bold" style={{ padding: '0.25rem 0.5rem', minWidth: '1.5rem' }}>off</span>
              </span>
            )}
            </div>
          </div>
        </div>

        {/* Conversation Search — noragsearch-style LLM selection over my conversations */}
        <ConversationSearch
          onSelectConversation={onSelectConversation}
          currentConversationId={currentConversationId}
        />

        {/* New Chat Button */}
        <div className="px-3 py-2">
          <HoverHelpTooltip
            helpText={getHelpText('new conversation') || ''}
            enabled={!shouldShowHelp('new conversation', hasHelp('new conversation')) && hasHelp('new conversation')}
          >
          <Button 
            className="w-full justify-start h-10 rounded-lg" 
            variant="ghost"
            onClick={() => {
              onNewConversation();
              if (hasHelp('new conversation')) markInteracted('new conversation');
            }}
            disabled={hasPendingConversation}
          >
            <Plus className="h-4 w-4 mr-2" />
            new conversation
            {shouldShowHelp('new conversation', hasHelp('new conversation')) && (
              <HelpTooltip
                helpText={getHelpText('new conversation') || ''}
                onHelpViewed={() => markInteracted('new conversation')}
                size="sm"
                className="ml-1"
              />
            )}
          </Button>
          </HoverHelpTooltip>
        </div>
        
        {/* Right2Privacy Button - only show if there are conversations */}
        {conversations.length > 0 && onRight2Privacy && (
          <div className="px-3 relative" style={{ paddingLeft: 'calc(0.75rem + 2.5ch)', marginTop: '-0.5rem', marginBottom: '0' }}>
            <HoverHelpTooltip
              helpText={getHelpText('right2bforgotten') || ''}
              enabled={!shouldShowHelp('right2bforgotten', hasHelp('right2bforgotten')) && hasHelp('right2bforgotten')}
            >
            <Button 
              className="flex-1 justify-start h-7 rounded-lg text-sm" 
              variant="ghost"
              onClick={() => {
                setShowPrivacyConfirm(true);
                // Mark as interacted when clicking the button
                if (hasHelp('right2bforgotten')) markInteracted('right2bforgotten');
              }}
              title="Delete all your conversation data"
              disabled={privacyLoading}
            >
              <Minus className="h-4 w-4 mr-2" />
              right2Bforgotten
              {shouldShowHelp('right2bforgotten', hasHelp('right2bforgotten')) && (
                <HelpTooltip
                  helpText={getHelpText('right2bforgotten') || ''}
                  onHelpViewed={() => markInteracted('right2bforgotten')}
                  size="sm"
                  className="ml-1"
                />
              )}
            </Button>
            </HoverHelpTooltip>
            
            {/* Confirmation Popover */}
            {showPrivacyConfirm && (
              <div className="absolute left-0 top-full mt-1 z-50 bg-background border border-border rounded-lg shadow-lg p-4 w-64">
                <p className="text-sm text-foreground mb-3">
                  Are you sure you want to delete all your conversations? This will replace all your prompts and responses with "right2Bforgotten".
                </p>
                <p className="text-xs text-muted-foreground mb-4">
                  This action cannot be undone.
                </p>
                <div className="flex gap-2 justify-end">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setShowPrivacyConfirm(false)}
                    disabled={privacyLoading}
                  >
                    Cancel
                  </Button>
                  <Button
                    variant="destructive"
                    size="sm"
                    onClick={async () => {
                      setPrivacyLoading(true);
                      try {
                        await onRight2Privacy();
                        setShowPrivacyConfirm(false);
                      } catch (error) {
                        console.error('Right2Privacy failed:', error);
                      } finally {
                        setPrivacyLoading(false);
                      }
                    }}
                    disabled={privacyLoading}
                  >
                    {privacyLoading ? 'Deleting...' : 'Confirm'}
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Chat history */}
        <div className="flex-1 overflow-y-auto py-2">
          {/* Chat History */}
          <div className="space-y-1 px-3">
            {/* Recent Title with controls */}
            <div className="flex items-center justify-start gap-2 mb-3">
              {/* Collapse/Expand Chevron */}
              <button
                onClick={() => setRecentExpanded(prev => !prev)}
                className="p-1 hover:bg-primary/10 rounded transition-colors flex-shrink-0"
                title={recentExpanded ? 'Hide recent conversations' : 'Show recent conversations'}
              >
                {recentExpanded ? (
                  <ChevronUp className="h-4 w-4 text-muted-foreground" />
                ) : (
                  <ChevronDown className="h-4 w-4 text-muted-foreground" />
                )}
              </button>

              {/* Recent Title */}
              <div data-story="conversations" className="flex-1 text-left text-sm font-semibold text-foreground">
                my conversations
              </div>

              {/* Show All toggle button - only shown when expanded AND more than 10 items */}
              {recentExpanded && conversations.length > 10 && (
                <button
                  onClick={() => setConversationLimit(prev => prev === 10 ? null : 10)}
                  className={`inline-flex items-center justify-center px-1.5 py-0.5 rounded text-[10px] font-medium
                    transition-all duration-200 cursor-pointer hover:scale-105 bg-gray-600 flex-shrink-0
                    ${conversationLimit === null 
                      ? 'text-white border border-white/70' 
                      : 'text-gray-300 border border-transparent'}`}
                  title={conversationLimit === 10 ? 'Show all conversations' : 'Show first 10 conversations'}
                >
                  <div className="flex flex-col items-center leading-tight">
                    <span>show</span>
                    <span>all</span>
                  </div>
                </button>
              )}
            </div>

            {recentExpanded && (
              <>
                {conversations.length === 0 ? (
                  <div className="text-sm text-muted-foreground text-center py-12">
                    no conversations yet
                  </div>
                ) : (
                  <div className="space-y-0.5">
                    {conversations
                      .filter((conversation) => {
                        // Hide "New Conversation" entries except the currently pending one
                        // This prevents empty conversations from cluttering the recents list
                        if (conversation.title === 'New Conversation') {
                          return conversation.id === pendingConversationId;
                        }
                        return true;
                      })
                      .slice(0, conversationLimit || undefined)
                      .map((conversation) => {
                  const isPending = pendingConversationId === conversation.id && conversation.title === 'New Conversation';
                  const baseTitle = isPending ? 'New Conversation*' : conversation.title;

                  return (
                  <div
                    key={conversation.id}
                    data-ref={conversation.id}
                    className={`group relative rounded-lg transition-colors ${
                      currentConversationId === conversation.id
                        ? 'bg-muted'
                        : 'hover:bg-muted/50'
                    }`}
                  >
                    {editingConversationId === conversation.id ? (
                      // Edit mode
                      <div className="flex items-center gap-1 px-2 py-1">
                        <input
                          type="text"
                          value={editingTitle}
                          onChange={(e) => setEditingTitle(e.target.value)}
                          onKeyDown={(e) => handleKeyDown(e, conversation.id)}
                          className="flex-1 bg-background text-foreground text-sm px-2 py-1 rounded border border-border focus:outline-none focus:ring-1 focus:ring-primary"
                          autoFocus
                          onClick={(e) => e.stopPropagation()}
                        />
                        <button
                          onClick={(e) => handleSaveEdit(conversation.id, e)}
                          className="p-1 hover:bg-muted rounded"
                          title="Save"
                        >
                          <Check className="h-4 w-4 text-green-600" />
                        </button>
                        <button
                          onClick={handleCancelEdit}
                          className="p-1 hover:bg-muted rounded"
                          title="Cancel"
                        >
                          <XCircle className="h-4 w-4 text-muted-foreground" />
                        </button>
                      </div>
                    ) : (
                      // View mode
                      <button
                        onClick={() => onSelectConversation(conversation.id)}
                        className="w-full text-left px-3 py-1 flex items-center justify-between gap-2"
                      >
                        <div className="flex items-center gap-1 flex-1 min-w-0">
                          <span className={`text-sm truncate ${
                            currentConversationId === conversation.id
                              ? 'text-foreground'
                              : 'text-muted-foreground group-hover:text-foreground'
                          }`}>
                            {conversation.batchRunID ? (
                              <>
                                <span className="italic">*</span>{baseTitle}
                              </>
                            ) : (
                              baseTitle
                            )}
                          </span>
                        </div>
                        {/* Publish/Unpublish Button (owner only) */}
                        {/* Visible on hover (desktop) or when conversation is selected (mobile-friendly) */}
                        {onPublishConversation && onUnpublishConversation && (
                          <div
                            onClick={async (e) => {
                              e.stopPropagation();
                              if (conversation.published) {
                                await onUnpublishConversation(conversation.id);
                              } else {
                                await onPublishConversation(conversation.id);
                              }
                            }}
                            className={`
                              p-1 hover:bg-muted-foreground/20 rounded transition-opacity cursor-pointer
                              ${currentConversationId === conversation.id 
                                ? 'opacity-70' 
                                : 'opacity-0 group-hover:opacity-100'}
                            `}
                            title={conversation.published ? 'Unpublish conversation' : 'Publish conversation'}
                            role="button"
                            tabIndex={0}
                          >
                            {conversation.published ? (
                              <EyeOff className="h-3 w-3 text-muted-foreground" />
                            ) : (
                              <Eye className="h-3 w-3 text-muted-foreground" />
                            )}
                          </div>
                        )}
                        {/* Edit Title Button */}
                        {/* Visible on hover (desktop) or when conversation is selected (mobile-friendly) */}
                        <div
                          onClick={(e) => {
                            e.stopPropagation();
                            handleStartEdit(conversation, e);
                          }}
                          className={`
                            p-1 hover:bg-muted-foreground/20 rounded transition-opacity cursor-pointer
                            ${currentConversationId === conversation.id 
                              ? 'opacity-70' 
                              : 'opacity-0 group-hover:opacity-100'}
                          `}
                          title="Rename conversation"
                          role="button"
                          tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.stopPropagation();
                              handleStartEdit(conversation, e as any);
                            }
                          }}
                        >
                          <Pencil className="h-3 w-3 text-muted-foreground" />
                        </div>
                      </button>
                    )}
                  </div>
                  );
                })}
              </div>
            )}
              </>
            )}
          </div>

          {/* Published Conversations Section */}
          <div className="space-y-1 px-3 mt-4">
            {/* Published Title with collapse control */}
            <HoverHelpTooltip
              helpText={getHelpText('published') || ''}
              enabled={!shouldShowHelp('published', hasHelp('published')) && hasHelp('published')}
            >
            <div className="flex items-center justify-start gap-2 mb-3">
              {/* Collapse/Expand Chevron */}
              <button
                onClick={() => {
                  setPublishedExpanded(prev => !prev);
                  // Mark as interacted when expanding/collapsing
                  if (hasHelp('published')) markInteracted('published');
                }}
                className="p-1 hover:bg-primary/10 rounded transition-colors flex-shrink-0"
                title={publishedExpanded ? 'Hide published conversations' : 'Show published conversations'}
              >
                {publishedExpanded ? (
                  <ChevronUp className="h-4 w-4 text-muted-foreground" />
                ) : (
                  <ChevronDown className="h-4 w-4 text-muted-foreground" />
                )}
              </button>

              {/* Published Title */}
              <div className="flex-1 text-left text-sm font-semibold text-foreground flex items-center gap-1">
                published
                {shouldShowHelp('published', hasHelp('published')) && (
                  <HelpTooltip
                    helpText={getHelpText('published') || ''}
                    onHelpViewed={() => markInteracted('published')}
                    size="sm"
                  />
                )}
              </div>

              {/* Show All toggle button - only shown when expanded AND more than 10 items */}
              {publishedExpanded && publishedConversations.length > 10 && (
                <button
                  onClick={() => setPublishedLimit(prev => prev === 10 ? null : 10)}
                  className={`inline-flex items-center justify-center px-1.5 py-0.5 rounded text-[10px] font-medium
                    transition-all duration-200 cursor-pointer hover:scale-105 bg-gray-600 flex-shrink-0
                    ${publishedLimit === null 
                      ? 'text-white border border-white/70' 
                      : 'text-gray-300 border border-transparent'}`}
                  title={publishedLimit === 10 ? 'Show all published' : 'Show first 10 published'}
                >
                  <div className="flex flex-col items-center leading-tight">
                    <span>show</span>
                    <span>all</span>
                  </div>
                </button>
              )}
            </div>
            </HoverHelpTooltip>

            {/* Published Conversations List */}
            {publishedExpanded && (
              <div className="space-y-1">
                {publishedConversations.length === 0 ? (
                  <div className="text-xs text-muted-foreground text-center py-2">
                    no published conversations yet
                  </div>
                ) : (
                  publishedConversations.slice(0, publishedLimit === null ? undefined : publishedLimit).map((conversation) => {
                    const isOwner = currentUserId === conversation.userId;
                    const baseTitle = conversation.title || 'Untitled';
                    
                    return (
                      <div
                        key={conversation.id}
                        data-ref={conversation.id}
                        className={`group relative rounded ${
                          currentConversationId === conversation.id
                            ? 'bg-primary/20'
                            : 'hover:bg-primary/10'
                        }`}
                      >
                        <button
                          onClick={() => onSelectConversation(conversation.id)}
                          className="w-full text-left px-3 py-1 flex items-center justify-between gap-2"
                        >
                          <div className="flex items-center gap-1 flex-1 min-w-0">
                            <span className={`text-sm truncate ${
                              currentConversationId === conversation.id
                                ? 'text-foreground'
                                : 'text-muted-foreground group-hover:text-foreground'
                            }`}>
                              {conversation.batchRunID ? (
                                <>
                                  <span className="italic">*</span>{baseTitle}
                                </>
                              ) : (
                                baseTitle
                              )}
                            </span>
                          </div>
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </div>
        </div>
      </aside>
    </>
  );
};

