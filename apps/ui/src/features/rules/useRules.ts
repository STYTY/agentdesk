import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { dryRunRules, fetchTriggerRules, patchTriggerRule } from '@/lib/api';
import type { TriggerRule } from '@/lib/types';

export function useTriggerRules() {
  return useQuery({
    queryKey: ['trigger-rules'],
    queryFn: fetchTriggerRules,
    staleTime: 10_000,
  });
}

export function usePatchTriggerRule() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      patch,
    }: {
      id: string;
      patch: Partial<Pick<TriggerRule, 'enabled' | 'keywords' | 'weight' | 'cooldownSec'>>;
    }) => patchTriggerRule(id, patch),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['trigger-rules'] });
    },
  });
}

export function useDryRun() {
  return useMutation({
    mutationFn: (ruleIds: string[]) => dryRunRules(ruleIds),
  });
}
