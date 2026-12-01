import { useState, useRef, useEffect } from 'react';
import { useWorkspace } from '@/context/WorkspaceContext';
import { generateAI } from '@/lib/ai';

export interface AIGenerationParams {
  toolId: string;
  model?: string;
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  maxTokens?: number;
  creditCost?: number;
  inputData?: Record<string, any>;
}

export function useAIGenerate() {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { workspace, refreshWorkspace } = useWorkspace();
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const generate = async (params: AIGenerationParams) => {
    if (!workspace) {
      throw new Error('No workspace selected');
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setLoading(true);
    setError(null);

    try {
      const result = await generateAI({
        workspaceId: workspace.id,
        type: params.toolId,
        model: params.model,
        systemPrompt: params.systemPrompt,
        userPrompt: params.userPrompt,
        creditCost: params.creditCost ?? 1,
        responseFormatJson: true,
        inputs: params.inputData,
        signal: controller.signal,
      });

      await refreshWorkspace();
      return result.content;
    } catch (err: any) {
      if (err?.code !== 'aborted') {
        setError(err.message || 'An unexpected error occurred');
      }
      throw err;
    } finally {
      setLoading(false);
    }
  };

  return { generate, loading, error };
}
