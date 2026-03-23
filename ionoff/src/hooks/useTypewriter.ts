import { useState, useRef, useCallback, useEffect } from 'react';

export interface CursorPosition {
  x: number;
  y: number;
  lineHeight: number;
  charBoundingBox?: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
}

export interface HammerAnimation {
  from: { x: number; y: number };
  to: { x: number; y: number };
  isActive: boolean;
}

export function useTypewriter() {
  const [text, setText] = useState('');
  const [cursorPos, setCursorPos] = useState<CursorPosition>({ x: 0, y: 0, lineHeight: 0 });
  const [hammerAnim, setHammerAnim] = useState<HammerAnimation>({
    from: { x: 0, y: 0 },
    to: { x: 0, y: 0 },
    isActive: false,
  });
  const textAreaRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const getCursorPosition = useCallback((): CursorPosition | null => {
    if (!textAreaRef.current) return null;

    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return null;

    const range = selection.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    const containerRect = textAreaRef.current.getBoundingClientRect();

    // Get computed styles for line height and font size
    const styles = window.getComputedStyle(textAreaRef.current);
    const lineHeight = parseFloat(styles.lineHeight) || parseFloat(styles.fontSize) * 1.2;
    const fontSize = parseFloat(styles.fontSize);

    // Calculate where the next character would appear
    // The cursor is at the right edge of the current text, so the next character starts there
    const charLeft = rect.left - containerRect.left + rect.width;
    const charTop = rect.top - containerRect.top;
    
    // Estimate character width (for monospace, this is roughly the font size)
    // For a more accurate measurement, we could insert a test character
    const charWidth = fontSize * 0.6; // Approximate width for monospace font
    const charHeight = lineHeight;

    // Bounding box of where the next character would appear
    const charBoundingBox = {
      left: charLeft,
      top: charTop,
      right: charLeft + charWidth,
      bottom: charTop + charHeight,
      width: charWidth,
      height: charHeight,
    };

    return {
      x: charLeft,
      y: charTop,
      lineHeight,
      charBoundingBox,
    };
  }, []);

  const calculateHammerStartPosition = useCallback((cursorPos: CursorPosition): { x: number; y: number } => {
    if (!containerRef.current) return { x: 0, y: 0 };

    const containerRect = containerRef.current.getBoundingClientRect();
    const centerX = containerRect.width / 2;
    const startY = cursorPos.y + cursorPos.lineHeight + 100; // 100px below current line

    return {
      x: centerX,
      y: startY,
    };
  }, []);

  const handleKeyPress = useCallback((e: KeyboardEvent) => {
    const textArea = textAreaRef.current;
    if (!textArea) return;

    // Get current selection and cursor position
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return;

    const range = selection.getRangeAt(0);
    const currentCursorPos = getCursorPosition();
    if (!currentCursorPos) return;

    // Handle character input
    if (e.key.length === 1 || e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      e.stopPropagation();

      // Calculate hammer animation
      const startPos = calculateHammerStartPosition(currentCursorPos);
      const endPos = { x: currentCursorPos.x, y: currentCursorPos.y };

      // Trigger hammer animation
      setHammerAnim({
        from: startPos,
        to: endPos,
        isActive: true,
      });

      // Insert character at cursor position
      const charToInsert = e.key === 'Enter' ? '\n' : e.key === 'Tab' ? '    ' : e.key;
      
      // Update text after a short delay (to sync with animation)
      setTimeout(() => {
        const currentText = textArea.textContent || '';
        const cursorOffset = range.startOffset;
        const newText = currentText.slice(0, cursorOffset) + charToInsert + currentText.slice(cursorOffset);
        setText(newText);

        // Move cursor after inserted character
        setTimeout(() => {
          const newRange = document.createRange();
          const textNode = textArea.firstChild || textArea;
          const newOffset = cursorOffset + charToInsert.length;
          
          if (textNode.nodeType === Node.TEXT_NODE) {
            newRange.setStart(textNode, Math.min(newOffset, textNode.textContent?.length || 0));
            newRange.setEnd(textNode, Math.min(newOffset, textNode.textContent?.length || 0));
          } else {
            newRange.selectNodeContents(textArea);
            newRange.collapse(false);
          }
          
          selection.removeAllRanges();
          selection.addRange(newRange);

          // Reset hammer animation after character is rendered
          setTimeout(() => {
            setHammerAnim((prev) => ({ ...prev, isActive: false }));
          }, 50);
        }, 10);
      }, 150); // Delay to sync with hammer strike
    } else if (e.key === 'Backspace') {
      e.preventDefault();
      e.stopPropagation();
      
      if (range.startOffset > 0) {
        const currentText = textArea.textContent || '';
        const newText = currentText.slice(0, range.startOffset - 1) + currentText.slice(range.startOffset);
        setText(newText);
        
        // Move cursor back
        setTimeout(() => {
          const newRange = document.createRange();
          const textNode = textArea.firstChild || textArea;
          const newOffset = Math.max(0, range.startOffset - 1);
          
          if (textNode.nodeType === Node.TEXT_NODE) {
            newRange.setStart(textNode, newOffset);
            newRange.setEnd(textNode, newOffset);
          } else {
            newRange.selectNodeContents(textArea);
            newRange.collapse(true);
          }
          
          selection.removeAllRanges();
          selection.addRange(newRange);
        }, 10);
      }
    }
  }, [getCursorPosition, calculateHammerStartPosition]);

  useEffect(() => {
    const textArea = textAreaRef.current;
    if (!textArea) return;

    // Update cursor position when text changes
    const updateCursor = () => {
      requestAnimationFrame(() => {
        const pos = getCursorPosition();
        if (pos) {
          setCursorPos(pos);
        }
      });
    };

    // Use MutationObserver to track text changes
    const observer = new MutationObserver(updateCursor);
    observer.observe(textArea, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    textArea.addEventListener('keydown', handleKeyPress as EventListener);
    textArea.addEventListener('click', updateCursor);
    textArea.addEventListener('keyup', updateCursor);

    return () => {
      observer.disconnect();
      textArea.removeEventListener('keydown', handleKeyPress as EventListener);
      textArea.removeEventListener('click', updateCursor);
      textArea.removeEventListener('keyup', updateCursor);
    };
  }, [handleKeyPress, getCursorPosition]);

  // Update cursor position when text changes
  useEffect(() => {
    // Use a small delay to ensure DOM is updated
    const timer = setTimeout(() => {
      const pos = getCursorPosition();
      if (pos) {
        setCursorPos(pos);
      }
    }, 10);
    return () => clearTimeout(timer);
  }, [text, getCursorPosition]);

  return {
    text,
    setText,
    cursorPos,
    hammerAnim,
    textAreaRef,
    containerRef,
  };
}

