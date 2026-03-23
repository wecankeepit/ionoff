import { Page, expect } from '@playwright/test';

/**
 * Helper functions for ionoff batch testing
 */

export interface ProcessingState {
  isProcessing: boolean;
  messageCount: number;
  lastMessageType: {
    isSynthesized: boolean;
    isGradeMatrix: boolean;
    isCostSummary: boolean;
    role: string;
    modelUsed?: string;
  } | null;
  localGradeState: {
    hasGrades: boolean;
    gradeCount: number;
    isComplete: boolean;
  } | null;
  conversationId: string | null;
}

export interface InputState {
  message: string;
  disabled: boolean;
  isProcessing: boolean;
}

/**
 * Wait for the app to be fully loaded and ready
 */
export async function waitForAppReady(page: Page, timeout = 30000) {
  // Wait for the main app container to be visible
  await page.waitForSelector('textarea[placeholder*="conversations smarter"]', { 
    timeout,
    state: 'visible' 
  });
  
  // Wait for Firebase auth to initialize (check for user state)
  await page.waitForFunction(() => {
    return (window as any).__ionoffGetProcessingState !== undefined;
  }, { timeout });
  
  console.log('✅ App ready');
}

/**
 * Get current processing state from the app
 */
export async function getProcessingState(page: Page): Promise<ProcessingState> {
  return await page.evaluate(() => {
    return (window as any).__ionoffGetProcessingState();
  });
}

/**
 * Get current input state from the app
 */
export async function getInputState(page: Page): Promise<InputState> {
  return await page.evaluate(() => {
    return (window as any).__ionoffGetInputState();
  });
}

/**
 * Submit a message to the chat
 */
export async function submitMessage(page: Page, message: string) {
  await page.evaluate((msg) => {
    (window as any).__ionoffSetMessage(msg);
  }, message);
  
  // Small delay to ensure React state updates
  await page.waitForTimeout(100);
  
  await page.evaluate(() => {
    (window as any).__ionoffSubmitMessage();
  });
  
  console.log(`📤 Submitted message: "${message.substring(0, 50)}..."`);
}

/**
 * Start a new conversation
 */
export async function startNewConversation(page: Page) {
  await page.evaluate(() => {
    (window as any).__ionoffStartNewConversation();
  });
  
  await page.waitForTimeout(500);
  console.log('🆕 Started new conversation');
}

/**
 * Wait for processing to complete (EOP detection)
 * Returns true if EOP reached, false if timeout
 */
export async function waitForProcessingComplete(
  page: Page, 
  options: {
    timeout?: number;
    expectedMessageCount?: number;
    waitForSynthesis?: boolean;
    waitForGradeMatrix?: boolean;
  } = {}
): Promise<boolean> {
  const {
    timeout = 120000, // 2 minutes default
    expectedMessageCount,
    waitForSynthesis = false,
    waitForGradeMatrix = false,
  } = options;
  
  const startTime = Date.now();
  const pollInterval = 1000; // Check every second
  
  console.log('⏳ Waiting for processing to complete...', {
    timeout,
    expectedMessageCount,
    waitForSynthesis,
    waitForGradeMatrix,
  });
  
  while (Date.now() - startTime < timeout) {
    const state = await getProcessingState(page);
    
    // Check if processing is complete
    if (!state.isProcessing) {
      // Additional checks based on options
      if (expectedMessageCount && state.messageCount < expectedMessageCount) {
        await page.waitForTimeout(pollInterval);
        continue;
      }
      
      if (waitForSynthesis && state.lastMessageType && !state.lastMessageType.isSynthesized) {
        await page.waitForTimeout(pollInterval);
        continue;
      }
      
      if (waitForGradeMatrix && state.lastMessageType && !state.lastMessageType.isGradeMatrix) {
        await page.waitForTimeout(pollInterval);
        continue;
      }
      
      console.log('✅ Processing complete', {
        messageCount: state.messageCount,
        lastMessageType: state.lastMessageType,
        localGradeState: state.localGradeState,
      });
      
      return true;
    }
    
    // Still processing, wait and check again
    await page.waitForTimeout(pollInterval);
  }
  
  console.warn('⚠️ Timeout waiting for processing to complete');
  return false;
}

/**
 * Extract all messages from the page
 */
export async function extractMessages(page: Page): Promise<Array<{
  role: string;
  content: string;
  modelUsed?: string;
}>> {
  // This is a simplified version - you may want to enhance based on your DOM structure
  const messages = await page.evaluate(() => {
    const messageElements = document.querySelectorAll('[class*="py-6"]');
    return Array.from(messageElements).map(el => ({
      role: el.querySelector('[class*="User"]') ? 'user' : 'assistant',
      content: el.textContent || '',
    }));
  });
  
  return messages;
}

/**
 * Take a screenshot with a descriptive name
 */
export async function takeScreenshot(page: Page, name: string) {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `screenshot-${name}-${timestamp}.png`;
  await page.screenshot({ path: `playwright-report/${filename}`, fullPage: true });
  console.log(`📸 Screenshot saved: ${filename}`);
}

