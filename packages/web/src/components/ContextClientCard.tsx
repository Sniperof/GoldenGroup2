import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import ClientSnapshot, { type ClientSnapshotData } from './ClientSnapshot';

type Props = {
  fallback?: React.ReactNode;
  /** Called with the card once the server allowed it (null when it did not). */
  onLoaded?: (snapshot: ClientSnapshotData | null) => void;
  path: `/clients/${number}/snapshot` | `/installed-devices/${number}` | `/field-visits/${number}` |
    `/open-tasks/${number}` | `/telemarketing/task-lists/${string}/items/${string}/client-details`;
};

export default function ContextClientCard({ path, fallback, onLoaded }: Props) {
  return <CardRequest key={path} path={path} fallback={fallback} onLoaded={onLoaded} />;
}

function CardRequest({ path, fallback, onLoaded }: Props) {
  const [data, setData] = useState<ClientSnapshotData | null>();
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    api.clientCard(path, signal).then(({ snapshot }) => {
      if (signal.aborted) return;
      setData(snapshot ?? null);
      onLoaded?.(snapshot ?? null);
    }).catch(() => {
      if (signal.aborted) return;
      setData(null);
      onLoaded?.(null);
    });
    return () => controller.abort();
  }, [path, attempt, onLoaded]);
  if (data === undefined) return <p role="status" className="p-4 text-sm">جارٍ تحميل معلومات الزبون…</p>;
  if (!data && fallback != null) return <>{fallback}</>;
  if (!data) return <div role="status" className="rounded-xl bg-slate-50 p-4 text-sm">
    تعذّر عرض بطاقة الزبون ضمن هذا السياق.
    <button type="button" className="mx-2 font-bold text-blue-700" onClick={() => {setData(undefined); retry(n => n+1);}}>إعادة المحاولة</button>
  </div>;
  return <ClientSnapshot data={data}/>;
}
