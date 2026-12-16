/**
 * Page manifest — the single place a page is declared.
 *
 * Adding a screen used to mean editing `routes.tsx` AND `Sidebar.tsx` and hoping
 * the two lists stayed in sync. Now it is one entry here: the router and the
 * sidebar are both derived from this array.
 */
import type { ComponentType } from 'react';
import type { IconName } from '@/components/ui/Icon';

import { EvolutionPage } from '@/features/EvolutionPage';
import { JobsPage } from '@/features/jobs/JobsPage';
import { JobDetailPage } from '@/features/job-detail/JobDetailPage';
import { IncidentsPage } from '@/features/incidents/IncidentsPage';
import { PolicyPage } from '@/features/policy/PolicyPage';
import { RulesPage } from '@/features/rules/RulesPage';
import { SettingsPage } from '@/features/settings/SettingsPage';
import { MetricsPage } from '@/features/metrics/MetricsPage';
import { SystemPage } from '@/features/system/SystemPage';
import { LogsPage } from '@/features/logs/LogsPage';

/** Data the shell already has, so a page can ask for a nav badge without its own query. */
export interface BadgeContext {
  blockedCount: number;
}

export interface PageDef {
  id: string;
  /** react-router path */
  path: string;
  label: string;
  icon: IconName;
  /** sidebar section; pages with the same group render together */
  group: string;
  Component: ComponentType;
  /** show in the sidebar (detail/drill-down routes set false) */
  nav: boolean;
  badge?: (ctx: BadgeContext) => number | undefined;
  /** red badge when the count is actionable */
  badgeAlert?: boolean;
}

import { SkillsPage, KnowledgePage, ConnectPage } from '@/features/studio/Studio';
import { EvaluationPage } from '@/features/EvaluationPage';
export const PAGES: PageDef[] = [
  {
    id: 'jobs',
    path: '/jobs',
    label: '诊断任务',
    icon: 'list',
    group: '工作台',
    Component: JobsPage,
    nav: true,
  },
  {
    id: 'incidents',
    path: '/incidents',
    label: '故障归并',
    icon: 'network',
    group: '工作台',
    Component: IncidentsPage,
    nav: true,
  },
  {id:'skills',path:'/skills',label:'诊断技能',icon:'terminal',group:'工作台',Component:SkillsPage,nav:true},
  {id:'knowledge',path:'/knowledge',label:'案例知识库',icon:'database',group:'工作台',Component:KnowledgePage,nav:true},
  {id:'connect',path:'/connect',label:'Agent 与 MCP',icon:'cpu',group:'工作台',Component:ConnectPage,nav:true},
  {
    id: 'job-detail',
    path: '/jobs/:id',
    label: '任务详情',
    icon: 'file',
    group: '工作台',
    Component: JobDetailPage,
    nav: false,
  },
  {
    id: 'policy',
    path: '/policy',
    label: '策略执行',
    icon: 'shield',
    group: '工作台',
    Component: PolicyPage,
    nav: true,
    badge: (ctx) => ctx.blockedCount || undefined,
    badgeAlert: true,
  },
    {
      id: 'rules',
    path: '/rules',
    label: '触发规则',
    icon: 'sliders',
    group: '工作台',
    Component: RulesPage,
      nav: true,
    },
    {
      id: 'settings',
      path: '/settings',
      label: '设置',
      icon: 'settings',
      group: '管理',
      Component: SettingsPage,
      nav: true,
    },
  {
    id: 'evolution', path: '/evolution', label: '诊断进化', icon: 'network', group: '观测', Component: EvolutionPage, nav: true
  },
  {
    id:'evaluation',path:'/evaluation',label:'评测中心',icon:'chart',group:'观测',Component:EvaluationPage,nav:true
  },
  {
    id: 'metrics',
    path: '/metrics',
    label: '指标看板',
    icon: 'chart',
    group: '观测',
    Component: MetricsPage,
    nav: true,
  },
  {
    id: 'logs',
    path: '/logs',
    label: '运行日志',
    icon: 'terminal',
    group: '观测',
    Component: LogsPage,
    nav: true,
  },
  {
    id: 'system',
    path: '/system',
    label: '系统状态',
    icon: 'cpu',
    group: '观测',
    Component: SystemPage,
    nav: true,
  },
];

export const NAV_PAGES = PAGES.filter((p) => p.nav);

export const NAV_GROUPS: string[] = NAV_PAGES.reduce<string[]>((acc, p) => {
  if (!acc.includes(p.group)) acc.push(p.group);
  return acc;
}, []);

/** Landing route — first navigable page. */
export const HOME_PATH = NAV_PAGES[0]?.path ?? '/jobs';
