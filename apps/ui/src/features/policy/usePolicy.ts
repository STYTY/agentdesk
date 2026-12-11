import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  fetchDecisions,
  fetchPolicyRules,
  flagDecision,
  togglePolicyRule,
} from '@/lib/api';
import type { PolicyVerdict } from '@/lib/types';

export function usePolicyRules() {
  return useQuery({
    queryKey: ['policy-rules'],
    queryFn: fetchPolicyRules,
    staleTime: 10_000,
  });
}

export function useDecisions(verdict: PolicyVerdict | 'all') {
  return useQuery({
    queryKey: ['decisions', verdict],
    queryFn: () => fetchDecisions({ verdict }),
    refetchInterval: 5000,
    staleTime: 2000,
  });
}

export function useTogglePolicyRule() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => togglePolicyRule(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['policy-rules'] });
    },
  });
}

export function useFlagDecision() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => flagDecision(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['decisions'] });
    },
  });
}
