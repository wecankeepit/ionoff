import { test, expect } from '@playwright/test';
import {
  waitForAppReady,
  waitForProcessingComplete,
  getProcessingState,
} from './helpers/testHelpers';

interface BatchConfig {
  active: boolean;
  aisSetting: number;
  batchSize: number;
  description: string;
  humanMeetsPRFilter: number;
  name: string;
  prioritizeSetting: string;
  reasoningSetting: string;
  selfevalSetting: boolean;
  txtSetting: boolean;
  usageCount: number;
  webGroundingSetting: boolean;
}

interface HumanDatasetPair {
  sessionId: string;
  cardId: string;
  prompt: string;
  response: string;
  sessionTitle?: string;
  hmaicbTimestamp?: string; // ISO timestamp from human-meets-ai-chatbot collection
}

/**
 * Get batch test configuration (hardcoded from Firestore config)
 */
function getBatchConfig(): BatchConfig {
  return {
    active: true,
    aisSetting: 3,
    batchSize: 20, // Twenty-run batch: 10 speed + 10 intelligence with prompts 1-10 (Card IDs: 1334, 1179, 1337, 6187, 1068, 1097, 1352, 1629, 1483, 4975)
    description: 'twenty-run batch test config (speed vs intelligence)',
    humanMeetsPRFilter: 1,
    name: 'first-batch-test',
    prioritizeSetting: 'speed',
    reasoningSetting: 'default',
    selfevalSetting: true, // IMPORTANT: Self-eval must be ON
    txtSetting: false,
    usageCount: 20,
    webGroundingSetting: true,
  };
}

/**
 * Fetch test pairs with real HMAICB timestamps from Firestore
 */
async function getTestPairs(): Promise<HumanDatasetPair[]> {
  const admin = require('firebase-admin');
  if (!admin.apps.length) {
    admin.initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID || 'your-firebase-project-id' });
  }
  const db = admin.firestore();
  
  const cardIds = ['1334', '1179', '1337', '6187', '1068', '1097', '1352', '1629', '1483', '4975']; // Selected prompts: new 1,2,3,5,7,10,12,14,15 + old 4975
  const pairs: HumanDatasetPair[] = [];
  
  for (const cardId of cardIds) {
    try {
      const docId = `baseline-${cardId}`;
      const doc = await db.collection('human-meets-ai-chatbot').doc(docId).get();
      
      if (doc.exists) {
        const data = doc.data();
        
        // Parse timestamp from string format "YYYYMMDD_HHMM"
        let hmaicbTimestamp = new Date().toISOString(); // fallback
        if (data?.timestamp && typeof data.timestamp === 'string') {
          const match = data.timestamp.match(/^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})$/);
          if (match) {
            const [, year, month, day, hour, minute] = match;
            hmaicbTimestamp = new Date(
              parseInt(year),
              parseInt(month) - 1, // JS months are 0-indexed
              parseInt(day),
              parseInt(hour),
              parseInt(minute)
            ).toISOString();
          }
        }
        
        pairs.push({
          sessionId: cardId,
          cardId: cardId,
          prompt: data?.prompt || '',
          response: data?.response || '',
          sessionTitle: data?.sessionTitle || `Session ${cardId}`,
          hmaicbTimestamp
        });
      }
    } catch (error) {
      console.error(`Error fetching data for card ${cardId}:`, error);
    }
  }
  
  return pairs;
}

/**
 * Trigger a conversation (navigate and auto-submit, but don't wait for completion)
 * Returns the conversation ID if we can extract it, or null
 */
async function triggerConversation(
  page: any,
  config: BatchConfig,
  pair: HumanDatasetPair,
  conversationNumber: number,
  totalConversations: number,
  batchRunID: string
): Promise<string | null> {
  try {
    // Capture only critical browser console logs (remove existing listener first to avoid duplicates)
    page.removeAllListeners('console');
    page.on('console', (msg: any) => {
      const text = msg.text();
      // Only show critical submission events, not verbose polling/checking logs
      if (text.includes('📤 Calling handleSendMessage NOW') || 
          (text.includes('handleSendMessage') && text.includes('✅ isSendingMessageRef set to true'))) {
        console.log(`   [BROWSER] ${text}`);
      }
    });
    
    console.log(`\n🚀 Triggering Conversation ${conversationNumber}/${totalConversations}`);
    console.log(`   Priority: ${config.prioritizeSetting}`);
    console.log(`   Session: ${pair.sessionTitle || pair.sessionId}`);
    console.log(`   Card ID: ${pair.cardId}`);
    console.log(`   Prompt: ${pair.prompt.substring(0, 60)}...`);
    
    // Build URL with all parameters (including prompt and human response)
    const params = new URLSearchParams({
      targetCount: config.aisSetting.toString(),
      prioritize: config.prioritizeSetting,
      reasoningEffort: config.reasoningSetting,
      webEnabled: config.webGroundingSetting.toString(),
      selfEvalEnabled: config.selfevalSetting.toString(), // IMPORTANT: Self-eval ON
      txtEnabled: config.txtSetting.toString(),
      prompt: pair.prompt,
      humanResponse: pair.response,
    });
    params.set('plusHumanEnabled', 'true');
    params.set('testMode', 'true');
    params.set('batchRunID', batchRunID); // NEW: Link conversations from same batch run
    params.set('published', 'true'); // NEW: Batch test conversations are published by default
    
    // Add HMAICB timestamp if available
    if (pair.hmaicbTimestamp) {
      params.set('hmaicbTimestamp', pair.hmaicbTimestamp);
    }
    
    // Navigate to URL - the app will auto-submit
    console.log('   🌐 Navigating to URL with auto-submit parameters...');
    await page.goto(`http://localhost:3000/?${params.toString()}`);
    await waitForAppReady(page);
    
    // Wait for auth and initial setup (only for first conversation)
    if (conversationNumber === 1) {
      console.log('   ⏳ Waiting for app initialization (first conversation)...');
      await page.waitForTimeout(8000); // Longer wait for first conversation to allow models to load
    } else {
      await page.waitForTimeout(3000); // Longer wait for subsequent conversations to allow models to load
    }
    
    // Wait for the message to actually be submitted (not just conversation created)
    // This is critical for the first conversation where auto-submit might take longer
    console.log('   ⏳ Waiting for message submission...');
    let submissionAttempts = 0;
    const maxSubmissionAttempts = 15; // Wait up to 15 seconds for submission
    let messageSubmitted = false;
    
    while (submissionAttempts < maxSubmissionAttempts && !messageSubmitted) {
      try {
        const state = await getProcessingState(page);
        // Check if we have at least one message (user message should be submitted)
        if (state.messageCount > 0 || state.isProcessing) {
          messageSubmitted = true;
          console.log(`   ✅ Message submitted (messageCount: ${state.messageCount}, isProcessing: ${state.isProcessing})`);
          break;
        }
      } catch (e) {
        // State not available yet
      }
      await page.waitForTimeout(1000); // Wait 1 second and retry
      submissionAttempts++;
    }
    
    if (!messageSubmitted) {
      console.warn(`   ⚠️  Message submission not detected after ${maxSubmissionAttempts} seconds`);
    }
    
    // Try to get conversation ID from the page state (wait a bit for it to be created)
    let attempts = 0;
    const maxAttempts = 5;
    while (attempts < maxAttempts) {
      try {
        const state = await getProcessingState(page);
        if (state.conversationId) {
          console.log(`   ✅ Conversation triggered: ${state.conversationId}`);
          return state.conversationId;
        }
      } catch (e) {
        // Conversation ID not available yet
      }
      await page.waitForTimeout(1000); // Wait 1 second and retry
      attempts++;
    }
    
    console.log(`   ✅ Conversation triggered (ID will be found via Firestore polling)`);
    return null;
    
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    console.error(`   ❌ Failed to trigger: ${errorMessage}`);
    return null;
  }
}

/**
 * Wait for a conversation to reach end-of-processing (EOP)
 * Tracks and reports progression through: prompt → responses → grades → synthesis → self-eval
 */
async function waitForConversationComplete(
  conversationId: string,
  conversationNumber: number,
  totalConversations: number,
  completionCounter: { count: number },
  timeout: number = 600000 // 10 minutes default
): Promise<boolean> {
  const admin = require('firebase-admin');
  if (!admin.apps.length) {
    admin.initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID || 'your-firebase-project-id' });
  }
  const db = admin.firestore();
  
  const startTime = Date.now();
  const pollInterval = 3000; // Check every 3 seconds
  
  // Track state transitions (to avoid duplicate logging)
  const states = {
    prompt: false,           // User message submitted
    responses: false,        // AI responses generated (need 3)
    grades: false,           // Peer grades complete
    synthesis: false,        // Synthesis complete
    selfEval: false          // Self-eval complete (EOP)
  };
  
  const expectedResponseCount = 3; // Based on aisSetting
  
  while (Date.now() - startTime < timeout) {
    try {
      // Check conversation document
      const convDoc = await db.collection('conversations').doc(conversationId).get();
      if (!convDoc.exists) {
        await new Promise(resolve => setTimeout(resolve, pollInterval));
        continue;
      }
      
      // Get all messages to check state progression
      // Admin SDK always reads from server (no caching)
      const messagesSnapshot = await db.collection('conversations')
        .doc(conversationId)
        .collection('messages')
        .get();
      
      const messages = messagesSnapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      }));
      
      // State 1: PROMPT - Check if user message exists
      const hasUserMessage = messages.some((m: any) => m.role === 'user');
      if (hasUserMessage && !states.prompt) {
        states.prompt = true;
        console.log(`   [${conversationNumber}/${totalConversations}] 📝 PROMPT: Conversation ${conversationNumber} prompt submitted`);
      }
      
      // State 2: RESPONSES - Check if expected number of AI responses exist
      const aiResponses = messages.filter((m: any) => 
        m.role === 'assistant' && 
        m.modelUsed && 
        !m.isSynthesized && 
        !m.isGradingResponse && 
        !m.isExtractionResponse && 
        !m.isCostSummary && 
        !m.isGradeMatrix && 
        !m.isDebugInfo &&
        !m.synthesisVariant
      );
      if (aiResponses.length >= expectedResponseCount && !states.responses) {
        states.responses = true;
        console.log(`   [${conversationNumber}/${totalConversations}] 🤖 RESPONSES: ${aiResponses.length} AI responses generated`);
      }
      
      // State 3: GRADES - Check if peer grades exist (grades with isSelfEval=false)
      const peerGrades = messages.filter((m: any) => 
        (m.isGradingResponse || m.isExtractionResponse || m.isGradeMatrix) && 
        m.isSelfEval !== true
      );
      // We expect at least some grades (collabograde responses or extraction responses)
      // Check for grade matrix as definitive indicator of grading complete
      const hasGradeMatrix = messages.some((m: any) => m.isGradeMatrix === true);
      if (hasGradeMatrix && !states.grades) {
        states.grades = true;
        console.log(`   [${conversationNumber}/${totalConversations}] 📊 GRADES: Peer grading complete (${peerGrades.length} grade messages)`);
      }
      
      // State 4: SYNTHESIS - Check if synthesis message exists
      const hasSynthesis = messages.some((m: any) => 
        m.isSynthesized === true && 
        !m.synthesisVariant
      );
      if (hasSynthesis && !states.synthesis) {
        states.synthesis = true;
        console.log(`   [${conversationNumber}/${totalConversations}] 🔄 SYNTHESIS: Synthesis complete`);
      }
      
      // State 5: SELF-EVAL - Check if self-eval message exists (EOP)
      const hasSelfEval = messages.some((m: any) => m.isSelfEval === true);
      if (hasSelfEval && !states.selfEval) {
        states.selfEval = true;
        completionCounter.count++;
        const currentCount = completionCounter.count;
        const elapsedMinutes = (Date.now() - startTime) / 60000;
        const timeoutMinutes = timeout / 60000;
        const percentOfTimeout = Math.min(100, (elapsedMinutes / timeoutMinutes) * 100);
        console.log(
          `   [${conversationNumber}/${totalConversations}] ✅ SELF-EVAL: Complete (EOP reached) ` +
          `[${currentCount}/${totalConversations} total] ` +
          `(${elapsedMinutes.toFixed(1)}m/${timeoutMinutes.toFixed(0)}m, ${percentOfTimeout.toFixed(0)}%)`
        );
        return true;
      }
      
      // Still processing - check again after poll interval
      await new Promise(resolve => setTimeout(resolve, pollInterval));
      
    } catch (error) {
      console.error(`   ⚠️  Error checking conversation ${conversationNumber}: ${error instanceof Error ? error.message : 'Unknown'}`);
      await new Promise(resolve => setTimeout(resolve, pollInterval));
    }
  }
  
  // Timeout reached - report final state
  const elapsedMinutes = (Date.now() - startTime) / 60000;
  const timeoutMinutes = timeout / 60000;
  const currentStates = Object.entries(states)
    .filter(([_, reached]) => reached)
    .map(([state, _]) => state.toUpperCase())
    .join(' → ');
  
  console.log(
    `   [${conversationNumber}/${totalConversations}] ❌ TIMEOUT ` +
    `(${elapsedMinutes.toFixed(1)}m/${timeoutMinutes.toFixed(0)}m) ` +
    `Reached: ${currentStates || 'none'}`
  );
  return false;
}

/**
 * Main batch test - Near-parallel execution
 */
      test.describe('First Batch Test - Human Meets AI', () => {
        test('Run batch-20: 20 conversations (10 speed + 10 intelligence with same 10 prompts) in near-parallel', async ({ browser }) => {
          // Set overall test timeout to 20 minutes (1200000ms) - more time for 20 conversations
          test.setTimeout(20 * 60 * 1000);
          
          // Track test start time from the very beginning
          const testStartTime = Date.now();
          const overallTimeout = 20 * 60 * 1000; // 20 minutes total
          
          console.log('\n' + '='.repeat(80));
          console.log('BATCH TEST: 20 Conversations with +Human Self-Eval (10 Speed + 10 Intelligence)');
          console.log('  Prompts 1-10 from random selection (Card IDs: 1334, 1179, 1337, 6187, 1068, 1097, 1352, 1629, 1483, 4975)');
          console.log('  First 10: Speed priority');
          console.log('  Next 10: Intelligence priority (same prompts)');
          console.log('='.repeat(80));

    // 0. Generate batch run ID for this test run
    const batchRunID = `batch-${Date.now()}`;
    console.log(`\n🔑 Batch Run ID: ${batchRunID}`);
    console.log(`   Use this ID to identify conversations from this batch test run`);
    
    // 1. Load configuration
    console.log('\n📋 Step 1: Loading batch configuration...');
    const baseConfig = getBatchConfig();
    console.log(`✅ Config loaded: ${baseConfig.description}`);
    console.log(`   AIs: ${baseConfig.aisSetting}`);
    console.log(`   Self-eval: ${baseConfig.selfevalSetting} ✅ (MUST BE ON)`);
    console.log(`   TxT: ${baseConfig.txtSetting}`);
    console.log(`   Web grounding: ${baseConfig.webGroundingSetting}`);
    
          // 2. Load test pairs from Firestore with real HMAICB timestamps
          console.log(`\n📊 Step 2: Loading test pairs from Firestore...`);
          const testPairs = await getTestPairs();
          console.log(`✅ Loaded ${testPairs.length} test pairs (first 10 random prompts) with real timestamps`);

          // 3. Trigger 20 conversations in near-parallel (separate browser contexts/windows)
          console.log(`\n🚀 Step 3: Creating separate browser contexts for each conversation...`);
          console.log(`   Each conversation runs in its own browser window (no tab throttling)`);
          
          const conversationConfigs: Array<{pair: HumanDatasetPair, config: BatchConfig, number: number}> = [];

          // Prepare conversation configs: 10 speed + 10 intelligence (same prompts)
          // First 10: Speed priority
          for (let i = 0; i < 10 && i < testPairs.length; i++) {
            conversationConfigs.push({
              pair: testPairs[i],
              config: { ...baseConfig, prioritizeSetting: 'speed' },
              number: i + 1
            });
          }
          // Next 10: Intelligence priority (same prompts)
          for (let i = 0; i < 10 && i < testPairs.length; i++) {
            conversationConfigs.push({
              pair: testPairs[i],
              config: { ...baseConfig, prioritizeSetting: 'intelligence' },
              number: i + 11
            });
          }
    
    // Create separate PERSISTENT browser CONTEXTS for each conversation (separate windows)
    // Using launchPersistentContext instead of newContext so browsers stay open after Playwright exits
    // This prevents tab throttling since each context runs independently
    // Each context will open as a separate visible browser window that survives test completion
    const browserType = browser.browserType();
    const path = require('path');
    const os = require('os');
    
    console.log(`\n📑 Creating ${conversationConfigs.length} persistent browser contexts (separate windows)...`);
    console.log(`   ⚠️  These browsers will stay open after the test completes!`);
    
    const contexts = await Promise.all(
      conversationConfigs.map(async (config, index) => {
        // Create a unique user data directory for each persistent context
        const userDataDir = path.join(os.tmpdir(), `playwright-persistent-context-${Date.now()}-${index}`);
        
        // Use launchPersistentContext to create browsers that survive after Playwright exits
        const context = await browserType.launchPersistentContext(userDataDir, {
          viewport: { width: 1280, height: 720 },
          headless: false, // Always show browsers in persistent mode for inspection
          // Note: In headed mode, persistent contexts will stay open after test completion
        });
        
        // Set window title to identify which conversation it is
        const page = context.pages()[0] || await context.newPage();
        await page.addInitScript((convNum) => {
          document.title = `Batch Conversation ${convNum}`;
        }, index + 1);
        
        return { context, page };
      })
    );
    
    // Extract pages and contexts separately for later cleanup
    const pages = contexts.map(c => c.page);
    const persistentContexts = contexts.map(c => c.context);
    
    console.log(`✅ ${pages.length} persistent contexts/pages created (separate windows, no tab throttling)`);
    console.log(`   💡 Browsers will stay open after test completion for inspection`);
    console.log(`   💡 Close them manually when done, or they'll close when you close the window`);
    
    // Trigger conversations in near-parallel (staggered with 2-second delays to avoid overload)
    console.log(`\n🚀 Triggering all ${conversationConfigs.length} conversations in near-parallel...`);
    console.log(`   Staggered with 2-second delays to avoid system overload`);
    
    const conversationIds: (string | null)[] = [];
    
    for (let i = 0; i < conversationConfigs.length; i++) {
      const { pair, config, number } = conversationConfigs[i];
      const convId = await triggerConversation(pages[i], config, pair, number, conversationConfigs.length, batchRunID);
      conversationIds.push(convId);
      
      // Wait 2 seconds before triggering next conversation (except for the last one)
      if (i < conversationConfigs.length - 1) {
        console.log(`   ⏳ Waiting 2 seconds before triggering next conversation...`);
        await pages[0].waitForTimeout(2000);
      }
    }
    
          console.log(`\n✅ All ${conversationConfigs.length} conversations triggered (near-parallel with staggered delays)`);
          console.log(`   Conversation IDs: ${conversationIds.filter(id => id).map(id => id?.substring(0, 20)).join(', ')}`);
    
    // 4. Wait for all conversations to reach end-of-processing (EOP)
    // If we don't have all conversation IDs, find them via Firestore
    const finalConversationIds: string[] = [];
    
    // Shared completion counter to track progress
    const completionCounter = { count: 0 };
    
    console.log(`\n⏳ Step 4: Monitoring all conversations for EOP completion...`);
    const timeout = 10 * 60 * 1000; // 10 minutes per conversation (individual timeout)
    
    // Wait a bit for all conversations to be created, then find them
    console.log(`   ⏳ Waiting 5 seconds for all conversations to be created...`);
    await pages[0].waitForTimeout(5000); // Use first page for timing
    
    // Find conversations by matching prompts
    const admin = require('firebase-admin');
    if (!admin.apps.length) {
      admin.initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID || 'your-firebase-project-id' });
    }
    const db = admin.firestore();
    
    console.log(`   🔍 Finding conversation IDs in Firestore...`);
    
    // Use batchRunID to reliably find all conversations from this batch test run
    const batchSnapshot = await db.collection('conversations')
      .where('batchRunID', '==', batchRunID)
      .where('active', '==', true)
      .get();
    
    console.log(`   Found ${batchSnapshot.size} conversations with batchRunID: ${batchRunID}`);
    
    if (batchSnapshot.size < conversationConfigs.length) {
      console.warn(`   ⚠️  Expected ${conversationConfigs.length} conversations but found ${batchSnapshot.size}`);
      console.warn(`   This might indicate some conversations weren't created yet or were created with different batchRunID`);
    }
    
    // Match conversations to prompts (in order)
    const usedIds = new Set<string>(); // Track IDs we've already matched
    
    for (let i = 0; i < conversationConfigs.length; i++) {
      const { pair, config } = conversationConfigs[i];
      let foundId: string | null = null;
      
      // If we already have the ID from triggering, verify it's in the batch
      if (conversationIds[i]) {
        const existingDoc = batchSnapshot.docs.find(doc => doc.id === conversationIds[i]);
        if (existingDoc) {
        foundId = conversationIds[i];
        if (foundId) {
          usedIds.add(foundId);
        }
        }
      }
      
      // If not found yet, match by prompt within the batch
      if (!foundId) {
        for (const doc of batchSnapshot.docs) {
          if (usedIds.has(doc.id)) {
            continue; // Skip already matched conversations
          }
          
          try {
            // Check if prompt matches
            const messagesSnapshot = await doc.ref.collection('messages')
              .where('role', '==', 'user')
              .limit(1)
              .get();
            
            if (!messagesSnapshot.empty) {
              const userMessage = messagesSnapshot.docs[0].data();
              if (userMessage.content === pair.prompt) {
                foundId = doc.id;
                if (foundId) {
                  usedIds.add(foundId);
                }
                break;
              }
            }
          } catch (e) {
            // Skip this conversation
          }
        }
      }
      
      if (foundId) {
        finalConversationIds.push(foundId);
        console.log(`   ✅ Conversation ${i + 1} ID: ${foundId.substring(0, 20)}... (${config.prioritizeSetting})`);
      } else {
        console.warn(`   ⚠️  Could not find conversation ID for conversation ${i + 1}`);
        finalConversationIds.push(''); // Placeholder
      }
    }
    
    console.log(`   Waiting for all ${finalConversationIds.length} conversations to reach end-of-processing (self-eval complete)\n`);
    
    // Wait for all conversations to complete with overall timeout
    // Calculate remaining time based on elapsed time since test start
    const elapsedTime = Date.now() - testStartTime;
    const remainingTime = Math.max(overallTimeout - elapsedTime, 60000); // At least 1 minute remaining
    
    console.log(`\n⏱️  Elapsed time so far: ${(elapsedTime / 60000).toFixed(1)} minutes`);
    console.log(`   Remaining time: ${(remainingTime / 60000).toFixed(1)} minutes`);
    
    // Create a timeout promise that will force exit if overall timeout is reached
    const timeoutPromise = new Promise<boolean[]>((resolve) => {
      setTimeout(() => {
        const totalElapsed = Date.now() - testStartTime;
        console.log(`\n⚠️  Overall timeout of ${(overallTimeout / 60000).toFixed(0)} minutes reached (${(totalElapsed / 60000).toFixed(1)} minutes elapsed)`);
        console.log(`   Forcing test completion - some conversations may not have finished`);
        resolve(finalConversationIds.map(() => false));
      }, remainingTime);
    });
    
    const completionPromises = finalConversationIds
      .map((convId, index) => {
        if (!convId || convId === '') {
          // Return a promise that immediately resolves to false for missing IDs
          return Promise.resolve(false);
        }
        // Pass conversation number (1-indexed), total count, and completion counter
        return waitForConversationComplete(
          convId, 
          index + 1, // Conversation number (1-based)
          finalConversationIds.length, // Total conversations
          completionCounter,
          timeout
        );
      });
    
    // Wait for all to complete with overall timeout protection
    let results: boolean[];
    try {
      results = await Promise.race([
        Promise.all(completionPromises),
        timeoutPromise
      ]);
    } catch (error) {
      console.error('\n❌ Error waiting for conversations:', error instanceof Error ? error.message : 'Unknown error');
      results = finalConversationIds.map(() => false);
    }
    
    const successful = results.filter(r => r).length;
    const failed = results.length - successful;
    
    // Log elapsed time and final count
    const totalElapsed = Date.now() - testStartTime;
    console.log(`\n⏱️  Total test time: ${(totalElapsed / 60000).toFixed(1)} minutes`);
    console.log(`   Final completion count: ${successful}/${finalConversationIds.length} conversations reached EOP`);
    
          // 5. Summary
          console.log('\n' + '='.repeat(80));
          console.log('BATCH TEST RESULTS');
          console.log('='.repeat(80));

          // Show results for all 20 conversations
          // First 10: Speed priority
          for (let i = 0; i < 10 && i < results.length; i++) {
            const cardId = testPairs[i]?.cardId || `Unknown`;
            const sessionTitle = testPairs[i]?.sessionTitle || 'No Title';
            console.log(`\nPrompt ${i + 1} (Card ${cardId}):`);
            console.log(`   Conversation ${i + 1} (Speed): ${results[i] ? '✅ Complete' : '❌ Timeout/Failed'}`);
            if (i + 10 < results.length) {
              console.log(`   Conversation ${i + 11} (Intelligence): ${results[i + 10] ? '✅ Complete' : '❌ Timeout/Failed'}`);
            }
          }

          console.log(`\nTotal: ${results.length} conversations`);
          console.log(`Successful: ${successful} (${((successful / results.length) * 100).toFixed(1)}%)`);
          console.log(`Failed/Timeout: ${failed}`);

          console.log('\n' + '='.repeat(80));
          console.log('✅ BATCH COMPLETE');
          console.log('='.repeat(80));
          console.log('\n💡 Expected: 20 active conversations in Firestore');
          console.log('   - First 10 with prioritize=speed');
          console.log('   - Next 10 with prioritize=intelligence');
          console.log('   - All with selfEvalEnabled=true (+human enabled)');
          console.log('   - All with webGroundingEnabled=true');
          console.log('   - All with txtEnabled=false');
          console.log('   - Using same 10 prompt/response pairs for both speed and intelligence (Card IDs: 1334, 1179, 1337, 6187, 1068, 1097, 1352, 1629, 1483, 4975)');
          console.log(`   - All with batchRunID=${batchRunID}`);
          console.log('   - Each running in separate browser context (no tab throttling)');
          console.log('\n💡 To view these conversations in the browser:');
          console.log('   1. Open http://localhost:3000 in your browser');
          console.log('   2. Batch test conversations should appear automatically in the sidebar');
          console.log('   3. Look for the "BATCH" indicator next to conversation titles');
          console.log(`   4. All conversations from this run have batchRunID: ${batchRunID}`);
          console.log('\n💡 Alternative: Use admin feature to manually load:');
          console.log('   1. Click the "admin" button (next to TxT toggle)');
          console.log('   2. Enter "10" to see the 10 most recent conversations');
          console.log('   3. Click "Load"\n');

          // CRITICAL: Wait for pending Firestore writes to complete before closing browsers
          // Problem: Test exits after assertion, closing browsers before frontend finishes processing grades
          // Previous Fix: Added 10-second delay, but not enough for all conversations
          // Note: This amplifies issue #1, but issue #1 is the root cause
          // 
          // When self-eval completes, there are still async writes happening for:
          // - Grade documents
          // - Self-eval matrix message  
          // - Synthesis variant messages
          // - Updated conversation metadata
          // Closing contexts immediately can result in zero messages in Firestore!
          // 
          // Current approach: Wait longer (30 seconds) to allow frontend processing to complete
          // In headed mode, browsers stay open so this is less critical
          // In headless mode, we need sufficient delay before closing browsers
          console.log('\n⏳ Waiting 30 seconds for pending Firestore writes and frontend processing to complete...');
          await new Promise(resolve => setTimeout(resolve, 30000));
          console.log('✅ Firestore write and frontend processing delay complete');

          // Check if running in headed mode (detect via process args or env var)
          // Playwright CLI passes --headed flag through process.argv
          const isHeaded = process.argv.some(arg => arg.includes('--headed')) || 
                          process.env.PLAYWRIGHT_HEADED === 'true' ||
                          process.env.CI !== 'true'; // Assume headed if not in CI (heuristic)
          
          // With persistent contexts, browsers will stay open after Playwright exits
          // They don't need to be explicitly closed - they'll remain open for inspection
          // Users can close them manually when done
          console.log('\n👀 PERSISTENT CONTEXTS: Browser windows will remain open after test completion.');
          console.log('   All browser windows are persistent and will stay open even after Playwright exits.');
          console.log('   Each window shows a conversation progressing through:');
          console.log('   PROMPT → RESPONSES → GRADES → SYNTHESIS → SELF-EVAL');
          console.log('\n   💡 Browser windows will stay open after the test completes - close them manually when finished.');
          console.log('   💡 The Playwright process may exit, but browsers will remain open for inspection.');
          
          // Note: We intentionally do NOT close persistent contexts here
          // They will stay open after Playwright exits, allowing you to inspect results
          // Close them manually when done inspecting

          // Assert: All 20 conversations should succeed with separate browser contexts
          console.log('\n📊 Final assertion: Expecting all 20 conversations to succeed');
          console.log(`   Actual result: ${successful} succeeded, ${failed} failed/timeout`);
          console.log(`   Separate browser contexts should eliminate tab throttling`);
          
          // Test will exit gracefully after this assertion (pass or fail)
          // Playwright will automatically exit the process when test completes
          expect(successful).toBe(20);
          
          console.log('\n✅ Test completed - Playwright will exit gracefully');
        });
      });


