import { test, expect } from '@playwright/test';
import {
  waitForAppReady,
  submitMessage,
  waitForProcessingComplete,
  getProcessingState,
  startNewConversation,
  takeScreenshot,
} from './helpers/testHelpers';
import { testPrompts, getTwoTurnPrompts } from './fixtures/testPrompts';
import { standardConfigs, configToUrlParams, type TestConfig } from './fixtures/testConfigs';

/**
 * Batch test harness: Tests multiple prompts across various configurations
 * 
 * This suite runs comprehensive tests covering:
 * - Different model counts (T=1, 3, 5)
 * - Different priorities (speed, balance, intelligence)
 * - Different features (selfeval, txt, web grounding)
 * - Various prompt types (factual, creative, reasoning, etc.)
 */

interface TestResult {
  configId: string;
  promptId: string;
  success: boolean;
  messageCount: number;
  duration: number;
  error?: string;
  hasSynthesis?: boolean;
  hasGradeMatrix?: boolean;
}

const testResults: TestResult[] = [];

/**
 * Helper to run a single test case
 */
async function runTestCase(
  page: any,
  config: TestConfig,
  promptId: string,
  promptText: string,
  followUp?: string
): Promise<TestResult> {
  const startTime = Date.now();
  
  try {
    console.log(`\n🧪 Testing: ${config.name} | Prompt: ${promptId}`);
    
    // Navigate with config parameters
    const urlParams = configToUrlParams(config);
    await page.goto(`/?${urlParams}`);
    await waitForAppReady(page);
    
    // Submit first prompt
    await submitMessage(page, promptText);
    
    // Wait for processing
    let success = await waitForProcessingComplete(page, {
      timeout: 180000, // 3 minutes
      waitForSynthesis: config.targetCount > 1,
    });
    
    if (!success) {
      throw new Error('Timeout waiting for first prompt response');
    }
    
    let state = await getProcessingState(page);
    const messageCountAfterFirst = state.messageCount;
    
    // If there's a follow-up, submit it
    if (followUp) {
      await page.waitForTimeout(2000);
      await submitMessage(page, followUp);
      
      success = await waitForProcessingComplete(page, {
        timeout: 180000,
        expectedMessageCount: messageCountAfterFirst + 2,
        waitForSynthesis: config.targetCount > 1,
      });
      
      if (!success) {
        throw new Error('Timeout waiting for follow-up response');
      }
      
      state = await getProcessingState(page);
    }
    
    const duration = Date.now() - startTime;
    
    const result: TestResult = {
      configId: config.id,
      promptId,
      success: true,
      messageCount: state.messageCount,
      duration,
      hasSynthesis: state.lastMessageType?.isSynthesized,
      hasGradeMatrix: state.lastMessageType?.isGradeMatrix,
    };
    
    console.log(`✅ Success: ${duration}ms, ${state.messageCount} messages`);
    
    return result;
    
  } catch (error) {
    const duration = Date.now() - startTime;
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    
    console.error(`❌ Failed: ${errorMessage}`);
    await takeScreenshot(page, `error-${config.id}-${promptId}`);
    
    return {
      configId: config.id,
      promptId,
      success: false,
      messageCount: 0,
      duration,
      error: errorMessage,
    };
  }
}

/**
 * Standard configuration tests
 * Tests all standard configs with a subset of prompts
 */
test.describe('Batch Tests - Standard Configurations', () => {
  // Test each standard config with first 3 prompts
  for (const config of standardConfigs) {
    test(`Config: ${config.name}`, async ({ page }) => {
      const promptsToTest = testPrompts.slice(0, 3);
      
      for (const prompt of promptsToTest) {
        const result = await runTestCase(
          page,
          config,
          prompt.id,
          prompt.prompt,
          prompt.followUp
        );
        
        testResults.push(result);
        
        // Verify success
        expect(result.success).toBe(true);
        
        // Verify message count makes sense
        expect(result.messageCount).toBeGreaterThanOrEqual(2);
        
        // Verify synthesis for multi-model configs
        if (config.targetCount > 1) {
          expect(result.hasSynthesis).toBe(true);
        }
      }
    });
  }
});

/**
 * Two-turn conversation tests
 * Tests conversation context retention
 */
test.describe('Batch Tests - Two-Turn Conversations', () => {
  const twoTurnPrompts = getTwoTurnPrompts();
  const config = standardConfigs[2]; // Use triple-balanced config
  
  for (const prompt of twoTurnPrompts) {
    test(`Two-turn: ${prompt.id}`, async ({ page }) => {
      const result = await runTestCase(
        page,
        config,
        prompt.id,
        prompt.prompt,
        prompt.followUp
      );
      
      testResults.push(result);
      
      expect(result.success).toBe(true);
      // Should have at least 4 messages: user1, responses1, user2, responses2
      expect(result.messageCount).toBeGreaterThanOrEqual(4);
    });
  }
});

/**
 * Category-specific tests
 * Tests different prompt categories with appropriate configs
 */
test.describe('Batch Tests - By Category', () => {
  test('Factual prompts - Speed priority', async ({ page }) => {
    const config = standardConfigs[0]; // Single model, speed
    const factualPrompts = testPrompts.filter(p => p.category === 'factual');
    
    for (const prompt of factualPrompts) {
      const result = await runTestCase(page, config, prompt.id, prompt.prompt);
      testResults.push(result);
      expect(result.success).toBe(true);
    }
  });
  
  test('Reasoning prompts - Intelligence priority', async ({ page }) => {
    const config = standardConfigs[1]; // Single model, intelligence
    const reasoningPrompts = testPrompts.filter(p => p.category === 'reasoning');
    
    for (const prompt of reasoningPrompts) {
      const result = await runTestCase(page, config, prompt.id, prompt.prompt);
      testResults.push(result);
      expect(result.success).toBe(true);
    }
  });
  
  test('Creative prompts - Triple model', async ({ page }) => {
    const config = standardConfigs[2]; // Triple balanced
    const creativePrompts = testPrompts.filter(p => p.category === 'creative');
    
    for (const prompt of creativePrompts) {
      const result = await runTestCase(page, config, prompt.id, prompt.prompt);
      testResults.push(result);
      expect(result.success).toBe(true);
    }
  });
});

/**
 * Self-eval and TxT tests
 * Tests advanced grading features
 */
test.describe('Batch Tests - Advanced Features', () => {
  test('Self-eval enabled', async ({ page }) => {
    const config = standardConfigs[3]; // Triple with selfeval
    const prompt = testPrompts[0];
    
    const result = await runTestCase(page, config, prompt.id, prompt.prompt);
    testResults.push(result);
    
    expect(result.success).toBe(true);
    expect(result.hasSynthesis).toBe(true);
  });
  
  test('TxT (tournament) enabled', async ({ page }) => {
    const config = standardConfigs[4]; // Triple with TxT
    const prompt = testPrompts[0];
    
    const result = await runTestCase(page, config, prompt.id, prompt.prompt);
    testResults.push(result);
    
    expect(result.success).toBe(true);
    // TxT should generate more grades
    expect(result.messageCount).toBeGreaterThanOrEqual(2);
  });
});

/**
 * Results summary test
 * Runs at the end to summarize all test results
 */
test.describe.serial('Test Results Summary', () => {
  test('Generate summary report', async () => {
    console.log('\n' + '='.repeat(80));
    console.log('BATCH TEST RESULTS SUMMARY');
    console.log('='.repeat(80));
    
    const totalTests = testResults.length;
    const successfulTests = testResults.filter(r => r.success).length;
    const failedTests = totalTests - successfulTests;
    const successRate = ((successfulTests / totalTests) * 100).toFixed(2);
    
    console.log(`\nTotal Tests: ${totalTests}`);
    console.log(`Successful: ${successfulTests} (${successRate}%)`);
    console.log(`Failed: ${failedTests}`);
    
    if (testResults.length > 0) {
      const avgDuration = testResults.reduce((sum, r) => sum + r.duration, 0) / testResults.length;
      const maxDuration = Math.max(...testResults.map(r => r.duration));
      const minDuration = Math.min(...testResults.map(r => r.duration));
      
      console.log(`\nDuration Stats:`);
      console.log(`  Average: ${(avgDuration / 1000).toFixed(2)}s`);
      console.log(`  Min: ${(minDuration / 1000).toFixed(2)}s`);
      console.log(`  Max: ${(maxDuration / 1000).toFixed(2)}s`);
    }
    
    // Group by config
    const byConfig = new Map<string, TestResult[]>();
    testResults.forEach(r => {
      if (!byConfig.has(r.configId)) {
        byConfig.set(r.configId, []);
      }
      byConfig.get(r.configId)!.push(r);
    });
    
    console.log(`\nResults by Configuration:`);
    byConfig.forEach((results, configId) => {
      const successful = results.filter(r => r.success).length;
      const total = results.length;
      console.log(`  ${configId}: ${successful}/${total} passed`);
    });
    
    if (failedTests > 0) {
      console.log(`\nFailed Tests:`);
      testResults.filter(r => !r.success).forEach(r => {
        console.log(`  - ${r.configId} | ${r.promptId}: ${r.error}`);
      });
    }
    
    console.log('\n' + '='.repeat(80));
    
    // Assert overall success rate
    expect(successRate).toBeGreaterThan(90); // Require 90%+ success rate
  });
});

