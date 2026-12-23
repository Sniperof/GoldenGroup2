import { useEffect, useMemo, useRef, useState } from 'react';
import { Printer, FileText } from 'lucide-react';
import { api } from '../../lib/api';
import Modal from '../ui/Modal';
import Button from '../ui/Button';

import { receiptHtml, type ReceiptDocument } from '../../lib/receiptHtml';
export type { ReceiptDocument } from '../../lib/receiptHtml';
export default function ReceiptDocumentsModal({source,id,onClose}:{source:'task'|'client';id:number;onClose:()=>void}){
 const [docs,setDocs]=useState<ReceiptDocument[]>([]),[selected,setSelected]=useState<string|null>(null),[busy,setBusy]=useState(true),[error,setError]=useState(false),[ready,setReady]=useState(false);
 const iframe=useRef<HTMLIFrameElement|null>(null);
 useEffect(()=>{let active=true;setBusy(true);setError(false);setReady(false);
  const request=source==='task'?api.openTasks.receipts(id):api.clients.accountReceipts(id);
  request.then((data:ReceiptDocument[])=>{if(active){setDocs(data);setSelected(data[0]?String(data[0].id):null)}}).catch(()=>{if(active)setError(true)}).finally(()=>{if(active)setBusy(false)});
  return()=>{active=false};
 },[source,id]);
 const doc=docs.find(d=>String(d.id)===selected);
 const content=useMemo(()=>doc?receiptHtml(doc):'', [doc]);
 return <Modal isOpen onClose={onClose} title="الوصولات المعتمدة" size="2xl" footer={<><Button variant="secondary" onClick={onClose}>إغلاق</Button><Button icon={Printer} disabled={!doc||!ready||busy} onClick={()=>iframe.current?.contentWindow?.print()}>طباعة / حفظ PDF</Button></>}>
 <div className="space-y-4 p-5" dir="rtl">{busy?<div className="text-center text-slate-500">جارٍ تحميل الوصولات…</div>:error?<div className="text-rose-700">تعذّر تحميل الوصولات. تحقق من صلاحيتك أو أعد المحاولة.</div>:!docs.length?<div className="text-slate-500 text-center">لا توجد وصولات صادرة ضمن النطاق المسموح.</div>:<>
 <div className="flex flex-wrap gap-2">{docs.map(d=><button type="button" key={d.id} onClick={()=>{if(String(d.id)!==selected){setReady(false);setSelected(String(d.id));}}} className={`rounded-lg border px-3 py-2 text-sm font-bold ${String(d.id)===selected?'border-slate-800 bg-slate-100':'border-slate-200'}`}><FileText className="inline h-4 w-4 ml-1"/><bdi>{d.receiptNumber}</bdi> {d.voidedAt?'· ملغى':''}</button>)}</div>
 {doc&&<iframe key={doc.id} ref={iframe} title="معاينة الوصل" sandbox="allow-same-origin allow-modals" srcDoc={content} onLoad={()=>setReady(true)} className="w-full min-h-[65vh] rounded-xl border border-slate-200 bg-white"/>}</>}</div>
 </Modal>;
}
