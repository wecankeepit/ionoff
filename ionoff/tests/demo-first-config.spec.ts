import { test, expect } from '@playwright/test';
import {
  waitForAppReady,
  submitMessage,
  waitForProcessingComplete,
  getProcessingState,
  takeScreenshot,
} from './helpers/testHelpers';
import { standardConfigs, configToUrlParams } from './fixtures/testConfigs';
import { testPrompts, getRandomPrompts } from './fixtures/testPrompts';

/**
 * DEMO: First batch config with random prompt
 * 
 * This is a working example you can run right now:
 * 
 *   npm run test:headed -- demo-first-config.spec.ts
 * 
 * It demonstrates:
 * - Using the first standard config (Single Model - Speed Priority)
 * - Selecting a random prompt from the test fixtures
 * - Complete test execution with detailed logging
 * - Screenshot capture at key points
 */

test('DEMO: First config (Speed Priority) with random prompt', async ({ page }) => {
  console.log('\n' + '='.repeat(80));
  console.log('🎬 DEMO: First Batch Config Test');
  console.log('='.repeat(80));
  
  // Step 1: Select first config
  const config = standardConfigs[0]; // "Single Model - Speed Priority"
  console.log('\n📋 Configuration:');
  console.log(`   Name: ${config.name}`);
  console.log(`   Target Count: ${config.targetCount}`);
  console.log(`   Prioritize: ${config.prioritize}`);
  console.log(`   Web Enabled: ${config.webEnabled}`);
  console.log(`   Self-Eval: ${config.selfEvalEnabled}`);
  console.log(`   TxT: ${config.txtEnabled}`);
  
  // Step 2: Select random prompt
  const randomPrompts = getRandomPrompts(1);
  const selectedPrompt = randomPrompts[0];
  
  console.log('\n📝 Selected Prompt:');
  console.log(`   ID: ${selectedPrompt.id}`);
  console.log(`   Category: ${selectedPrompt.category}`);
  console.log(`   Prompt: "${selectedPrompt.prompt}"`);
  console.log(`   Expected: ${selectedPrompt.expectedBehavior}`);
  
  // Step 3: Build URL with config parameters
  const urlParams = configToUrlParams(config);
  const fullUrl = `/?${urlParams}`;
  
  console.log('\n🌐 Navigation:');
  console.log(`   URL: http://localhost:3000${fullUrl}`);
  console.log(`   Parameters: ${urlParams}`);
  
  // Step 4: Navigate to app
  console.log('\n🚀 Starting test execution...');
  await page.goto(fullUrl);
  
  // Step 5: Wait for app ready
  console.log('⏳ Waiting for app to initialize...');
  await waitForAppReady(page);
  console.log('✅ App ready');
  
  // Step 6: Take initial screenshot
  await takeScreenshot(page, 'demo-initial-state');
  console.log('📸 Initial screenshot captured');
  
  // Step 7: Submit prompt
  const startTime = Date.now();
  console.log(`\n📤 Submitting prompt: "${selectedPrompt.prompt}"`);
  await submitMessage(page, selectedPrompt.prompt);
  console.log('✅ Prompt submitted');
  
  // Step 8: Monitor processing
  console.log('\n⏳ Monitoring processing state...');
  let checkCount = 0;
  const maxChecks = 120; // 2 minutes worth of checks
  
  while (checkCount < maxChecks) {
    const state = await getProcessingState(page);
    
    if (checkCount % 5 === 0) { // Log every 5 seconds
      console.log(`   [${checkCount}s] Processing: ${state.isProcessing}, Messages: ${state.messageCount}`);
    }
    
    if (!state.isProcessing && state.messageCount >= 2) {
      console.log('✅ Processing complete!');
      break;
    }
    
    await page.waitForTimeout(1000);
    checkCount++;
  }
  
  const duration = Date.now() - startTime;
  
  // Step 9: Get final state
  const finalState = await getProcessingState(page);
  
  console.log('\n📊 Final State:');
  console.log(`   Processing: ${finalState.isProcessing}`);
  console.log(`   Message Count: ${finalState.messageCount}`);
  console.log(`   Conversation ID: ${finalState.conversationId}`);
  
  if (finalState.lastMessageType) {
    console.log(`   Last Message:`);
    console.log(`     - Role: ${finalState.lastMessageType.role}`);
    console.log(`     - Model: ${finalState.lastMessageType.modelUsed || 'N/A'}`);
    console.log(`     - Synthesized: ${finalState.lastMessageType.isSynthesized}`);
    console.log(`     - Grade Matrix: ${finalState.lastMessageType.isGradeMatrix}`);
  }
  
  if (finalState.localGradeState) {
    console.log(`   Grade State:`);
    console.log(`     - Has Grades: ${finalState.localGradeState.hasGrades}`);
    console.log(`     - Grade Count: ${finalState.localGradeState.gradeCount}`);
    console.log(`     - Complete: ${finalState.localGradeState.isComplete}`);
  }
  
  // Step 10: Take final screenshot
  await takeScreenshot(page, 'demo-final-state');
  console.log('\n📸 Final screenshot captured');
  
  // Step 11: Results summary
  console.log('\n' + '='.repeat(80));
  console.log('📈 TEST RESULTS');
  console.log('='.repeat(80));
  console.log(`Config: ${config.name}`);
  console.log(`Prompt: ${selectedPrompt.id} (${selectedPrompt.category})`);
  console.log(`Duration: ${(duration / 1000).toFixed(2)}s`);
  console.log(`Messages: ${finalState.messageCount}`);
  console.log(`Status: ${finalState.isProcessing ? '⚠️  Still Processing' : '✅ Complete'}`);
  console.log('='.repeat(80) + '\n');
  
  // Step 12: Assertions
  expect(finalState.messageCount).toBeGreaterThanOrEqual(2);
  expect(finalState.isProcessing).toBe(false);
  expect(finalState.conversationId).toBeTruthy();
});

/**
 * DEMO: First config with multiple random prompts
 */
test('DEMO: First config with 3 random prompts', async ({ page }) => {
  console.log('\n' + '='.repeat(80));
  console.log('🎬 DEMO: Multiple Prompts Test');
  console.log('='.repeat(80));
  
  const config = standardConfigs[0];
  const prompts = getRandomPrompts(3);
  
  console.log(`\n📋 Testing ${prompts.length} random prompts with: ${config.name}`);
  
  // Navigate once
  const urlParams = configToUrlParams(config);
  await page.goto(`/?${urlParams}`);
  await waitForAppReady(page);
  
  const results: Array<{
    id: string;
    category: string;
    prompt: string;
    duration: number;
    messageCount: number;
    success: boolean;
  }> = [];
  
  // Test each prompt
  for (let i = 0; i < prompts.length; i++) {
    const prompt = prompts[i];
    
    console.log(`\n${'─'.repeat(80)}`);
    console.log(`📝 Test ${i + 1}/${prompts.length}: ${prompt.id}`);
    console.log(`   Category: ${prompt.category}`);
    console.log(`   Prompt: "${prompt.prompt}"`);
    
    const startTime = Date.now();
    
    // Submit
    await submitMessage(page, prompt.prompt);
    
    // Wait for completion
    const success = await waitForProcessingComplete(page, {
      timeout: 120000,
      expectedMessageCount: (i + 1) * 2, // Account for previous messages
    });
    
    const duration = Date.now() - startTime;
    const state = await getProcessingState(page);
    
    results.push({
      id: prompt.id,
      category: prompt.category,
      prompt: prompt.prompt,
      duration,
      messageCount: state.messageCount,
      success,
    });
    
    console.log(`   ${success ? '✅' : '❌'} Duration: ${(duration / 1000).toFixed(2)}s`);
    console.log(`   Messages: ${state.messageCount}`);
    
    // Brief pause between prompts
    if (i < prompts.length - 1) {
      await page.waitForTimeout(2000);
    }
  }
  
  // Summary
  console.log('\n' + '='.repeat(80));
  console.log('📈 BATCH RESULTS SUMMARY');
  console.log('='.repeat(80));
  
  const successCount = results.filter(r => r.success).length;
  const totalDuration = results.reduce((sum, r) => sum + r.duration, 0);
  const avgDuration = totalDuration / results.length;
  
  console.log(`\nOverall:`);
  console.log(`  Total Tests: ${results.length}`);
  console.log(`  Successful: ${successCount}/${results.length} (${((successCount/results.length)*100).toFixed(1)}%)`);
  console.log(`  Total Time: ${(totalDuration / 1000).toFixed(2)}s`);
  console.log(`  Avg Time: ${(avgDuration / 1000).toFixed(2)}s per prompt`);
  
  console.log(`\nDetailed Results:`);
  results.forEach((r, i) => {
    const status = r.success ? '✅' : '❌';
    console.log(`  ${i + 1}. ${status} ${r.id} (${r.category})`);
    console.log(`     "${r.prompt.substring(0, 60)}${r.prompt.length > 60 ? '...' : ''}"`);
    console.log(`     ${(r.duration / 1000).toFixed(2)}s, ${r.messageCount} messages`);
  });
  
  console.log('='.repeat(80) + '\n');
  
  // Assert all succeeded
  expect(successCount).toBe(results.length);
});

