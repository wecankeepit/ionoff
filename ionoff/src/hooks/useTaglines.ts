import { useState, useEffect, useCallback } from 'react';
import { TaglineService } from '../services/taglineService';

export const useTaglines = () => {
  const [taglines, setTaglines] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchTaglines = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      
      console.log('🚀 Fetching taglines from Firestore...');
      const fetchedTaglines = await TaglineService.getTaglines();
      
      setTaglines(fetchedTaglines);
      console.log(`✅ Loaded ${fetchedTaglines.length} taglines successfully`);
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Failed to fetch taglines';
      setError(errorMessage);
      console.error('❌ Tagline fetching failed:', errorMessage);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchTaglines();
  }, [fetchTaglines]);

  return {
    taglines,
    loading,
    error,
    refetch: fetchTaglines
  };
};

























