# Ionoff Playwright Batch Testing

This directory contains the Playwright-based batch testing infrastructure for ionoff. The tests run in a headless browser and validate the full client-side processing pipeline.

## Structure

```
tests/
├── helpers/
│   └── testHelpers.ts          # Helper functions for test automation
├── fixtures/
│   ├── testPrompts.ts          # Test prompt library
│   └── testConfigs.ts          # Parameter configuration matrices
├── proof-of-concept.spec.ts   # POC tests (simple validation)
├── batch-test.spec.ts          # Full batch test harness
└── README.md                   # This file
```

## Quick Start

### Run Proof-of-Concept Tests

These tests validate basic functionality:

```bash
npm run test:poc
```

Or with Playwright directly:

```bash
npx playwright test proof-of-concept.spec.ts
```

### Run Full Batch Tests

Comprehensive tests across multiple configurations:

```bash
npm run test:batch
```

Or:

```bash
npx playwright test batch-test.spec.ts
```

### Run All Tests

```bash
npx playwright test
```

## Test Modes

### Headed Mode (Watch Tests Run)

```bash
npx playwright test --headed
```

### Debug Mode (Step Through Tests)

```bash
npx playwright test --debug
```

### Specific Test

```bash
npx playwright test --grep "POC: Single prompt"
```

## Configuration

Tests are configured via `playwright.config.ts` in the project root.

Key settings:
- **Timeout**: 2 minutes per test (allows for streaming responses)
- **Workers**: 1 (sequential execution to avoid Firebase rate limits)
- **Base URL**: http://localhost:3000
- **Auto-start dev server**: Yes (configurable)

## Test Helpers

### Window Hooks

The app exposes these functions in development mode:

```typescript
// Submit a message
window.__ionoffSetMessage("Your prompt here");
window.__ionoffSubmitMessage();

// Get processing state
const state = window.__ionoffGetProcessingState();
// Returns: { isProcessing, messageCount, lastMessageType, localGradeState, conversationId }

// Get input state
const inputState = window.__ionoffGetInputState();
// Returns: { message, disabled, isProcessing }

// Start new conversation
window.__ionoffStartNewConversation();
```

### Helper Functions

```typescript
import {
  waitForAppReady,
  submitMessage,
  waitForProcessingComplete,
  getProcessingState,
  startNewConversation,
  takeScreenshot,
} from './helpers/testHelpers';

// Wait for app to load
await waitForAppReady(page);

// Submit a prompt
await submitMessage(page, "What is 2+2?");

// Wait for EOP (End of Processing)
const success = await waitForProcessingComplete(page, {
  timeout: 120000,
  expectedMessageCount: 2,
  waitForSynthesis: true,
  waitForGradeMatrix: false,
});

// Get current state
const state = await getProcessingState(page);
```

## Test Configurations

### Standard Configs

Defined in `fixtures/testConfigs.ts`:

- **Single Model - Speed**: T=1, speed priority
- **Single Model - Intelligence**: T=1, intelligence priority
- **Triple Model - Balanced**: T=3, balanced priority
- **Triple Model - Self-Eval**: T=3 + selfeval
- **Triple Model - TxT**: T=3 + tournament grading
- **Five Models**: T=5, balanced
- **Web Grounding**: T=3 + web search

### URL Parameters

Tests can configure the app via URL parameters:

```
/?targetCount=3&prioritize=balance&selfEvalEnabled=true&webEnabled=false
```

Supported parameters:
- `targetCount`: Number of models (1-10)
- `reasoningEffort`: default | low | medium | high
- `prioritize`: free | speed | balance | intelligence | custom
- `webEnabled`: true | false
- `selfEvalEnabled`: true | false
- `txtEnabled`: true | false

## Test Prompts

Prompts are organized by category in `fixtures/testPrompts.ts`:

- **Factual**: Simple questions with clear answers
- **Explanation**: Requests for explanations
- **Creative**: Creative writing tasks
- **Reasoning**: Logic and problem-solving
- **Conversation**: Multi-turn dialogues
- **Edge Cases**: Unusual or boundary inputs

## EOP Detection

Tests use multiple signals to detect End-of-Processing:

1. **isProcessing**: False when no active requests
2. **messageCount**: Expected number of messages received
3. **lastMessageType**: Check for synthesis/grade matrix
4. **localGradeState**: Grade processing completion

The `waitForProcessingComplete` helper polls these signals with configurable timeout and conditions.

## Results

### Console Output

Tests log detailed progress:

```
🚀 Starting proof-of-concept test
✅ App ready
📤 Submitted message: "What is 2+2?..."
⏳ Waiting for processing to complete...
✅ Processing complete { messageCount: 2, ... }
📊 Final state: { ... }
✅ Proof-of-concept test complete
```

### HTML Report

After tests run:

```bash
npx playwright show-report
```

Opens an interactive HTML report with:
- Test results and timing
- Screenshots on failure
- Video recordings (if enabled)
- Trace viewer for debugging

### JSON Results

Results are saved to `playwright-results.json` for programmatic analysis.

## Adding New Tests

### 1. Add Test Prompts

Edit `fixtures/testPrompts.ts`:

```typescript
{
  id: 'my-test-001',
  category: 'factual',
  prompt: 'Your test prompt here',
  expectedBehavior: 'Description of expected behavior',
}
```

### 2. Add Test Configurations

Edit `fixtures/testConfigs.ts`:

```typescript
{
  id: 'my-config',
  name: 'My Test Config',
  targetCount: 3,
  prioritize: 'balance',
  selfEvalEnabled: true,
}
```

### 3. Create Test Spec

Create a new `.spec.ts` file:

```typescript
import { test, expect } from '@playwright/test';
import { waitForAppReady, submitMessage, waitForProcessingComplete } from './helpers/testHelpers';

test('My custom test', async ({ page }) => {
  await page.goto('/');
  await waitForAppReady(page);
  await submitMessage(page, 'My prompt');
  const success = await waitForProcessingComplete(page);
  expect(success).toBe(true);
});
```

## Troubleshooting

### Tests Timeout

- Increase timeout in test or config
- Check if dev server is running
- Verify Firebase credentials are configured
- Check network connectivity

### App Not Loading

- Ensure `npm start` works manually
- Check console for errors: `npx playwright test --headed`
- Verify port 3000 is available

### EOP Not Detected

- Check processing state in headed mode
- Verify window hooks are exposed (dev mode only)
- Adjust EOP detection conditions
- Check for errors in app console

### Rate Limits

- Reduce worker count to 1
- Add delays between tests
- Use test Firebase project with higher limits

## CI/CD Integration

### GitHub Actions Example

```yaml
- name: Install dependencies
  run: npm ci

- name: Install Playwright
  run: npx playwright install --with-deps

- name: Run tests
  run: npm run test:batch

- name: Upload report
  if: always()
  uses: actions/upload-artifact@v3
  with:
    name: playwright-report
    path: playwright-report/
```

## Best Practices

1. **Keep tests independent**: Each test should work in isolation
2. **Use descriptive names**: Test names should explain what they validate
3. **Clean up state**: Start new conversations between unrelated tests
4. **Handle timeouts gracefully**: Set appropriate timeouts for different operations
5. **Log progress**: Use console.log to track test execution
6. **Take screenshots on failure**: Helps debug issues
7. **Avoid hardcoded waits**: Use `waitForProcessingComplete` instead of `page.waitForTimeout`

## Future Enhancements

- [ ] Parallel execution with isolated Firebase projects
- [ ] Performance benchmarking and regression detection
- [ ] Cost tracking per test run
- [ ] Automated comparison of synthesis quality
- [ ] Integration with existing `testsprite_tests/` Python suite
- [ ] Custom model selection testing
- [ ] File attachment testing (when implemented)
- [ ] Mobile viewport testing

