# Splash Contrasts Introduction Sequence

This folder contains the splash screen and password gate components that were used for the initial ionoff introduction experience. They have been temporarily disabled to streamline local development.

## Overview

The splash sequence consists of two main components:

1. **PasswordGate** - Developer preview access control
2. **SplashScreen** - Multi-stage video introduction with side-by-side comparisons

## Architecture

### Components

- `components/PasswordGate.tsx` - Simple password gate for developer preview access
  - Password: `your-preview-password` (hardcoded, sessionStorage-based)
  - Fetches tagline from Firestore via `splashContrastService`

- `components/SplashScreen.tsx` - Complex multi-stage splash sequence
  - **Stage 1**: Welcome screen with ionoff logo and "click anywhere to launch" CTA
  - **Stage 2**: Side-by-side video comparison modal (two YouTube videos)
  - **Stage 3**: Post-video tagline display
  - **Stage 4**: Fade out to main app

### Services

- `services/splashContrastService.ts` - Firestore integration for splash configuration
  - Fetches from `system/splashContrast` document
  - Configurable: video URLs, timings, headings, taglines, durations

### Configuration (Firestore)

The splash sequence is controlled by the `system/splashContrast` document with these fields:

```typescript
{
  urlLeft: string;              // YouTube embed URL for left video
  urlRight: string;             // YouTube embed URL for right video
  timeStartLeft: number;        // Start time in seconds for left video
  timeStartRight: number;       // Start time in seconds for right video
  durationLeft: number;         // Duration in seconds for left video
  durationRight: number;        // Duration in seconds for right video
  headingLeft: string;          // Heading text for left video
  headingRight: string;         // Heading text for right video
  blockOneTime: number;         // Delay in ms before modal appears (default: 800ms)
  contrastRatio: number;        // Opacity for inactive video (default: 0.15)
  postVideoTagline: string;     // Tagline shown after videos
  postVideoTaglineDuration: number; // Duration in ms to show tagline (default: 3000ms)
  ionoffSubtitle: string;       // Optional subtitle on welcome screen
  ionoffCallToAction: string;   // CTA text on welcome screen (default: "click anywhere to launch")
}
```

## Known Issues

### High Priority

1. **Welcome CTA never triggers single-video splash**
   - The global click handler in capture phase prevents `handleContinue()` from firing
   - `setShowSplash(true)` is never called, so the single-video intro path is unreachable
   - Location: Lines 300-359 and 1038-1050 in `SplashScreen.tsx`

2. **Password gate provides no real security**
   - Password is hardcoded in client bundle and visible in DevTools
   - Only suitable for "soft" access control, not actual security
   - Location: Lines 36-48 in `PasswordGate.tsx`

### Medium Priority

3. **Complex state management**
   - Multiple overlapping state flags: `showSplash`, `showWelcomeScreen`, `videoStage`, `hasUserInteracted`, etc.
   - Potential race conditions between localStorage checks and state initialization

## Re-enabling the Splash Sequence

To re-enable the splash and password gate:

1. **Update App.tsx**:
```typescript
import PasswordGate from './splashContrasts/components/PasswordGate';
import { SplashScreen } from './splashContrasts/components/SplashScreen';

// In the route:
<Route path="*" element={
  <>
    <PasswordGate>
      <ChatLayout />
    </PasswordGate>
    
    <SplashScreen 
      videoId="BmdePCMhSgE"
      duration={5000}
      dismissible={true}
    />
  </>
} />
```

2. **Ensure Firestore configuration exists**:
   - Document: `system/splashContrast`
   - Use `scripts/init-splash-config.js` if needed (to be created)

3. **Fix known issues** (recommended before re-enabling):
   - Resolve CTA event propagation issue
   - Consider moving password check server-side or to env variable

## Testing

When re-enabled, test the following flows:

1. **First-time visitor**:
   - Should see welcome screen with logo and CTA
   - Click should trigger side-by-side video modal
   - Videos should play in sequence with proper audio fading
   - Modal should fade out after tagline display
   - `localStorage.hasSeenIntro` should be set to `'true'`

2. **Returning visitor**:
   - Should skip directly to password gate (no splash)
   - After password entry, should go directly to chat

3. **Password gate**:
   - Should accept `your-preview-password`
   - Should reject incorrect passwords
   - Should persist authentication in sessionStorage

## Future Improvements

1. Move password to environment variable or server-side check
2. Simplify state management (reduce number of flags)
3. Fix CTA propagation issue for single-video intro
4. Add skip/dismiss button for returning users who clear localStorage
5. Consider A/B testing different intro approaches (splash vs typewriter)

## Related

- `/typewriter` - Alternative introduction approach using typewriter animation
- See `ionoff/typewriter/README.md` for typewriter documentation

