import { db } from '../../firebase/config';
import { collection, query, where, getDocs } from 'firebase/firestore';

export interface SplashContrastConfig {
  // Video URLs
  urlLeft: string;
  urlRight: string;
  
  // Video timing
  timeStartLeft: number;
  timeStartRight: number;
  durationLeft: number;
  durationRight: number;
  
  // Video headings
  headingLeft: string;
  headingRight: string;
  
  // Timing control
  blockOneTime?: number; // Duration (ms) from login screen load to modal animation end
  
  // Visual control
  contrastRatio?: number; // Opacity for inactive videos (0-1, default 0.15)
  
  // Post-video tagline (Block 3)
  postVideoTagline?: string; // Text to show after videos finish
  postVideoTaglineDuration?: number; // Duration (ms) to show tagline
  
  // Block 0 (Welcome screen) content
  ionoffSubtitle?: string; // Optional line above ionoff logo (if empty, skipped)
  ionoffCallToAction?: string; // Line below ionoff logo (e.g. "click anywhere to launch")
  
  // Version metadata
  active?: boolean;
  name?: string;
  description?: string;
}

export class SplashContrastService {
  /**
   * Fetch a random active splash contrast configuration from Firestore
   * Returns one randomly selected configuration from all active versions
   */
  static async getSplashContrastConfig(): Promise<SplashContrastConfig | null> {
    try {
      console.log('🔍 Fetching active splash contrast configs from Firestore...');

      // Query all active splash contrast versions
      const versionsRef = collection(db, 'system', 'splashContrasts', 'versions');
      const activeQuery = query(versionsRef, where('active', '==', true));
      const querySnapshot = await getDocs(activeQuery);

      if (querySnapshot.empty) {
        console.warn('⚠️ No active splash contrast configs found in Firestore');
        return null;
      }

      // Get all active versions
      const activeVersions: SplashContrastConfig[] = [];
      querySnapshot.forEach((doc) => {
        const data = doc.data() as SplashContrastConfig;
        activeVersions.push({
          ...data,
          name: doc.id, // Include document ID as name
        });
      });

      console.log(`📊 Found ${activeVersions.length} active splash contrast version(s)`);

      // Randomly select one
      const randomIndex = Math.floor(Math.random() * activeVersions.length);
      const selectedVersion = activeVersions[randomIndex];

      console.log(`🎲 Randomly selected version: "${selectedVersion.name || 'unnamed'}"`, selectedVersion);

      return selectedVersion;
    } catch (error) {
      console.error('❌ Error fetching splash contrast config from Firestore:', error);
      return null;
    }
  }
}

