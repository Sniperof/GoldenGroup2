import type { ComponentType, ReactNode } from 'react';

/**
 * The data shape passed to all task detail components.
 * Tasks loaded from API have all these fields.
 */
export interface TaskDetailData {
  task: any;       // OpenTask + joined fields (clientSnapshot, contractSnapshot, etc.)
  activity: any[]; // task_activity_log entries
  calls: any[];    // call entries
  devices: any[];  // open_task_devices entries
  preOffers: any[]; // open_task_pre_offers entries (used by device_demo)
}

/**
 * Props passed to a custom result renderer for a task type.
 * Each task type's result UI receives the full task and result-specific data.
 */
export interface TaskResultRendererProps {
  task: any;
  preOffers?: any[];
}

export interface TaskResultModalProps {
  visitId: number;
  taskId: number;
  task: any;
  preOffers?: any[];
  onClose: () => void;
  onSaved: () => void;
}

/**
 * The type's own section in «نظرة عامة» (task-detail-page.md §2.2).
 * The six tabs are fixed for every type; a type adds content only here,
 * in the fourth indicator, and in the result fields.
 */
export interface TypeSectionDef {
  id: string;
  title: string;
  subtitle?: string;
  render: (data: TaskDetailData) => ReactNode;
  /** The content brings its own section cards (no SectionShell wrapper). */
  bare?: boolean;
}

/**
 * A task type extension provides task-type-specific UI on top of the base template.
 */
export interface TaskTypeExtension {
  /** The type's own sections, shown in «نظرة عامة» after the appointment and team. */
  typeSections?: TypeSectionDef[];
  /** The fourth indicator of the operational strip (§2.1). Defaults to the expected follow-up. */
  indicator?: (data: TaskDetailData) => ReactNode;
  /** Primary actions in the header card, e.g. «تسجيل تحصيل من المكتب» or the maintenance receipt. */
  headerActions?: (data: TaskDetailData) => ReactNode;
  /** The type's own sections in «التنفيذ والنتيجة», between the result and the attempts. */
  resultSections?: (data: TaskDetailData) => ReactNode;
  /** Actions shown under the effective result — only for an office result (§3.5). */
  resultActions?: (data: TaskDetailData) => ReactNode;
  /** Renderer for extra result details (e.g. device demo offers). */
  ResultRenderer?: ComponentType<TaskResultRendererProps>;
}
