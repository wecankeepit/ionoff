/**
 * Production Mode Configuration
 * 
 * NOTE: This file is no longer used directly.
 * The prodMode value is now read from Firestore: system/config.prodMode
 * 
 * To toggle prodMode:
 * 1. Go to Firebase Console → Firestore
 * 2. Navigate to: system/config
 * 3. Set field: prodMode = true (to hide controls) or false (to show)
 * 
 * Or run: npm run toggle-prod-mode (requires Firebase Admin SDK setup)
 * 
 * When prodMode is true, the following controls are hidden:
 * - cleanview toggle
 * - +human toggle
 * - selfeval toggle
 * - TxT toggle
 * - admin toggle
 * 
 * The actual value is loaded by the useProdMode() hook from:
 * src/hooks/useProdMode.ts
 */

// This constant is kept for reference but is not used by the app
export const PROD_MODE_DEFAULT = false;
