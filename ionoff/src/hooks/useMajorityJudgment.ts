/**
 * Hook for fetching and managing majority judgment data for models
 */

import { useState, useEffect } from 'react';
import { doc, onSnapshot } from 'firebase/firestore';
import { db } from '../firebase/config';
import { useAuth } from './useAuth';
import { MajorityJudgment, readMajorityJudgment } from '../services/majorityJudgmentService';
import { formatMajorityGrade } from '../services/majorityJudgment';
import { getGradeDescriptions, type GradeDescriptions } from '../services/gradeDescriptionsService';

export interface ModelMajorityJudgmentData {
  modelId: string;
  userJudgment: MajorityJudgment | null; // User-specific judgment
  globalJudgment: MajorityJudgment | null; // Global judgment
  lastUpdated: Date | null;
}

/**
 * Hook to get majority judgment for a specific model
 */
export function useModelMajorityJudgment(modelId: string | null): ModelMajorityJudgmentData | null {
  const { user } = useAuth();
  const [data, setData] = useState<ModelMajorityJudgmentData | null>(null);

  useEffect(() => {
    if (!modelId) {
      setData(null);
      return;
    }

    const docId = modelId.replace(/\//g, '_');

    // Subscribe to user-specific judgment
    let unsubscribeUser: (() => void) | undefined;
    if (user) {
      const userDocRef = doc(db, 'users', user.uid, 'modelGrades', docId);
      unsubscribeUser = onSnapshot(userDocRef, (snapshot) => {
        if (snapshot.exists()) {
          const userData = snapshot.data();
          setData(prev => ({
            modelId,
            userJudgment: readMajorityJudgment(userData),
            globalJudgment: prev?.globalJudgment || null,
            lastUpdated: userData.lastUpdated?.toDate() || null,
          }));
        } else {
          setData(prev => ({
            modelId,
            userJudgment: null,
            globalJudgment: prev?.globalJudgment || null,
            lastUpdated: null,
          }));
        }
      });
    }

    // Subscribe to global judgment
    const globalDocRef = doc(db, 'globalModelGrades', docId);
    const unsubscribeGlobal = onSnapshot(globalDocRef, (snapshot) => {
      if (snapshot.exists()) {
        const globalData = snapshot.data();
        setData(prev => ({
          modelId,
          userJudgment: prev?.userJudgment || null,
          globalJudgment: readMajorityJudgment(globalData),
          lastUpdated: globalData.lastUpdated?.toDate() || null,
        }));
      } else {
        setData(prev => ({
          modelId,
          userJudgment: prev?.userJudgment || null,
          globalJudgment: null,
          lastUpdated: null,
        }));
      }
    });

    return () => {
      unsubscribeUser?.();
      unsubscribeGlobal();
    };
  }, [modelId, user]);

  return data;
}

/**
 * Format majority judgment for tooltip display
 * Format: majority judgment: [description] (N/M judgments)
 * Where N = number of judgments, M = number of prompts
 */
export function formatMajorityJudgmentTooltip(
  userJudgment: MajorityJudgment | null,
  globalJudgment: MajorityJudgment | null,
  gradeDescriptions: GradeDescriptions | null = null
): string {
  if (!userJudgment && !globalJudgment) {
    return 'No judgments yet';
  }

  const parts: string[] = [];

  // The majority grade with its gauge sign (Balinski–Laraki): "B+" means
  // more grades above B than below, "B-" the reverse. Two models can share
  // the letter and be stacked by the sign, so the sign is shown with it.
  const signedGrade = (mj: MajorityJudgment): string =>
    (mj.gradeCounts && formatMajorityGrade(mj.gradeCounts)) || mj.medianGrade;

  // User-level judgment
  const userJudgmentsNum = userJudgment?.judgmentsNumber ?? 0;
  if (userJudgment && userJudgmentsNum > 0) {
    const userPromptsNum = userJudgment?.promptsNumber ?? 0;
    const description = gradeDescriptions?.[userJudgment.medianGrade] || '';
    parts.push(
      `majority judgment: ${signedGrade(userJudgment)} ${description} (${userJudgmentsNum}/${userPromptsNum} judgments)`.replace(/\s+\(/, ' (')
    );
  }

  // Global-level judgment
  const globalJudgmentsNum = globalJudgment?.judgmentsNumber ?? 0;
  if (globalJudgment && globalJudgmentsNum > 0) {
    const globalPromptsNum = globalJudgment?.promptsNumber ?? 0;
    const description = gradeDescriptions?.[globalJudgment.medianGrade] || '';
    parts.push(
      `majority judgment: ${signedGrade(globalJudgment)} ${description} (${globalJudgmentsNum}/${globalPromptsNum} judgments)`.replace(/\s+\(/, ' (')
    );
  }

  return parts.join('\n');
}

/**
 * Hook to preload grade descriptions for tooltip display
 */
export function useGradeDescriptions(): GradeDescriptions | null {
  const [descriptions, setDescriptions] = useState<GradeDescriptions | null>(null);

  useEffect(() => {
    getGradeDescriptions()
      .then(setDescriptions)
      .catch((error) => {
        console.error('Error loading grade descriptions:', error);
      });
  }, []);

  return descriptions;
}
