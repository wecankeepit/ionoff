/**
 * Test prompts organized by category and complexity
 * Used for batch testing with various parameter combinations
 */

export interface TestPrompt {
  id: string;
  category: string;
  prompt: string;
  expectedBehavior?: string;
  followUp?: string; // Optional follow-up prompt for two-turn tests
}

export const testPrompts: TestPrompt[] = [
  // Simple factual questions
  {
    id: 'fact-001',
    category: 'factual',
    prompt: 'What is the capital of France?',
    expectedBehavior: 'Single sentence factual answer',
  },
  {
    id: 'fact-002',
    category: 'factual',
    prompt: 'What is 2+2?',
    expectedBehavior: 'Simple arithmetic answer',
  },
  {
    id: 'fact-003',
    category: 'factual',
    prompt: 'Who wrote Romeo and Juliet?',
    expectedBehavior: 'Author name',
  },
  
  // Explanatory prompts
  {
    id: 'explain-001',
    category: 'explanation',
    prompt: 'Explain photosynthesis in one sentence.',
    expectedBehavior: 'Concise scientific explanation',
  },
  {
    id: 'explain-002',
    category: 'explanation',
    prompt: 'How does a bicycle work?',
    expectedBehavior: 'Mechanical explanation',
  },
  {
    id: 'explain-003',
    category: 'explanation',
    prompt: 'What is machine learning?',
    expectedBehavior: 'Technical concept explanation',
  },
  
  // Creative prompts
  {
    id: 'creative-001',
    category: 'creative',
    prompt: 'Write a haiku about coding.',
    expectedBehavior: 'Creative poetry output',
  },
  {
    id: 'creative-002',
    category: 'creative',
    prompt: 'Suggest three names for a coffee shop.',
    expectedBehavior: 'Creative list generation',
  },
  
  // Reasoning prompts
  {
    id: 'reasoning-001',
    category: 'reasoning',
    prompt: 'If all roses are flowers and some flowers fade quickly, do all roses fade quickly?',
    expectedBehavior: 'Logical reasoning',
  },
  {
    id: 'reasoning-002',
    category: 'reasoning',
    prompt: 'A farmer has 17 sheep and all but 9 die. How many are left?',
    expectedBehavior: 'Word problem solving',
  },
  
  // Two-turn conversations
  {
    id: 'conv-001',
    category: 'conversation',
    prompt: 'What is the tallest mountain in the world?',
    followUp: 'How tall is it?',
    expectedBehavior: 'Context-aware follow-up',
  },
  {
    id: 'conv-002',
    category: 'conversation',
    prompt: 'Name a programming language.',
    followUp: 'What is it commonly used for?',
    expectedBehavior: 'Context retention',
  },
  
  // Edge cases
  {
    id: 'edge-001',
    category: 'edge',
    prompt: 'Hello',
    expectedBehavior: 'Greeting response',
  },
  {
    id: 'edge-002',
    category: 'edge',
    prompt: 'What is the meaning of life, the universe, and everything?',
    expectedBehavior: 'Philosophical or humorous response',
  },
];

/**
 * Get prompts by category
 */
export function getPromptsByCategory(category: string): TestPrompt[] {
  return testPrompts.filter(p => p.category === category);
}

/**
 * Get a random subset of prompts
 */
export function getRandomPrompts(count: number): TestPrompt[] {
  const shuffled = [...testPrompts].sort(() => Math.random() - 0.5);
  return shuffled.slice(0, count);
}

/**
 * Get prompts suitable for two-turn tests
 */
export function getTwoTurnPrompts(): TestPrompt[] {
  return testPrompts.filter(p => p.followUp);
}

