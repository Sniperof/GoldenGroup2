import { Link } from 'react-router-dom';
import { getOpenTaskDetailPath } from '../../lib/taskRoutes';

const LABELS = new Map([
  ['visit', 'زيارة'], ['task', 'مهمة'], ['part', 'تركيب'], ['installment', 'قسط'], ['result', 'نتيجة'],
]);

export default function BlockingRecordLinks({ references }: { references: unknown }) {
  if (!Array.isArray(references)) return null;
  return references.map(reference => {
    if (!Number.isSafeInteger(reference?.id) || reference.id <= 0) return null;
    const label = LABELS.get(reference.kind);
    if (!label) return null;
    const path = reference.kind === 'visit' ? `/field-visits/${reference.id}`
      : reference.kind === 'task' && typeof reference.taskType === 'string'
        ? getOpenTaskDetailPath(reference.taskType, reference.id)
        : null;
    const text = `${label} رقم ${reference.id}`;
    const key = `${reference.kind}-${reference.id}`;
    return path
      ? <Link key={key} to={path} className="block underline">{text}</Link>
      : <span key={key} className="block">{text}</span>;
  });
}
