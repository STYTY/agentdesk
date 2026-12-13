/** 主窗口与通知窗口之间传递的通知载荷。 */
export interface NotifyPayload {
  id: string;
  tone: 'ok' | 'warn' | 'err' | 'info';
  title: string;
  description?: string;
  actionLabel?: string;
  jobId?: string;
}
