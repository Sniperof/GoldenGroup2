import {maintenanceNotesRequired, maintenanceReadingKeys as readingKeys} from '@golden-crm/shared';
import type { PoolClient } from 'pg';

export class MaintenanceInputError extends Error { status=400 }
const missing=(v:unknown)=>v==null || typeof v==='string' && !v.trim();
const requireInput=(valid:unknown,message:string)=>{if(!valid) throw new MaintenanceInputError(message)};
const amount=(v:unknown)=> !missing(v) && ['number','string'].includes(typeof v) && Number.isFinite(Number(v)) && Number(v)>=0;
const positive=(v:unknown)=>amount(v) && Number.isSafeInteger(Number(v)) && Number(v)>0;

// Both current TechStateForm variants display these inputs unconditionally.
export {readingKeys};
export function validateReading(b:any){
  requireInput(b && (!maintenanceNotesRequired(b) ||
    typeof b.additionalNotes==='string' && b.additionalNotes.trim()),'الملاحظات مطلوبة في كل مرحلة تنقصها قراءة');
  for(const key of readingKeys.filter(k=>/Tds|CupSize|pumpPressure/.test(k)))
    if(!missing(b[key])) requireInput(amount(b[key]),'قراءة غير صالحة');
}
export function validateAttempt(d:any){
  const c=d?.costs;
  requireInput(c?.finalDecision,'القرار النهائي مطلوب');
  const operational=['cancelled','not_performed'].includes(c.finalDecision);
  const editableParts=operational?[]:d.parts??[];
  const entries=d.entries??[], installments=d.installments??[];
  requireInput([entries,installments,editableParts].every(Array.isArray),'تفاصيل غير صالحة');
  if(!operational){validateReading(d.preState); validateReading(d.postState)}
  if(c.refuseRemainder) requireInput(['needs_followup','partially_performed'].includes(c.finalDecision)&&c.closingNotes?.trim(),'سبب الرفض النهائي مطلوب');
  const discount=Number(c.discountPercentage??0);
  requireInput([c.transportFee??0,c.assemblyFee??0,discount].every(amount)&&discount<=100,'قيمة الأجور أو الخصم غير صالحة');
  if(discount) requireInput(positive(c.discountReasonId),'سبب الخصم مطلوب');
  if(operational) requireInput(!entries.length&&!installments.length&&!Number(c.transportFee)&&!Number(c.assemblyFee)&&!discount&&!c.directWorkshopRetrieval?.requested&&!c.coveredPeriodicTaskId,'لا يجوز اعتماد آثار مالية أو أعمال عند عدم التنفيذ');
  requireInput(!c.pay1Amount&&!c.pay2Amount&& !c.collectedAmount,'أدخل الدفعات من تفاصيل التحصيل');
  for(const e of entries) requireInput(e.method && amount(e.amountValue)&&Number(e.amountValue)>0&&['usd','syp'].includes(e.currency),'دفعة غير صالحة');
  requireInput((c.paymentType==='installment')===(installments.length>0),'يجب اعتماد جدول الأقساط مع النتيجة');
  for(const i of installments) requireInput(positive(i.amountSyp)&&/^\d{4}-\d{2}-\d{2}$/.test(i.dueDate),'قسط غير صالح');
  let pCost=0;
  for(const p of editableParts){
    requireInput(p.partNameSnapshot?.trim()&&positive(p.quantity)&&amount(p.unitPrice),'كمية أو سعر القطعة غير صالح');
    requireInput(['replaced','delivered_to_customer_stock','not_replaced_customer_refused','not_replaced_unavailable','not_replaced_technician_decision'].includes(p.executionStatus),'حالة القطعة غير صالحة');
    if(p.fromCustomerStock) requireInput(p.fromCustomerStock===true&&!p.sourceDeliveryId&&positive(p.sparePartId)&&p.executionStatus==='replaced'&&Number(p.unitPrice)===0,'يجب تركيب القطعة المأخوذة من مخزون الزبون دون احتساب ثمنها');
    if(p.sourceDeliveryId) requireInput(positive(p.sourceDeliveryId)&&p.executionStatus==='replaced'&&Number(p.unitPrice)===0,'يجب تركيب القطعة المسلمة سابقاً دون احتساب ثمنها');
    if(p.executionStatus==='replaced'){
      requireInput(['taken','left','none'].includes(p.oldPart),'حدد مصير القطعة القديمة');
      p.retrieved=p.oldPart==='taken';
      if(p.oldPart==='left') requireInput(positive(p.noRetrievalReasonId),'سبب عدم الاسترجاع مطلوب');
    }
    const delivered=p.executionStatus==='delivered_to_customer_stock';
    if(delivered) requireInput(positive(p.sparePartId),'مرجع القطعة المسلمة مطلوب');
    p.placementState=delivered?'customer_stock':'installed';
    if(delivered||p.executionStatus==='replaced'){
      requireInput(p.customerDecision==='approved','موافقة العميل مطلوبة');
      pCost+=Number(p.quantity)*Number(p.unitPrice);
    }
  }
  return {operational,editableParts,entries,installments,pCost};
}

/** How much of the handed-over part `p` (emergency_result_parts) later maintenance results in force mounted. */
export const DELIVERED_PART_USED_SQL = `LEFT JOIN LATERAL (
   SELECT sum((link->>'quantity')::numeric) qty FROM task_result_effects e
   JOIN visit_task_results v ON v.id=e.visit_task_result_id AND v.reverted_at IS NULL
   CROSS JOIN LATERAL jsonb_array_elements(e.payload->'detail'->'links') link
   WHERE link->>'source'=p.id::text AND e.id=(SELECT max(x.id) FROM task_result_effects x WHERE x.visit_task_result_id=v.id AND x.effect_type=e.effect_type)
 ) used ON true`;

// Source and consumption are proven by active journal links, including other devices.
export async function deliveryBalances(db:Pick<PoolClient,'query'>,taskId:number,lock:boolean){
 const {rows}=await db.query(`
 SELECT p.id,p.spare_part_id AS "sparePartId",p.part_name_snapshot AS "partNameSnapshot",
   p.part_code_snapshot AS "partCodeSnapshot",p.maintenance_type AS "maintenanceType",
   p.quantity-COALESCE(used.qty,0) AS remaining
 FROM open_tasks target
 JOIN installed_devices d ON d.id=target.device_id AND d.customer_id=target.client_id
 JOIN open_tasks origin ON origin.client_id=target.client_id AND origin.branch_id=target.branch_id
 JOIN emergency_result_parts p ON p.open_task_id=origin.id
 JOIN spare_parts s ON s.id=p.spare_part_id
 JOIN visit_task_results r ON r.visit_task_id=p.visit_task_id AND r.reverted_at IS NULL
 ${DELIVERED_PART_USED_SQL}
 WHERE target.id=$1 AND p.execution_status='delivered_to_customer_stock'
 AND (origin.device_id=d.id OR s.compatible_device_ids @> jsonb_build_array(d.device_model_id))
 AND EXISTS(SELECT 1 FROM task_result_effects e CROSS JOIN LATERAL jsonb_array_elements(e.payload->'detail'->'links') link
   WHERE e.visit_task_result_id=r.id AND e.payload->>'blocked' IS NULL AND link->>'id'=p.id::text)
 ORDER BY p.id ${lock?'FOR UPDATE OF p':''}`,[taskId]);
 return rows.filter(r=>Number(r.remaining)>0);
}
