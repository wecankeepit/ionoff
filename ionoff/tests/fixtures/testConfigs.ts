/**
 * Test configuration matrices for batch testing
 * Defines parameter combinations to test
 */

export interface TestConfig {
  id: string;
  name: string;
  targetCount: number;
  reasoningEffort?: 'default' | 'low' | 'medium' | 'high';
  prioritize?: 'free' | 'speed' | 'balance' | 'intelligence' | 'custom';
  webEnabled?: boolean;
  selfEvalEnabled?: boolean;
  txtEnabled?: boolean;
}

/**
 * Standard test configurations covering common use cases
 */
export const standardConfigs: TestConfig[] = [
  {
    id: 'config-single-fast',
    name: 'Single Model - Speed Priority',
    targetCount: 1,
    prioritize: 'speed',
    webEnabled: false,
    selfEvalEnabled: false,
    txtEnabled: false,
  },
  {
    id: 'config-single-smart',
    name: 'Single Model - Intelligence Priority',
    targetCount: 1,
    prioritize: 'intelligence',
    webEnabled: false,
    selfEvalEnabled: false,
    txtEnabled: false,
  },
  {
    id: 'config-triple-balanced',
    name: 'Triple Model - Balanced',
    targetCount: 3,
    prioritize: 'balance',
    webEnabled: false,
    selfEvalEnabled: false,
    txtEnabled: false,
  },
  {
    id: 'config-triple-selfeval',
    name: 'Triple Model - With Self-Eval',
    targetCount: 3,
    prioritize: 'balance',
    webEnabled: false,
    selfEvalEnabled: true,
    txtEnabled: false,
  },
  {
    id: 'config-triple-txt',
    name: 'Triple Model - Full Tournament (TxT)',
    targetCount: 3,
    prioritize: 'balance',
    webEnabled: false,
    selfEvalEnabled: false,
    txtEnabled: true,
  },
  {
    id: 'config-five-balanced',
    name: 'Five Models - Balanced',
    targetCount: 5,
    prioritize: 'balance',
    webEnabled: false,
    selfEvalEnabled: false,
    txtEnabled: false,
  },
  {
    id: 'config-triple-web',
    name: 'Triple Model - Web Grounding Enabled',
    targetCount: 3,
    prioritize: 'balance',
    webEnabled: true,
    selfEvalEnabled: false,
    txtEnabled: false,
  },
];

/**
 * Reasoning effort test matrix
 */
export const reasoningConfigs: TestConfig[] = [
  {
    id: 'reasoning-default',
    name: 'Reasoning - Default',
    targetCount: 1,
    reasoningEffort: 'default',
    prioritize: 'intelligence',
  },
  {
    id: 'reasoning-low',
    name: 'Reasoning - Low',
    targetCount: 1,
    reasoningEffort: 'low',
    prioritize: 'intelligence',
  },
  {
    id: 'reasoning-medium',
    name: 'Reasoning - Medium',
    targetCount: 1,
    reasoningEffort: 'medium',
    prioritize: 'intelligence',
  },
  {
    id: 'reasoning-high',
    name: 'Reasoning - High',
    targetCount: 1,
    reasoningEffort: 'high',
    prioritize: 'intelligence',
  },
];

/**
 * Full parameter sweep (comprehensive testing)
 * Warning: This generates many test combinations
 */
export function generateFullSweep(): TestConfig[] {
  const configs: TestConfig[] = [];
  const targetCounts = [1, 3, 5];
  const priorities: Array<'speed' | 'balance' | 'intelligence'> = ['speed', 'balance', 'intelligence'];
  const webSettings = [false, true];
  
  let configId = 0;
  
  for (const targetCount of targetCounts) {
    for (const prioritize of priorities) {
      for (const webEnabled of webSettings) {
        // Only add selfeval/txt for T > 1
        if (targetCount === 1) {
          configs.push({
            id: `sweep-${configId++}`,
            name: `T=${targetCount}, ${prioritize}, web=${webEnabled}`,
            targetCount,
            prioritize,
            webEnabled,
            selfEvalEnabled: false,
            txtEnabled: false,
          });
        } else {
          // Add base config
          configs.push({
            id: `sweep-${configId++}`,
            name: `T=${targetCount}, ${prioritize}, web=${webEnabled}`,
            targetCount,
            prioritize,
            webEnabled,
            selfEvalEnabled: false,
            txtEnabled: false,
          });
          
          // Add selfeval variant
          configs.push({
            id: `sweep-${configId++}`,
            name: `T=${targetCount}, ${prioritize}, web=${webEnabled}, selfeval`,
            targetCount,
            prioritize,
            webEnabled,
            selfEvalEnabled: true,
            txtEnabled: false,
          });
          
          // Add txt variant (only for T=3 to keep it manageable)
          if (targetCount === 3) {
            configs.push({
              id: `sweep-${configId++}`,
              name: `T=${targetCount}, ${prioritize}, web=${webEnabled}, txt`,
              targetCount,
              prioritize,
              webEnabled,
              selfEvalEnabled: false,
              txtEnabled: true,
            });
          }
        }
      }
    }
  }
  
  return configs;
}

/**
 * Convert config to URL parameters
 */
export function configToUrlParams(config: TestConfig): string {
  const params = new URLSearchParams();
  
  params.set('targetCount', config.targetCount.toString());
  
  if (config.reasoningEffort) {
    params.set('reasoningEffort', config.reasoningEffort);
  }
  
  if (config.prioritize) {
    params.set('prioritize', config.prioritize);
  }
  
  if (config.webEnabled !== undefined) {
    params.set('webEnabled', config.webEnabled.toString());
  }
  
  if (config.selfEvalEnabled !== undefined) {
    params.set('selfEvalEnabled', config.selfEvalEnabled.toString());
  }
  
  if (config.txtEnabled !== undefined) {
    params.set('txtEnabled', config.txtEnabled.toString());
  }
  
  return params.toString();
}

