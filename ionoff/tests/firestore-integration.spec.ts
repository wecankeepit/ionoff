import { test, expect } from '@playwright/test';
import {
  waitForAppReady,
  submitMessage,
  waitForProcessingComplete,
  getProcessingState,
  takeScreenshot,
} from './helpers/testHelpers';
import { standardConfigs, configToUrlParams } from './fixtures/testConfigs';

/**
 * Example: Fetch a random prompt from Firestore and test with first batch config
 * 
 * This test demonstrates:
 * 1. Connecting to Firestore from the test environment
 * 2. Fetching a random prompt from human-meets-ai-chatbot collection
 * 3. Running the test with the first standard config
 * 4. Capturing detailed results
 */

// Note: This requires Firebase Admin SDK to be set up in the test environment
// For now, we'll use a mock implementation that you can replace with real Firestore access

interface FirestorePrompt {
  id: string;
  prompt: string;
  timestamp?: any;
  userId?: string;
  conversationId?: string;
}

/**
 * Fetch a random prompt from Firestore
 * 
 * TODO: Replace this mock with actual Firestore query:
 * 
 * import { initializeApp, cert } from 'firebase-admin/app';
 * import { getFirestore } from 'firebase-admin/firestore';
 * 
 * const serviceAccount = require('../path-to-service-account.json');
 * const app = initializeApp({ credential: cert(serviceAccount) });
 * const db = getFirestore(app);
 * 
 * const snapshot = await db.collection('human-meets-ai-chatbot')
 *   .orderBy('timestamp', 'desc')
 *   .limit(100)
 *   .get();
 * 
 * const prompts = snapshot.docs.map(doc => ({
 *   id: doc.id,
 *   ...doc.data()
 * }));
 * 
 * return prompts[Math.floor(Math.random() * prompts.length)];
 */
async function fetchRandomPromptFromFirestore(): Promise<FirestorePrompt> {
  // Mock implementation - replace with actual Firestore query
  console.log('⚠️  Using mock prompt - replace with Firestore query');
  
  return {
    id: 'mock-prompt-001',
    prompt: 'What is the capital of France?',
    timestamp: new Date(),
    userId: 'test-user',
    conversationId: 'test-conversation',
  };
}

test('Firestore Integration: Random prompt with first batch config', async ({ page }) => {
  console.log('🚀 Starting Firestore integration test');
  
  // Step 1: Fetch random prompt from Firestore
  console.log('📥 Fetching random prompt from Firestore...');
  const firestorePrompt = await fetchRandomPromptFromFirestore();
  
  console.log('📝 Selected prompt:', {
    id: firestorePrompt.id,
    prompt: firestorePrompt.prompt.substring(0, 100),
    userId: firestorePrompt.userId,
  });
  
  // Step 2: Get first batch config
  const config = standardConfigs[0]; // "Single Model - Speed Priority"
  console.log('⚙️  Using config:', config.name);
  
  // Step 3: Navigate with config parameters
  const urlParams = configToUrlParams(config);
  await page.goto(`/?${urlParams}`);
  
  // Step 4: Wait for app to be ready
  await waitForAppReady(page);
  await takeScreenshot(page, 'firestore-test-initial');
  
  // Step 5: Submit the Firestore prompt
  const startTime = Date.now();
  await submitMessage(page, firestorePrompt.prompt);
  
  // Step 6: Wait for processing to complete
  console.log('⏳ Waiting for processing to complete...');
  const success = await waitForProcessingComplete(page, {
    timeout: 120000, // 2 minutes
    expectedMessageCount: 2, // User message + response
  });
  
  const duration = Date.now() - startTime;
  
  // Step 7: Verify success
  expect(success).toBe(true);
  
  // Step 8: Get final state
  const finalState = await getProcessingState(page);
  
  console.log('📊 Test Results:', {
    success,
    duration: `${(duration / 1000).toFixed(2)}s`,
    messageCount: finalState.messageCount,
    lastMessageType: finalState.lastMessageType,
    conversationId: finalState.conversationId,
  });
  
  // Step 9: Verify we got responses
  expect(finalState.messageCount).toBeGreaterThanOrEqual(2);
  expect(finalState.isProcessing).toBe(false);
  
  // Step 10: Take final screenshot
  await takeScreenshot(page, 'firestore-test-final');
  
  console.log('✅ Firestore integration test complete');
  console.log(`   Prompt ID: ${firestorePrompt.id}`);
  console.log(`   Config: ${config.name}`);
  console.log(`   Duration: ${(duration / 1000).toFixed(2)}s`);
  console.log(`   Messages: ${finalState.messageCount}`);
});

/**
 * Batch test: Multiple random prompts from Firestore
 */
test('Firestore Batch: 5 random prompts with first config', async ({ page }) => {
  console.log('🚀 Starting Firestore batch test (5 prompts)');
  
  const config = standardConfigs[0];
  const results: Array<{
    promptId: string;
    prompt: string;
    success: boolean;
    duration: number;
    messageCount: number;
  }> = [];
  
  // Navigate once with config
  const urlParams = configToUrlParams(config);
  await page.goto(`/?${urlParams}`);
  await waitForAppReady(page);
  
  // Run 5 prompts
  for (let i = 0; i < 5; i++) {
    console.log(`\n📝 Test ${i + 1}/5`);
    
    // Fetch random prompt
    const firestorePrompt = await fetchRandomPromptFromFirestore();
    console.log(`   Prompt: ${firestorePrompt.prompt.substring(0, 60)}...`);
    
    const startTime = Date.now();
    
    // Submit prompt
    await submitMessage(page, firestorePrompt.prompt);
    
    // Wait for completion
    const success = await waitForProcessingComplete(page, {
      timeout: 120000,
    });
    
    const duration = Date.now() - startTime;
    const state = await getProcessingState(page);
    
    results.push({
      promptId: firestorePrompt.id,
      prompt: firestorePrompt.prompt,
      success,
      duration,
      messageCount: state.messageCount,
    });
    
    console.log(`   ${success ? '✅' : '❌'} ${(duration / 1000).toFixed(2)}s`);
    
    // Wait a bit before next prompt
    await page.waitForTimeout(2000);
  }
  
  // Summary
  console.log('\n' + '='.repeat(60));
  console.log('BATCH TEST SUMMARY');
  console.log('='.repeat(60));
  
  const successCount = results.filter(r => r.success).length;
  const avgDuration = results.reduce((sum, r) => sum + r.duration, 0) / results.length;
  
  console.log(`Total: ${results.length}`);
  console.log(`Successful: ${successCount}/${results.length}`);
  console.log(`Average Duration: ${(avgDuration / 1000).toFixed(2)}s`);
  
  results.forEach((r, i) => {
    console.log(`\n${i + 1}. ${r.promptId}`);
    console.log(`   Prompt: ${r.prompt.substring(0, 60)}...`);
    console.log(`   ${r.success ? '✅' : '❌'} ${(r.duration / 1000).toFixed(2)}s, ${r.messageCount} messages`);
  });
  
  console.log('='.repeat(60));
  
  // Assert all succeeded
  expect(successCount).toBe(results.length);
});

