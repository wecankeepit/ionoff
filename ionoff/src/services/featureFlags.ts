/**
 * Feature Flags Service
 * 
 * Centralized feature flag management for gradual rollouts.
 * Flags can be controlled via localStorage for testing.
 */

export interface FeatureFlags {
  useLocalGradeProcessing: boolean;
  validateAgainstBackend: boolean; // Run both and compare (for validation)
  logGradeProcessing: boolean; // Verbose logging
}

/**
 * Default feature flags
 */
const DEFAULT_FLAGS: FeatureFlags = {
  useLocalGradeProcessing: false, // Start disabled
  validateAgainstBackend: false, // Validation mode off by default
  logGradeProcessing: true // Enable logging for debugging
};

/**
 * Get feature flags from localStorage or defaults
 */
export function getFeatureFlags(): FeatureFlags {
  try {
    const stored = localStorage.getItem('ionoff_feature_flags');
    if (stored) {
      const parsed = JSON.parse(stored);
      return { ...DEFAULT_FLAGS, ...parsed };
    }
  } catch (error) {
    console.warn('Failed to parse feature flags from localStorage:', error);
  }
  
  return DEFAULT_FLAGS;
}

/**
 * Set feature flags in localStorage
 */
export function setFeatureFlags(flags: Partial<FeatureFlags>): void {
  try {
    const current = getFeatureFlags();
    const updated = { ...current, ...flags };
    localStorage.setItem('ionoff_feature_flags', JSON.stringify(updated));
    console.log('✅ Updated feature flags:', updated);
  } catch (error) {
    console.error('Failed to save feature flags to localStorage:', error);
  }
}

/**
 * Reset feature flags to defaults
 */
export function resetFeatureFlags(): void {
  try {
    localStorage.removeItem('ionoff_feature_flags');
    console.log('✅ Reset feature flags to defaults');
  } catch (error) {
    console.error('Failed to reset feature flags:', error);
  }
}

/**
 * Enable local grade processing
 * Convenience function for testing
 */
export function enableLocalGradeProcessing(): void {
  setFeatureFlags({ useLocalGradeProcessing: true });
  console.log('🚀 Local grade processing ENABLED');
  console.log('   Reload the page for changes to take effect');
}

/**
 * Disable local grade processing
 * Convenience function for testing
 */
export function disableLocalGradeProcessing(): void {
  setFeatureFlags({ useLocalGradeProcessing: false });
  console.log('🛑 Local grade processing DISABLED');
  console.log('   Reload the page for changes to take effect');
}

/**
 * Enable validation mode (run both local and backend, compare results)
 */
export function enableValidationMode(): void {
  setFeatureFlags({
    useLocalGradeProcessing: true,
    validateAgainstBackend: true,
    logGradeProcessing: true
  });
  console.log('🔍 Validation mode ENABLED');
  console.log('   Both local and backend processing will run');
  console.log('   Check console for comparison results');
  console.log('   Reload the page for changes to take effect');
}

// Expose to window for easy testing in console
if (typeof window !== 'undefined') {
  (window as any).ionoffFeatureFlags = {
    get: getFeatureFlags,
    set: setFeatureFlags,
    reset: resetFeatureFlags,
    enableLocal: enableLocalGradeProcessing,
    disableLocal: disableLocalGradeProcessing,
    enableValidation: enableValidationMode
  };
  
  console.log('💡 Feature flags available at window.ionoffFeatureFlags');
  console.log('   Try: ionoffFeatureFlags.enableLocal()');
}

