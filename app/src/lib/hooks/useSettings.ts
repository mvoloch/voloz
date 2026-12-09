import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from '@/components/ui/use-toast';
import { apiClient } from '@/lib/api/client';
import type {
  CaptureSettings,
  CaptureSettingsUpdate,
  GenerationSettings,
  GenerationSettingsUpdate,
} from '@/lib/api/types';

export const CAPTURE_SETTINGS_KEY = ['settings', 'captures'] as const;
const GENERATION_SETTINGS_KEY = ['settings', 'generation'] as const;

/**
 * Hook for capture/refine defaults. Reads from the server and writes partial
 * updates with optimistic cache mutation so toggles stay snappy while the
 * PUT round-trip settles.
 */
export function useCaptureSettings() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();

  const query = useQuery({
    queryKey: CAPTURE_SETTINGS_KEY,
    queryFn: () => apiClient.getCaptureSettings(),
    staleTime: Infinity,
  });

  const mutation = useMutation({
    mutationFn: (patch: CaptureSettingsUpdate) => apiClient.updateCaptureSettings(patch),
    onMutate: async (patch) => {
      await queryClient.cancelQueries({ queryKey: CAPTURE_SETTINGS_KEY });
      const previous = queryClient.getQueryData<CaptureSettings>(CAPTURE_SETTINGS_KEY);
      if (previous) {
        queryClient.setQueryData<CaptureSettings>(CAPTURE_SETTINGS_KEY, {
          ...previous,
          ...patch,
        });
      }
      return { previous };
    },
    onError: (err, _patch, ctx) => {
      if (ctx?.previous) {
        queryClient.setQueryData(CAPTURE_SETTINGS_KEY, ctx.previous);
      }
      // The rollback alone looked like the click did nothing.
      toast({ title: t('settings.saveFailed'), description: err.message, variant: 'destructive' });
    },
    onSettled: (data, _err, patch) => {
      if (data) queryClient.setQueryData(CAPTURE_SETTINGS_KEY, data);
      // /capture/readiness resolves stt_model / llm_model live on each
      // call, but its cached response keeps serving the previous
      // model's state until the next 5 s poll. Invalidate on model
      // swaps so the readiness checklist re-checks immediately.
      if (
        patch.stt_model !== undefined ||
        patch.llm_model !== undefined ||
        patch.auto_refine !== undefined ||
        patch.custom_llm_endpoint !== undefined ||
        patch.custom_llm_model !== undefined ||
        patch.custom_stt_endpoint !== undefined ||
        patch.custom_stt_model !== undefined
      ) {
        queryClient.invalidateQueries({ queryKey: ['capture-readiness'] });
      }
      // A shorter audio retention deletes audio on the server right away.
      if (patch.audio_retention !== undefined) {
        queryClient.invalidateQueries({ queryKey: ['captures'] });
      }
    },
  });

  return {
    settings: query.data,
    isLoading: query.isLoading,
    update: mutation.mutate,
  };
}

/**
 * Hook for long-form TTS generation defaults. Same optimistic pattern as
 * ``useCaptureSettings``.
 */
export function useGenerationSettings() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();

  const query = useQuery({
    queryKey: GENERATION_SETTINGS_KEY,
    queryFn: () => apiClient.getGenerationSettings(),
    staleTime: Infinity,
  });

  const mutation = useMutation({
    mutationFn: (patch: GenerationSettingsUpdate) =>
      apiClient.updateGenerationSettings(patch),
    onMutate: async (patch) => {
      await queryClient.cancelQueries({ queryKey: GENERATION_SETTINGS_KEY });
      const previous = queryClient.getQueryData<GenerationSettings>(GENERATION_SETTINGS_KEY);
      if (previous) {
        queryClient.setQueryData<GenerationSettings>(GENERATION_SETTINGS_KEY, {
          ...previous,
          ...patch,
        });
      }
      return { previous };
    },
    onError: (err, _patch, ctx) => {
      if (ctx?.previous) {
        queryClient.setQueryData(GENERATION_SETTINGS_KEY, ctx.previous);
      }
      toast({ title: t('settings.saveFailed'), description: err.message, variant: 'destructive' });
    },
    onSettled: (data) => {
      if (data) queryClient.setQueryData(GENERATION_SETTINGS_KEY, data);
    },
  });

  return {
    settings: query.data,
    isLoading: query.isLoading,
    update: mutation.mutate,
  };
}
