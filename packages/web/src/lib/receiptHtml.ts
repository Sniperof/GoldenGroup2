export interface ReceiptDocument {
  id:number|string; receiptNumber:string; issuedAt:string; voidedAt:string|null; replacesReceiptId:number|string|null; replacesReceiptNumber?:string|null;
  snapshot: {
    title:string; customer:string|null; contract:string|null; device:string|null; branch:string|null; taskLabel:string|null;
    taskId:number|null; visitId:number|null; resultId:number|null; executedTeam:string|null; recordedBy:string|null;
    closingEmployee:string|null; date:string; originReceiptNumber?:string|null; deviceSerialNumbers?:string[]; parts:Array<{name:string;quantity:number;action:string;amount:number|null;code?:string|null}>;
    payments:Array<{amount:number;method:string|null;currency:string|null;originalAmount:number|null;exchangeRate:number|null}>;
    installments:Array<{number:number|null;dueDate:string|null;amount:number}>;
    financial:{parts:number|null;transport:number|null;assembly:number|null;discount:number|null;due:number|null;paid:number;remaining:number|null;remainingBefore?:number|null;installmentRef?:string|null;
      usd?:{before:number;settled:number;remaining:number;dayRate:number;dueTodaySyp:number|null}|null}|null;
  }
}
const esc=(x:unknown)=>String(x??'—').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
const amt=(x:number|null|undefined)=>x==null?'—':Number(x).toLocaleString('en-US',{maximumFractionDigits:2});
const fmtDate=(x:string|null|undefined)=>!x?'—':(Number.isFinite(Date.parse(x))?new Intl.DateTimeFormat('ar-SY',{dateStyle:'short',timeZone:'Asia/Damascus',numberingSystem:'latn'}).format(new Date(x)):'—');
const methods:Record<string,string>={hand:'نقداً',cash:'نقداً',usd_cash:'نقداً',transfer:'حوالة',barter:'مقايضة',bank_transfer:'حوالة بنكية',sham_cash:'شام كاش',syriatel_cash:'سيرياتيل كاش',mtn_cash:'إم تي إن كاش',alharam:'الهرم',mixed:'طرق متعددة'};
const method=(value:string|null)=>value?methods[value]??'طريقة دفع أخرى':'غير محددة';

/** Render only the issued snapshot; escape every data-derived value. */
export function receiptHtml(document:ReceiptDocument):string{
 const s=document.snapshot;
 const field=(title:string,value:unknown)=>`<div class="field"><small>${esc(title)}</small><b>${esc(value)}</b></div>`;
 const line=(label:string,value:number|null|undefined,style='')=>value==null?'':`<div class="line ${style}"><span>${esc(label)}</span><b dir="ltr">${esc(amt(value))}</b></div>`;
 const parts=s.parts?.length?`<h2>القطع المسلّمة والمركّبة</h2><table><thead><tr><th>القطعة</th><th>الإجراء</th><th>الكمية</th><th class="amount">القيمة (ل.س)</th></tr></thead><tbody>${s.parts.map(x=>`<tr><td>${esc(x.name)}${x.code?`<small class="code">${esc(x.code)}</small>`:''}</td><td>${esc(x.action)}</td><td>${esc(x.quantity)}</td><td class="amount">${esc(amt(x.amount))}</td></tr>`).join('')}</tbody></table>`:'';
 const serials=(s.deviceSerialNumbers??[]).filter(value=>typeof value==='string'&&value.trim());
 const serialField=serials.length?field(serials.length===1?'الرقم التسلسلي للجهاز':'الأرقام التسلسلية للأجهزة',serials.join(' / ')):'';
 const f=s.financial;
 // Owed in USD: show the balance in USD, as the contract's legal copy does, with the day rate.
 const usd=f?.usd;
 const usdTotals=f&&usd?`<h2>الملخص المالي لهذه العملية</h2><div class="summary"><div>${line('المتبقي من القسط قبل القبض ($)',usd.before)}${line('سعر صرف يوم القبض (ل.س)',usd.dayRate)}${line('المستحق يوم القبض (ل.س)',usd.dueTodaySyp,'total')}</div><div>${line('المقبوض بهذه العملية (ل.س)',f.paid,'paid')}${line('المسدَّد من القسط ($)',usd.settled)}${line('المتبقي من القسط ($)',usd.remaining,'total')}${f.installmentRef?field('الاستحقاق المرتبط',f.installmentRef):''}</div></div>`:'';
 const totals=usdTotals?usdTotals:f?`<h2>الملخص المالي لهذه العملية - ل.س</h2><div class="summary"><div>${line('قيمة القطع',f.parts)}${line('أجور النقل',f.transport)}${line('أجور الصيانة والتركيب',f.assembly)}${line('الحسم',f.discount)}${line(f.remainingBefore!=null?'المستحق قبل القبض':'صافي المستحق',f.due,'total')}</div><div>${line('المقبوض بهذه العملية',f.paid,'paid')}${line('المتبقي',f.remaining,'total')}${f.installmentRef?field('الاستحقاق المرتبط',f.installmentRef):''}</div></div>`:'';
 const pay=s.payments?.length?`<h2>تفاصيل المقبوض فعلياً</h2><table><thead><tr><th>طريقة الدفع</th><th>العملة الأصلية</th><th class="amount">المقبوض (ل.س)</th></tr></thead><tbody>${s.payments.map(x=>`<tr><td>${esc(method(x.method))}</td><td><bdi>${esc(amt(x.originalAmount))} ${esc((x.currency??'').toUpperCase())}</bdi>${(x.currency??'').toUpperCase()==='USD'&&x.exchangeRate?`<small>بسعر ${esc(amt(x.exchangeRate))} ل.س</small>`:''}</td><td class="amount">${esc(amt(x.amount))}</td></tr>`).join('')}</tbody></table>`:'';
 const inst=s.installments?.length?`<h2>الأقساط الناتجة عن هذه المحاولة</h2><table><thead><tr><th>القسط</th><th>تاريخ الاستحقاق</th><th class="amount">المبلغ (ل.س)</th></tr></thead><tbody>${s.installments.map(x=>`<tr><td>${esc(x.number)}</td><td>${esc(fmtDate(x.dueDate))}</td><td class="amount">${esc(amt(x.amount))}</td></tr>`).join('')}</tbody></table><p class="note">الأقساط التزامات مستقبلية، وليست مبالغ مقبوضة.</p>`:'';
 const title=s.title||'وصل نتيجة مهمة';
 return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
 <style>@page{size:A5;margin:9mm}*{box-sizing:border-box}body{margin:0;color:#17313B;background:#fff;font:12px/1.45 'Noto Sans Arabic',Tahoma,Arial,sans-serif}
 main{max-width:148mm;margin:auto;padding:16px}@media print{main{max-width:none;padding:0}}header{display:flex;justify-content:space-between;align-items:flex-start;gap:14px;border-bottom:1.5px solid #17313B;padding-bottom:10px}
 h1{font-size:21px;margin:0}header .brand{direction:ltr;font-weight:800;font-family:Arial,sans-serif;letter-spacing:1px;font-size:15px;text-align:left}header .number{font-weight:bold;font-family:Arial,sans-serif;direction:ltr;text-align:left}small{display:block;color:#55676F;font-size:10px}
 .state{margin:4px 0;color:#21694B;font-size:10px;font-weight:bold}.void{padding:9px;margin:8px 0;background:#fce8e7;color:#9b2424;font-weight:800;border:1px solid #e8aaaa}
 .meta{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px 12px;padding:12px 0;border-bottom:1px solid #d9e1e3}.field b{display:block;overflow-wrap:anywhere}
 h2{border-right:3px solid #947038;padding-right:7px;font-size:13px;margin:12px 0 5px}
 table{width:100%;border-collapse:collapse;font-size:11px}th,td{text-align:right;border-bottom:1px solid #dfe5e7;padding:5px 4px;vertical-align:middle}thead{background:#eff3f3;color:#4b606a}.amount{text-align:left;direction:ltr;white-space:nowrap} .code{direction:ltr;text-align:right}
 .summary{display:grid;grid-template-columns:1fr 1fr;gap:10px;background:#f1f5f5;padding:9px;border:1px solid #d9e1e3}.summary>div+div{border-right:1px solid #d9e1e3;padding-right:10px}.line{display:flex;justify-content:space-between;gap:5px;margin:3px 0}.total{font-weight:800;border-top:1px solid #b9c9cc;padding-top:4px;margin-top:5px}.paid{font-size:14px;color:#21694B}.note,footer{font-size:10px;color:#55676F}.sign{display:flex;gap:20px;margin-top:20px}.sign div{flex:1;padding-top:4px;border-top:1px solid #b9c9cc;color:#55676F;font-size:10px;text-align:center}
 footer{margin-top:14px;padding-top:7px;border-top:1px solid #d9e1e3}.meta,h2,.summary,tr,.sign{break-inside:avoid}
 </style></head><body><main><header><div><h1>${esc(title)}</h1><p class="state">${document.voidedAt?'وصل ملغى':'وصل معتمد'}</p></div><div><div class="brand">GOLDEN GROUP</div><small style="text-align:left">رقم الوصل</small><div class="number">${esc(document.receiptNumber)}</div></div></header>
 ${document.voidedAt?`<div class="void">ملغى - لا يُعتد بهذا الوصل كوثيقة سارية (${esc(fmtDate(document.voidedAt))})</div>`:''}
 <div class="meta">${field('الزبون',s.customer)}${field('تاريخ العملية',fmtDate(s.date))}
 ${s.contract||s.device?field('العقد / الجهاز',[s.contract,s.device].filter(Boolean).join(' / ')):''}${field('الفرع',s.branch)}
 ${serialField}${s.taskId?field('المهمة / الزيارة',[s.taskId,s.visitId].filter(Boolean).join(' / ')):''}${s.taskLabel?field('نوع المهمة / العملية',s.taskLabel):''}
 ${s.executedTeam?field('الفريق المنفّذ',s.executedTeam):''}${s.closingEmployee?field('موظف التسكير',s.closingEmployee):''}
 ${s.recordedBy?field('الموظف مسجّل العملية',s.recordedBy):''}${field('تاريخ إصدار الوصل',fmtDate(document.issuedAt))}${s.originReceiptNumber?field('مرجع وصل الاستحقاق',s.originReceiptNumber):''}${document.replacesReceiptNumber?field('بديل عن الوصل',document.replacesReceiptNumber):''}</div>
 ${parts}${totals}${pay}${inst}
 <p class="note">هذا الوصل يثبت هذه العملية فقط. إعادة الطباعة لا تسجّل حركة مالية أو مخزنية جديدة.</p><div class="sign"><div>اعتماد الموظف</div><div>توقيع المستلم (عند الحاجة)</div></div><footer>نسخة الزبون · ${esc(document.receiptNumber)}</footer></main></body></html>`;
}
