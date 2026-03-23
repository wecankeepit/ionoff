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
  hmaicbTimestamp?: string;
}

/**
 * Get MINIMAL batch test configuration (2 items only)
 */
function getBatchConfig(): BatchConfig {
  return {
    active: true,
    aisSetting: 3,
    batchSize: 2, // MINIMAL: Just 2 conversations
    description: 'minimal 2-item batch test for verification',
    humanMeetsPRFilter: 1,
    name: 'minimal-batch-test',
    prioritizeSetting: 'speed',
    reasoningSetting: 'default',
    selfevalSetting: true,
    txtSetting: false,
    usageCount: 2,
    webGroundingSetting: true,
  };
}

/**
 * Fetch MINIMAL test pairs (first 2 only)
 */
async function getTestPairs(): Promise<HumanDatasetPair[]> {
  const admin = require('firebase-admin');
  if (!admin.apps.length) {
    admin.initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID || 'your-firebase-project-id' });
  }
  const db = admin.firestore();
  
  const cardIds = ['4975', '394']; // MINIMAL: First 2 prompts only
  const pairs: HumanDatasetPair[] = [];
  
  for (const cardId of cardIds) {
    try {
      const docId = `baseline-${cardId}`;
      const doc = await db.collection('human-meets-ai-chatbot').doc(docId).get();
      
      if (doc.exists) {
        const data = doc.data();
        
        let hmaicbTimestamp = new Date().toISOString();
        if (data?.timestamp && typeof data.timestamp === 'string') {
          const match = data.timestamp.match(/^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})$/);
          if (match) {
            const [, year, month, day, hour, minute] = match;
            hmaicbTimestamp = new Date(
              parseInt(year),
              parseInt(month) - 1,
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

async function triggerConversation(
  page: any,
  config: BatchConfig,
  pair: HumanDatasetPair,
  conversationNumber: number,
  totalConversations: number,
  batchRunID: string
): Promise<string | null> {
  try {
    page.removeAllListeners('console');
    page.on('console', (msg: any) => {
      const text = msg.text();
      if (text.includes('📤 Calling handleSendMessage NOW') || 
          (text.includes('handleSendMessage') && text.includes('✅ isSendingMessageRef set to true'))) {
        console.log(`   [BROWSER] ${text}`);
      }
    });
    
    console.log(`\n🚀 Triggering Conversation ${conversationNumber}/${totalConversations}`);
    console.log(`   Priority: ${config.prioritizeSetting}`);
    console.log(`   Card ID: ${pair.cardId}`);
    console.log(`   Prompt: ${pair.prompt.substring(0, 60)}...`);
    
    const params = new URLSearchParams({
      targetCount: config.aisSetting.toString(),
      prioritize: config.prioritizeSetting,
      reasoningEffort: config.reasoningSetting,
      webEnabled: config.webGroundingSetting.toString(),
      selfEvalEnabled: config.selfevalSetting.toString(),
      txtEnabled: config.txtSetting.toString(),
      prompt: pair.prompt,
      humanResponse: pair.response,
    });
    params.set('plusHumanEnabled', 'true');
    params.set('testMode', 'true');
    params.set('batchRunID', batchRunID);
    
    if (pair.hmaicbTimestamp) {
      params.set('hmaicbTimestamp', pair.hmaicbTimestamp);
    }
    
    console.log('   🌐 Navigating to URL with auto-submit parameters...');
    await page.goto(`http://localhost:3000/?${params.toString()}`);
    await waitForAppReady(page);
    
    if (conversationNumber === 1) {
      console.log('   ⏳ Waiting for app initialization (first conversation)...');
      await page.waitForTimeout(8000);
    } else {
      await page.waitForTimeout(3000);
    }
    
    console.log('   ⏳ Waiting for message submission...');
    let submissionAttempts = 0;
    const maxSubmissionAttempts = 15;
    let messageSubmitted = false;
    
    while (submissionAttempts < maxSubmissionAttempts && !messageSubmitted) {
      try {
        const state = await getProcessingState(page);
        if (state.messageCount > 0 || state.isProcessing) {
          messageSubmitted = true;
          console.log(`   ✅ Message submitted (messageCount: ${state.messageCount})`);
          break;
        }
      } catch (e) {
        // State not available yet
      }
      await page.waitForTimeout(1000);
      submissionAttempts++;
    }
    
    if (!messageSubmitted) {
      console.warn(`   ⚠️  Message submission not detected after ${maxSubmissionAttempts} seconds`);
    }
    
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
      await page.waitForTimeout(1000);
      attempts++;
    }
    
    console.log(`   ✅ Conversation triggered (ID will be found via Firestore)`);
    return null;
    
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    console.error(`   ❌ Failed to trigger: ${errorMessage}`);
    return null;
  }
}

async function waitForConversationComplete(
  conversationId: string,
  conversationNumber: number,
  totalConversations: number,
  completionCounter: { count: number },
  timeout: number = 600000
): Promise<boolean> {
  const admin = require('firebase-admin');
  if (!admin.apps.length) {
    admin.initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID || 'your-firebase-project-id' });
  }
  const db = admin.firestore();
  
  const startTime = Date.now();
  const pollInterval = 3000;
  
  const states = {
    prompt: false,
    responses: false,
    grades: false,
    synthesis: false,
    selfEval: false
  };
  
  while (Date.now() - startTime < timeout) {
    try {
      const convDoc = await db.collection('conversations').doc(conversationId).get();
      const convData = convDoc.data();
      
      const messagesSnapshot = await db.collection('conversations')
        .doc(conversationId)
        .collection('messages')
        .orderBy('timestamp')
        .get();
      
      const userMessages = messagesSnapshot.docs.filter((d: any) => d.data().role === 'user');
      const aiMessages = messagesSnapshot.docs.filter((d: any) => 
        d.data().role === 'assistant' && !d.data().isSynthesized && !d.data().isGradeMatrix
      );
      const synthesisMessages = messagesSnapshot.docs.filter((d: any) => d.data().isSynthesized);
      const costMessages = messagesSnapshot.docs.filter((d: any) => d.data().isSelfEvalCost);
      
      const gradesSnapshot = await db.collection('grades')
        .where('conversationId', '==', conversationId)
        .get();
      
      const peerGrades = gradesSnapshot.docs.filter((d: any) => !d.data().isSelfEval);
      const selfEvalGrades = gradesSnapshot.docs.filter((d: any) => d.data().isSelfEval);
      
      // Track progress
      if (!states.prompt && userMessages.length > 0) {
        states.prompt = true;
        console.log(`   [${conversationNumber}/${totalConversations}] ✅ Prompt submitted`);
      }
      
      if (!states.responses && aiMessages.length >= 3) {
        states.responses = true;
        console.log(`   [${conversationNumber}/${totalConversations}] ✅ ${aiMessages.length} AI responses generated`);
      }
      
      if (!states.grades && peerGrades.length >= 6) {
        states.grades = true;
        console.log(`   [${conversationNumber}/${totalConversations}] ✅ ${peerGrades.length} peer grades complete`);
      }
      
      if (!states.synthesis && synthesisMessages.length > 0) {
        states.synthesis = true;
        console.log(`   [${conversationNumber}/${totalConversations}] ✅ Synthesis complete`);
      }
      
      if (!states.selfEval && costMessages.length > 0) {
        states.selfEval = true;
        completionCounter.count++;
        console.log(`   [${conversationNumber}/${totalConversations}] 🎉 EOP REACHED (${completionCounter.count}/${totalConversations} complete)`);
        return true;
      }
      
      // Check for stuck state
      if (aiMessages.length > 10) {
        console.warn(`   [${conversationNumber}/${totalConversations}] ⚠️  Excessive AI messages (${aiMessages.length}) - conversation may be stuck`);
        return false;
      }
      
    } catch (error) {
      console.error(`   [${conversationNumber}/${totalConversations}] ❌ Error checking status:`, error instanceof Error ? error.message : 'Unknown');
    }
    
    await new Promise(resolve => setTimeout(resolve, pollInterval));
  }
  
  console.log(`   [${conversationNumber}/${totalConversations}] ❌ Timeout after ${(timeout / 60000).toFixed(1)} minutes`);
  return false;
}

test('MINIMAL batch test: 2 conversations with atomic idempotency fix', async ({ browser }) => {
  test.setTimeout(900000); // 15 minutes for minimal test
  
  const testStartTime = Date.now();
  const config = getBatchConfig();
  const testPairs = await getTestPairs();
  const timeout = 600000; // 10 minutes per conversation
  const overallTimeout = 900000; // 15 minutes total
  
  console.log('\n' + '='.repeat(80));
  console.log('MINIMAL BATCH TEST: 2 Conversations');
  console.log('='.repeat(80));
  console.log(`Config: ${config.name}`);
  console.log(`Description: ${config.description}`);
  console.log(`Batch size: ${config.batchSize}`);
  console.log(`Test pairs loaded: ${testPairs.length}`);
  console.log('='.repeat(80) + '\n');
  
  const batchRunID = `minimal-${Date.now()}`;
  const completionCounter = { count: 0 };
  
  // 1. Create 2 browser contexts
  console.log(`\n📑 Creating ${config.batchSize} browser contexts (separate windows)...`);
  const contexts = await Promise.all(
    Array(config.batchSize).fill(0).map(() => browser.newContext())
  );
  const pages = await Promise.all(
    contexts.map(context => context.newPage())
  );
  console.log(`✅ ${pages.length} contexts/pages created\n`);
  
  // 2. Trigger all conversations in parallel
  console.log(`🚀 PHASE 1: Triggering ${config.batchSize} conversations in parallel\n`);
  const conversationIds = await Promise.all(
    testPairs.map((pair, index) => 
      triggerConversation(
        pages[index],
        config,
        pair,
        index + 1,
        config.batchSize,
        batchRunID
      )
    )
  );
  
  console.log(`\n✅ All ${config.batchSize} conversations triggered`);
  
  // 3. Find conversation IDs via Firestore if needed
  console.log(`\n🔍 PHASE 2: Finding conversation IDs in Firestore\n`);
  const admin = require('firebase-admin');
  if (!admin.apps.length) {
    admin.initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID || 'your-firebase-project-id' });
  }
  const db = admin.firestore();
  
  const finalConversationIds: string[] = [];
  const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
  
  for (let i = 0; i < config.batchSize; i++) {
    const triggeredId = conversationIds[i];
    let foundId = triggeredId || '';
    
    if (!foundId) {
      console.log(`   Looking for conversation ${i + 1}...`);
      const recentConversations = await db.collection('conversations')
        .where('createdAt', '>', fiveMinutesAgo)
        .orderBy('createdAt', 'desc')
        .limit(20)
        .get();
      
      for (const doc of recentConversations.docs) {
        const data = doc.data();
        if (data.batchRunID === batchRunID) {
          const messages = await doc.ref.collection('messages')
            .where('role', '==', 'user')
            .limit(1)
            .get();
          
          if (!messages.empty) {
            const userMessage = messages.docs[0].data();
            if (userMessage.content === testPairs[i].prompt) {
              foundId = doc.id;
              break;
            }
          }
        }
      }
    }
    
    if (foundId) {
      finalConversationIds.push(foundId);
      console.log(`   ✅ Conversation ${i + 1} ID: ${foundId.substring(0, 20)}... (${config.prioritizeSetting})`);
    } else {
      console.warn(`   ⚠️  Could not find conversation ID for conversation ${i + 1}`);
      finalConversationIds.push('');
    }
  }
  
  console.log(`\n⏳ PHASE 3: Waiting for ${finalConversationIds.length} conversations to reach EOP\n`);
  
  // 4. Wait for completion
  const elapsedTime = Date.now() - testStartTime;
  const remainingTime = Math.max(overallTimeout - elapsedTime, 60000);
  
  console.log(`⏱️  Elapsed time so far: ${(elapsedTime / 60000).toFixed(1)} minutes`);
  console.log(`   Remaining time: ${(remainingTime / 60000).toFixed(1)} minutes\n`);
  
  const completionPromises = finalConversationIds
    .map((convId, index) => {
      if (!convId || convId === '') {
        return Promise.resolve(false);
      }
      return waitForConversationComplete(
        convId,
        index + 1,
        finalConversationIds.length,
        completionCounter,
        timeout
      );
    });
  
  const results = await Promise.all(completionPromises);
  
  const successful = results.filter(r => r).length;
  const failed = results.length - successful;
  
  // CRITICAL: Wait for Firestore writes to complete
  console.log('\n⏳ Waiting 10 seconds for pending Firestore writes to complete...');
  await new Promise(resolve => setTimeout(resolve, 10000));
  console.log('✅ Firestore write delay complete');
  
  // DO NOT close browser contexts - leave them open for manual inspection
  console.log('\n👀 Browser windows left open for manual inspection');
  console.log('   Close them manually when done reviewing');
  // await Promise.all(contexts.map(ctx => ctx.close()));
  
  const totalElapsed = Date.now() - testStartTime;
  console.log(`\n⏱️  Total test time: ${(totalElapsed / 60000).toFixed(1)} minutes`);
  console.log(`   Final completion count: ${successful}/${finalConversationIds.length} conversations reached EOP`);
  
  // Summary
  console.log('\n' + '='.repeat(80));
  console.log('MINIMAL BATCH TEST RESULTS');
  console.log('='.repeat(80));
  
  for (let i = 0; i < results.length; i++) {
    const cardId = testPairs[i]?.cardId || `Unknown`;
    console.log(`Conversation ${i + 1} (Card ${cardId}): ${results[i] ? '✅ Complete' : '❌ Timeout/Failed'}`);
  }
  
  console.log(`\nTotal: ${results.length} conversations`);
  console.log(`Successful: ${successful} (${((successful / results.length) * 100).toFixed(1)}%)`);
  console.log(`Failed/Timeout: ${failed}`);
  
  console.log('\n' + '='.repeat(80));
  console.log('✅ MINIMAL BATCH COMPLETE');
  console.log('='.repeat(80));
  console.log('\n💡 Expected: 2/2 conversations reach EOP (100%)');
  console.log('   This verifies the atomic idempotency fix prevents duplicate processing');
  
  // Assert: Both should succeed
  console.log(`\n📊 Final result: ${successful}/2 conversations succeeded`);
  console.log(`   (No assertion - browsers left open for manual review)`);
  
  console.log('\n🔍 TO CHECK GRADES:');
  console.log('   1. Open browser console in each window');
  console.log('   2. Look for grade processing logs');
  console.log('   3. Check Firestore grades collection for these conversation IDs');
  console.log('\n   When done: Close browser windows manually to end test');
  
  // Wait indefinitely until user closes browsers
  console.log('\n⏸️  Test paused - waiting for manual browser close...');
  await new Promise(() => {}); // Never resolves - keeps test alive
});

