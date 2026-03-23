import { test, expect } from '@playwright/test';
import {
  waitForAppReady,
  submitMessage,
  waitForProcessingComplete,
  getProcessingState,
  takeScreenshot,
} from './helpers/testHelpers';

/**
 * Proof-of-concept test: Submit a simple prompt and wait for response
 * 
 * This test validates:
 * 1. App loads and initializes
 * 2. Message submission works via window hooks
 * 3. EOP detection correctly identifies when processing completes
 * 4. State extraction captures conversation results
 */
test('POC: Single prompt submission and response', async ({ page }) => {
  console.log('🚀 Starting proof-of-concept test');
  
  // Navigate to the app
  await page.goto('/');
  
  // Wait for app to be ready
  await waitForAppReady(page);
  
  // Take initial screenshot
  await takeScreenshot(page, 'initial-state');
  
  // Submit a simple test prompt
  const testPrompt = 'What is 2+2? Please answer in one sentence.';
  await submitMessage(page, testPrompt);
  
  // Wait for processing to complete
  const success = await waitForProcessingComplete(page, {
    timeout: 120000, // 2 minutes
    expectedMessageCount: 2, // User message + at least one response
  });
  
  expect(success).toBe(true);
  
  // Get final state
  const finalState = await getProcessingState(page);
  console.log('📊 Final state:', finalState);
  
  // Verify we got responses
  expect(finalState.messageCount).toBeGreaterThanOrEqual(2);
  expect(finalState.isProcessing).toBe(false);
  
  // Take final screenshot
  await takeScreenshot(page, 'final-state');
  
  console.log('✅ Proof-of-concept test complete');
});

/**
 * POC: Two-prompt sequence test
 * 
 * Validates multi-turn conversation handling
 */
test('POC: Two-prompt sequence', async ({ page }) => {
  console.log('🚀 Starting two-prompt sequence test');
  
  await page.goto('/');
  await waitForAppReady(page);
  
  // First prompt
  console.log('📝 Submitting first prompt');
  await submitMessage(page, 'What is the capital of France?');
  
  let success = await waitForProcessingComplete(page, {
    timeout: 120000,
    expectedMessageCount: 2,
  });
  expect(success).toBe(true);
  
  let state = await getProcessingState(page);
  const messageCountAfterFirst = state.messageCount;
  console.log(`📊 After first prompt: ${messageCountAfterFirst} messages`);
  
  // Wait a bit before second prompt
  await page.waitForTimeout(2000);
  
  // Second prompt
  console.log('📝 Submitting second prompt');
  await submitMessage(page, 'What is its population?');
  
  success = await waitForProcessingComplete(page, {
    timeout: 120000,
    expectedMessageCount: messageCountAfterFirst + 2, // Previous + user + response
  });
  expect(success).toBe(true);
  
  state = await getProcessingState(page);
  console.log(`📊 After second prompt: ${state.messageCount} messages`);
  
  // Verify message count increased
  expect(state.messageCount).toBeGreaterThan(messageCountAfterFirst);
  
  await takeScreenshot(page, 'two-prompt-final');
  
  console.log('✅ Two-prompt sequence test complete');
});

/**
 * POC: Test with synthesis (T > 1)
 * 
 * This test uses URL parameters to configure T=3 and checks for synthesis
 */
test('POC: Multi-model synthesis test', async ({ page }) => {
  console.log('🚀 Starting multi-model synthesis test');
  
  // Navigate with URL parameters for T=3
  await page.goto('/?targetCount=3');
  await waitForAppReady(page);
  
  // Submit prompt
  await submitMessage(page, 'Explain photosynthesis in one sentence.');
  
  // Wait for processing with synthesis expected
  const success = await waitForProcessingComplete(page, {
    timeout: 180000, // 3 minutes for multiple models + synthesis
    waitForSynthesis: true,
  });
  
  expect(success).toBe(true);
  
  const state = await getProcessingState(page);
  console.log('📊 Final state:', state);
  
  // Verify synthesis message appeared
  expect(state.lastMessageType?.isSynthesized).toBe(true);
  
  await takeScreenshot(page, 'synthesis-final');
  
  console.log('✅ Multi-model synthesis test complete');
});

