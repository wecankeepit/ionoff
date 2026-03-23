import { ArtificialAnalysisResponse, AIModel } from '../types';

export class ArtificialAnalysisService {
  private static readonly BACKEND_BASE_URL = 'https://your-cloud-run-endpoint';
  private static readonly MODELS_ENDPOINT = '/getTopModels';

  /**
   * Retrieve the latest LLM leaderboard data from our backend
   */
  static async getModels(): Promise<ArtificialAnalysisResponse[]> {
    try {
      // For now, we'll use the backend endpoint that returns processed models
      // This is a placeholder - in practice, we'd call getTopModels directly
      throw new Error('Use getTopModels() instead of getModels() for processed data');
    } catch (error) {
      console.error('Error fetching models:', error);
      throw error;
    }
  }

  /**
   * Get top T models after deduplication by developer via our backend
   */
  static async getTopModels(targetCount: number = 2): Promise<AIModel[]> {
    try {
      console.log(`🔍 Fetching top ${targetCount} models via backend...`);
      
      // Call our backend Cloud Function
      const response = await fetch(`${this.BACKEND_BASE_URL}${this.MODELS_ENDPOINT}?targetCount=${targetCount}`, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      });

      if (!response.ok) {
        throw new Error(`Backend API error: ${response.status} ${response.statusText}`);
      }

      const data = await response.json();
      
      if (!data.success) {
        throw new Error(data.error || 'Failed to fetch models');
      }

      console.log(`📊 Retrieved ${data.models.length} models from backend`);
      console.log(`🎯 Total available models: ${data.totalAvailable}`);
      console.log(`🏆 Selected top ${data.models.length} models:`, data.models.map((m: AIModel) => ({
        name: m.name,
        creator: m.modelCreator,
        intelligenceIndex: m.intelligenceIndex,
        openrouterId: m.openrouterId
      })));

      return data.models;
    } catch (error) {
      console.error('Error getting top models:', error);
      throw error;
    }
  }
}
