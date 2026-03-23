/**
 * Grade Persistence Service
 * 
 * Handles batch writes to Firestore for conversation-level grades.
 * Only writes at end of prompt sequence to minimize Firestore operations.
 * 
 * Key optimizations:
 * - Batched writes (up to 500 operations per batch)
 * - Debounced user/global aggregation triggers
 * - Optional conversation snapshot for fast page loads
 */

import { writeBatch, doc, collection, serverTimestamp, query, where, limit, getDocs, FieldValue, arrayUnion } from 'firebase/firestore';
import { db } from '../firebase/config';
import { ConversationGradeState, RawGrade } from './localGradeProcessor';
import { Message } from '../types';
import { generateDeterministicGradeId } from '../utils/gradeIdGenerator';

/**
 * Configuration for persistence behavior
 */
export interface PersistenceConfig {
  writeSnapshot: boolean; // Whether to write conversation snapshot
  triggerAggregation: boolean; // Whether to trigger user/global aggregation
  debounceMs: number; // Debounce time for aggregation triggers
}

/**
 * Default configuration
 */
const DEFAULT_CONFIG: PersistenceConfig = {
  writeSnapshot: true, // Enable for fast page loads
  triggerAggregation: true, // Enable background aggregation
  debounceMs: 5000 // Wait 5 seconds after last prompt
};

/**
 * Grade persistence service
 */
export class GradePersistenceService {
  private static aggregationTriggers = new Map<string, NodeJS.Timeout>();
  
  /**
   * Batch write conversation-level data
   * Called once at end of prompt sequence
   */
  static async persistConversationGrades(
    conversationId: string,
    state: ConversationGradeState,
    gradeMatrixMessage: Message,
    config: Partial<PersistenceConfig> = {}
  ): Promise<void> {
    const finalConfig = { ...DEFAULT_CONFIG, ...config };
    
    try {
      console.log(`📝 Persisting ${state.rawGrades.length} grades for conversation ${conversationId}`);
      
      // Firestore batch limit is 500 operations
      // If we have more, split into multiple batches
      const batches: any[] = [];
      let currentBatch = writeBatch(db);
      let operationCount = 0;
      
      // Fetch current ionoff version to determine which synthesis variant to duplicate
      let currentIonoffVersion: string | null = null;
      let linkedSynthesisVariant: string | null = null;
      
      try {
        const ionoffVersionsRef = collection(db, 'system', 'ionoffVersions', 'versions');
        const currentVersionQuery = query(
          ionoffVersionsRef,
          where('isCurrent', '==', true),
          limit(1)
        );
        const versionSnapshot = await getDocs(currentVersionQuery);
        
        if (!versionSnapshot.empty) {
          const versionDoc = versionSnapshot.docs[0];
          currentIonoffVersion = versionDoc.data().ionoffModelId;
          linkedSynthesisVariant = versionDoc.data().linkedSynthesisVariant;
          console.log('📌 Current ionoff version:', {
            ionoffVersion: currentIonoffVersion,
            linkedVariant: linkedSynthesisVariant
          });
        } else {
          console.warn('⚠️ No current ionoff version found, using default');
          // Default to plain variant if no version exists
          const today = new Date();
          const versionDate = today.toISOString().slice(0, 10).replace(/-/g, '');
          currentIonoffVersion = `ionoff/ionoff-v${versionDate}`;
          linkedSynthesisVariant = 'plain';
        }
      } catch (error) {
        console.error('❌ Error fetching ionoff version:', error);
        // Fallback to default
        const today = new Date();
        const versionDate = today.toISOString().slice(0, 10).replace(/-/g, '');
        currentIonoffVersion = `ionoff/ionoff-v${versionDate}`;
        linkedSynthesisVariant = 'plain';
      }
      
      // 1. Write raw grades (for audit trail and backend aggregation)
      // AND duplicate self-eval grades for linked synthesis variant as ionoff version grades
      const gradesRef = collection(db, 'grades');
      const gradesToWrite: any[] = [];
      
      state.rawGrades.forEach(grade => {
        // Always write the original grade
        gradesToWrite.push(grade);
        
        // If this is a self-eval grade for the linked synthesis variant, duplicate it as ionoff version
        if (grade.isSelfEval && linkedSynthesisVariant && currentIonoffVersion) {
          // Check if this grade is for the linked synthesis variant
          // The linked variant can be saved as either:
          // 1. "ionoff" (if it has ionoffEquals: true in backend)
          // 2. "ionoff_{variant}" (e.g., "ionoff_plain", "ionoff_a_final")
          const linkedModelIdWithPrefix = `ionoff_${linkedSynthesisVariant.replace(/-/g, '_')}`;
          const linkedModelIdWithoutPrefix = 'ionoff';
          
          const isLinkedVariant = 
            grade.candidateModelId === linkedModelIdWithPrefix ||
            (linkedSynthesisVariant === 'plain' && grade.candidateModelId === linkedModelIdWithoutPrefix);
          
          if (isLinkedVariant) {
            // Create duplicate grade with ionoff version as candidateModelId
            // CRITICAL: Generate a NEW deterministic ID for the duplicate
            const duplicateGradeId = generateDeterministicGradeId(
              grade.conversationId,
              grade.userPromptMessageId,
              grade.graderModelId,
              currentIonoffVersion, // Use the ionoff version as candidate
              true // It's still a self-eval
            );
            
            const duplicatedGrade: RawGrade = {
              ...grade,
              gradeId: duplicateGradeId, // NEW ID for the duplicate
              candidateModelId: currentIonoffVersion,
              creator: 'ionoff',
              // Mark as duplicated for traceability
              isDuplicatedFromVariant: grade.candidateModelId,
              originalVariant: linkedSynthesisVariant
            };
            gradesToWrite.push(duplicatedGrade);
            console.log('🔄 Duplicating self-eval grade for ionoff version:', {
              original: grade.candidateModelId,
              originalGradeId: grade.gradeId,
              duplicate: currentIonoffVersion,
              duplicateGradeId: duplicateGradeId,
              graderModelId: grade.graderModelId
            });
          }
        }
      });
      
      // Write all grades (originals + duplicates) with deterministic IDs and version tracking
      gradesToWrite.forEach(grade => {
        if (operationCount >= 500) {
          batches.push(currentBatch);
          currentBatch = writeBatch(db);
          operationCount = 0;
        }
        
        // Use deterministic grade ID (already generated in useGradeSync)
        const docRef = doc(gradesRef, grade.gradeId);
        
        // Prepare version history entry
        const versionEntry = {
          version: grade.ionoffVersion || 'unknown',
          grade: grade.grade,
          timestamp: serverTimestamp()
        };
        
        // Use merge: true for idempotency + add version history
        currentBatch.set(docRef, {
          ...grade,
          timestamp: serverTimestamp(),
          // Track version history (append-only)
          versionHistory: arrayUnion(versionEntry)
        }, { merge: true });
        operationCount++;
      });
      
      console.log(`📊 Grade duplication complete:`, {
        originalGrades: state.rawGrades.length,
        totalGrades: gradesToWrite.length,
        duplicatedGrades: gradesToWrite.length - state.rawGrades.length
      });
      
      // 2. Write grade matrix message
      if (operationCount >= 500) {
        batches.push(currentBatch);
        currentBatch = writeBatch(db);
        operationCount = 0;
      }
      
      const messageRef = doc(
        db,
        'conversations',
        conversationId,
        'messages',
        gradeMatrixMessage.id
      );
      currentBatch.set(messageRef, {
        ...gradeMatrixMessage,
        timestamp: serverTimestamp()
      });
      operationCount++;
      
      // 3. OPTIONAL: Write conversation snapshot for fast page loads
      if (finalConfig.writeSnapshot) {
        if (operationCount >= 500) {
          batches.push(currentBatch);
          currentBatch = writeBatch(db);
          operationCount = 0;
        }
        
        const snapshotRef = doc(
          db,
          'conversations',
          conversationId,
          'gradeSnapshot',
          'latest'
        );
        
        currentBatch.set(snapshotRef, {
          // TEMPORARY: Write combined buckets for "this conversation" display
          // TODO: Implement priority-segregated writes for user/global aggregation
          modelGrades: Array.from(state.thisConversationCombined.modelGrades.entries()).map(([id, agg]) => ({
            modelId: id,
            majorityJudgment: agg.majorityJudgment,
            prioritySetting: agg.prioritySetting,
            lastUpdated: serverTimestamp()
          })),
          creatorGrades: Array.from(state.thisConversationCombined.creatorGrades.entries()).map(([id, agg]) => ({
            creatorPrefix: id,
            majorityJudgment: agg.majorityJudgment,
            prioritySetting: agg.prioritySetting,
            lastUpdated: serverTimestamp()
          })),
          selfEvalGrades: Array.from(state.selfEvalCombined.entries()).map(([id, agg]) => ({
            modelId: id,
            majorityJudgment: agg.majorityJudgment,
            prioritySetting: agg.prioritySetting,
            lastUpdated: serverTimestamp()
          })),
          timestamp: serverTimestamp()
        });
        operationCount++;
      }
      
      // Add final batch if it has operations
      if (operationCount > 0) {
        batches.push(currentBatch);
      }
      
      // Commit all batches
      console.log(`📦 Committing ${batches.length} batch(es) with ${state.rawGrades.length + 1 + (finalConfig.writeSnapshot ? 1 : 0)} total operations`);
      await Promise.all(batches.map(batch => batch.commit()));
      
      console.log(`✅ Successfully persisted grades for conversation ${conversationId}`);
      
      // 4. Trigger background aggregation (debounced)
      if (finalConfig.triggerAggregation) {
        this.triggerUserGlobalAggregation(conversationId, finalConfig.debounceMs);
      }
    } catch (error) {
      console.error('❌ Failed to persist conversation grades:', error);
      throw error;
    }
  }
  
  /**
   * Trigger backend to aggregate to user/global collections
   * Debounced to avoid hammering backend on rapid prompts
   */
  private static triggerUserGlobalAggregation(
    conversationId: string,
    debounceMs: number
  ): void {
    // Clear existing trigger
    const existing = this.aggregationTriggers.get(conversationId);
    if (existing) {
      clearTimeout(existing);
      console.log(`⏰ Debouncing aggregation trigger for ${conversationId}`);
    }
    
    // Debounce: wait N seconds after last prompt
    const timeout = setTimeout(async () => {
      console.log(`🚀 Triggering user/global aggregation for ${conversationId}`);
      
      try {
        const response = await fetch(
          'https://us-central1-your-firebase-project-id.cloudfunctions.net/aggregateGrades',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ conversationId })
          }
        );
        
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }
        
        console.log(`✅ Successfully triggered aggregation for ${conversationId}`);
      } catch (error) {
        console.error('⚠️ Failed to trigger aggregation (non-fatal):', error);
        // Non-fatal: will be picked up by next prompt or periodic backend job
      } finally {
        this.aggregationTriggers.delete(conversationId);
      }
    }, debounceMs);
    
    this.aggregationTriggers.set(conversationId, timeout);
  }
  
  /**
   * Cancel pending aggregation trigger
   * Useful when conversation is deleted or user navigates away
   */
  static cancelAggregationTrigger(conversationId: string): void {
    const existing = this.aggregationTriggers.get(conversationId);
    if (existing) {
      clearTimeout(existing);
      this.aggregationTriggers.delete(conversationId);
      console.log(`🚫 Cancelled aggregation trigger for ${conversationId}`);
    }
  }
  
  /**
   * Persist only raw grades (minimal write)
   * Use when you don't need snapshot or matrix message
   */
  static async persistRawGradesOnly(
    conversationId: string,
    grades: RawGrade[]
  ): Promise<void> {
    try {
      const batch = writeBatch(db);
      const gradesRef = collection(db, 'grades');
      
      grades.forEach(grade => {
        // Use deterministic grade ID
        const docRef = doc(gradesRef, grade.gradeId);
        
        // Prepare version history entry
        const versionEntry = {
          version: grade.ionoffVersion || 'unknown',
          grade: grade.grade,
          timestamp: serverTimestamp()
        };
        
        // Use merge: true for idempotency + add version history
        batch.set(docRef, {
          ...grade,
          timestamp: serverTimestamp(),
          versionHistory: arrayUnion(versionEntry)
        }, { merge: true });
      });
      
      await batch.commit();
      console.log(`✅ Persisted ${grades.length} raw grades for ${conversationId}`);
    } catch (error) {
      console.error('❌ Failed to persist raw grades:', error);
      throw error;
    }
  }
}

