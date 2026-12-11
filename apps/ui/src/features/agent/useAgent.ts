import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchAgent, fetchSkills, setAgentMode, triggerChatDemo } from '@/lib/api';
import type { AgentMode } from '@/lib/types';
import { useToast } from '@/store/toast';

/** Agent backend + skill inventory. Polls so a mode switch shows up fast. */
export function useAgentQuery() {
  return useQuery({
    queryKey: ['agent'],
    queryFn: fetchAgent,
    refetchInterval: 5000,
    staleTime: 2000,
  });
}

export function useSkillsQuery() {
  return useQuery({
    queryKey: ['skills'],
    queryFn: fetchSkills,
    staleTime: 15_000,
  });
}

export function useSetAgentMode() {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (mode: AgentMode) => setAgentMode(mode),
    onSuccess: (res) => {
      toast.push('ok', `Agent 后端已切换为 ${res.mode}`);
      void qc.invalidateQueries({ queryKey: ['agent'] });
      void qc.invalidateQueries({ queryKey: ['system'] });
    },
    onError: (e: Error) => toast.push('err', e.message),
  });
}

/** Fire the canonical incident message (chat + log file) at the engine. */
export function useSendDemo() {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: triggerChatDemo,
    onSuccess: (res) => {
      toast.push('ok', res.attached ? '已发送消息 + 日志文件，Agent 开始诊断' : '已发送诊断消息');
      void qc.invalidateQueries({ queryKey: ['jobs'] });
      void qc.invalidateQueries({ queryKey: ['chat'] });
    },
    onError: (e: Error) => toast.push('err', e.message),
  });
}
