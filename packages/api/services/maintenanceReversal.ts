import type {AuthContext} from '@golden-crm/shared';
import {visibleMaintenanceReference,type MaintenanceBlocker} from '../policies/maintenanceResultPolicy.js';
import type { PoolClient } from 'pg';
import { isDeepStrictEqual as same } from 'node:util';
import { captureMaintenanceState } from './maintenanceAttemptJournal.js';
import type { ResultRevertTarget } from './resultRevertChannel.js';

type Db=Pick<PoolClient,'query'>;
export class MaintenanceReversalError extends Error {
  constructor(message:string, private readonly refs:MaintenanceBlocker[] = []){super(message)}
  async publicResponse(db: Db, context: AuthContext) {
    const references: Array<MaintenanceBlocker & { taskType?: string }> = [];
    let error = this.message;
    for (const ref of this.refs) {
      const label = await visibleMaintenanceReference(db, context, ref);
      if (!label) continue;
      error += ' · ' + ({ visit: 'زيارة', task: 'مهمة', part: 'تركيب', installment: 'قسط', result: 'نتيجة' })[ref.kind] + label;
      if (ref.kind === 'task') {
        const { rows: [task] } = await db.query('SELECT task_type FROM open_tasks WHERE id = $1', [ref.id]);
        references.push({ ...ref, taskType: task?.task_type });
      } else {
        references.push(ref);
      }
    }
    return { error, message: this.message, references };
  }
  status=409;
  name='MaintenanceReversalError';
}
export const isMaintenance=(type:string)=>['emergency_maintenance','periodic_maintenance'].includes(type);
const stop=(msg:string):never=>{throw new MaintenanceReversalError(msg)};
const added=(old:any[],now:any[])=>now.filter(r=>!old.some(x=>Number(x.id)===Number(r.id)));

export async function inspectMaintenance(db:Db,id:number,resultId:number,lock:boolean,reverting:boolean){
 // READ COMMITTED takes the statement snapshot before waiting for a row lock.
 // Wait first, then read planning links, visits and dependencies in a new statement.
 if(lock) await db.query('SELECT id FROM open_tasks WHERE id=$1 FOR UPDATE',[id]);
 const {rows:[row]}=await db.query(`
 SELECT vt.id attempt,vt.task_type,r.final_decision,e.id effect,e.payload,s.snapshot,
   ot.status,ot.client_id,ot.device_id,ot.contract_id,ot.assigned_team_key,ot.assigned_for_date,
   EXISTS(SELECT 1 FROM contact_target_open_tasks ct WHERE ct.open_task_id=ot.id AND ct.link_status IN ('ready','queued')) linked,
   (SELECT planned.id FROM visit_tasks pending
      JOIN field_visits planned ON planned.id=pending.field_visit_id
      WHERE pending.source_open_task_id=ot.id AND pending.id<>vt.id
        AND pending.status='pending' AND planned.status='scheduled'
      ORDER BY planned.id LIMIT 1) scheduled_visit,
   (SELECT later.id FROM field_visits later LEFT JOIN visit_geo_logs lg ON lg.visit_id=later.id
     WHERE later.client_id=f.client_id AND later.id<>f.id AND later.status IN ('ended','completed','closed','in_progress')
     AND (COALESCE(lg.actual_end_time,lg.actual_start_time,later.completed_at) IS NULL
       OR COALESCE(g.actual_end_time,g.actual_start_time,f.completed_at) IS NULL
       OR COALESCE(lg.actual_end_time,lg.actual_start_time,later.completed_at)>=COALESCE(g.actual_end_time,g.actual_start_time,f.completed_at))
     LIMIT 1) later_visit,
   (SELECT other.id FROM visit_task_results other
     LEFT JOIN visit_tasks ov ON ov.id=other.visit_task_id
     JOIN open_tasks o ON o.id=COALESCE(other.open_task_id,ov.source_open_task_id)
     WHERE other.reverted_at IS NULL AND other.id<>r.id AND (other.created_at,other.id)>(r.created_at,r.id)
       AND (o.id=ot.id OR o.device_id=ot.device_id OR o.contract_id=ot.contract_id
         OR o.maintenance_installment_id IN (SELECT id FROM emergency_installments WHERE open_task_id=ot.id))
     LIMIT 1) dependency
 FROM visit_task_results r JOIN visit_tasks vt ON vt.id=r.visit_task_id
 JOIN field_visits f ON f.id=vt.field_visit_id
 LEFT JOIN visit_geo_logs g ON g.visit_id=f.id
 JOIN open_tasks ot ON ot.id=vt.source_open_task_id AND ot.client_id=f.client_id
 JOIN LATERAL (SELECT id,payload FROM task_result_effects WHERE visit_task_result_id=r.id AND effect_type=vt.task_type ORDER BY id DESC LIMIT 1) e ON true
 JOIN maintenance_attempt_snapshots s ON s.id=(e.payload->>'snapshotId')::bigint AND s.visit_task_id=vt.id AND s.open_task_id=ot.id AND s.trusted
 WHERE r.id=$1 AND ot.id=$2 AND r.reverted_at IS NULL AND vt.task_type=ot.task_type
 ${lock?'FOR UPDATE OF ot,vt,r':''}`,[resultId,id]);
 if(!row || !isMaintenance(row.task_type) || row.payload.blocked || row.payload.detail?.version!==1 ||
   Number(row.payload.openTaskId)!==id || Number(row.payload.visitTaskId)!==Number(row.attempt))
   stop('تعذر إثبات آثار محاولة الصيانة');
 const before=row.snapshot, {after,detail,created}=row.payload;
 if(!before?.task || !after?.task || after.task.id!=id || before.task.id!=id || detail.decision!==row.final_decision)
   stop('سجل المحاولة غير مكتمل');
 const issues:string[]=[];
 const refs:MaintenanceBlocker[]=[];
 function blocked(message:string,kind:MaintenanceBlocker['kind'],key:unknown){
   if(!issues.includes(message))issues.push(message);
   refs.push({kind,id:Number(key)});
 }
 if(detail.follow){
   if(row.status!=='needs_follow_up'||row.linked||row.assigned_team_key||row.assigned_for_date)
     issues.push('المهمة ليست في الانتظار بحاجة متابعة أو لا تزال مرتبطة بالتخطيط');
   if(row.scheduled_visit) blocked('لا يزال للمهمة موعد مجدول','visit',row.scheduled_visit);
   if(row.later_visit) blocked('توجد زيارة منفذة لاحقة للزبون','visit',row.later_visit);
 }
 if(row.dependency) blocked('نتيجة لاحقة مرتبطة','result',row.dependency);
 const ownParts=added(before.parts,after.parts);
 const due=added(before.installments,after.installments);
 // The money received inside this result. Collections of an installment belong to their own task.
 const ownPayments=added(before.paymentEntries,after.paymentEntries);
 if(reverting){
   if(detail.installmentIds&&!same(detail.installmentIds,due.map(i=>Number(i.id))))stop('تغيرت مراجع استحقاقات المحاولة');
   if(!same(detail.links.map((p:any)=>Number(p.id)),ownParts.map(p=>Number(p.id))))stop('تغيرت مراجع قطع المحاولة');
   for(const link of detail.links){
     if(link.source==null && link.stock!==true) continue;
     const part=ownParts.find(p=>Number(p.id)===Number(link.id));
     if(!part || part.execution_status!=='replaced' || Number(part.quantity)!==Number(link.quantity))
       stop('تعذر إثبات استخدام القطعة المسلمة');
     // Taken from the stock by catalog part: there is no single source row to prove.
     if(link.stock===true) continue;
     // A fully consumed delivery is still a valid source. Do not select by remaining balance.
     const source=await db.query(`SELECT p.id FROM emergency_result_parts p
       JOIN open_tasks origin ON origin.id=p.open_task_id
       JOIN visit_tasks vt ON vt.id=p.visit_task_id AND vt.source_open_task_id=origin.id
       JOIN visit_task_results r ON r.visit_task_id=vt.id AND r.reverted_at IS NULL
       JOIN LATERAL (SELECT payload FROM task_result_effects
         WHERE visit_task_result_id=r.id AND effect_type=vt.task_type ORDER BY id DESC LIMIT 1) e ON true
       WHERE p.id=$1 AND p.spare_part_id=$2 AND p.execution_status='delivered_to_customer_stock'
         AND origin.client_id=$3 AND origin.branch_id=$4 AND p.quantity>=$5
         AND e.payload->>'blocked' IS NULL
         AND EXISTS (SELECT 1 FROM jsonb_array_elements(e.payload->'detail'->'links') l
           WHERE l->>'id'=p.id::text AND (l->>'quantity')::numeric=p.quantity)
       ${lock?'FOR UPDATE OF p':''}`,[link.source,part.spare_part_id,row.client_id,after.task.branch_id,part.quantity]);
     if(source.rowCount!==1)stop('تعذر إثبات مصدر القطعة المسلمة');
   }
   const used=await db.query(`SELECT p.id,p.visit_task_id,p.quantity FROM task_result_effects e
     JOIN visit_task_results r ON r.id=e.visit_task_result_id AND r.reverted_at IS NULL
     CROSS JOIN LATERAL jsonb_array_elements(e.payload->'detail'->'links') link
     LEFT JOIN emergency_result_parts p ON p.id::text=link->>'id'
     WHERE link->>'source'=ANY($1::text[])`,[ownParts.map(p=>String(p.id))]);
   for(const p of used.rows) blocked('استُخدمت القطعة في سجل التركيب','part',p.id);
   for(const i of due){
     const {rows:[inst]}=await db.query(`SELECT i.paid_amount,i.remaining_balance,i.amount_syp,
       (SELECT string_agg(t.id::text,', ') FROM open_tasks t WHERE t.maintenance_installment_id=i.id) tasks,
       (SELECT bool_and(COALESCE(
          m.id IS NOT NULL AND m.source_id=i.open_task_id AND m.amount_syp=p.amount_syp
          AND x.installment_id=p.installment_id AND x.costs_id=p.costs_id AND x.amount_syp=p.amount_syp
          AND y.id IS NOT NULL AND y.source_id=m.source_id AND y.client_id=m.client_id
          AND y.amount_syp=m.amount_syp AND y.currency IS NOT DISTINCT FROM m.currency, false))
        FROM emergency_payment_entries p
        LEFT JOIN financial_movements m ON m.source_type='maintenance_installment_payment'
          AND m.source_ref_id=p.id AND m.kind='payment'
        LEFT JOIN emergency_payment_entries x ON x.reverses_entry_id=p.id
        LEFT JOIN financial_movements y ON y.reverses_id=m.id AND y.kind='refund'
          AND y.source_type=m.source_type AND y.source_ref_id=x.id
        WHERE p.installment_id=i.id AND p.reverses_entry_id IS NULL
          AND (p.amount_syp>0 OR m.id IS NOT NULL)) AS receipts_reversed
       FROM emergency_installments i WHERE i.id=$1 AND i.open_task_id=$2 ${lock?'FOR UPDATE OF i':''}`,[i.id,id]);
     if(!inst) blocked('تعذر إثبات القسط','installment',i.id);
     else {
       if(inst.tasks) for(const task of inst.tasks.split(','))
         blocked('القسط مرتبط بمهمة تسديد','task',task);
       if(inst.receipts_reversed===true)
          issues.push('سبق عكس قبض القسط، سجل الدفعة والعكس محفوظ ولا يجوز تكرار العكس');
       if(inst.receipts_reversed===false || Number(inst.paid_amount)>0 || Number(inst.remaining_balance)!==Number(inst.amount_syp))
          blocked('قبض على القسط، يلزم قرار المالية بشأن ارتباط الدفعة وأي فائض','installment',i.id);
     }
   }
   if(ownPayments.some(p=>Number(p.visit_task_result_id)!==resultId||p.installment_id!=null||p.reverses_entry_id!=null)
     ||ownPayments.reduce((s,p)=>s+Number(p.amount_syp),0)!==Number(detail.paid??0)) stop('تعذر إثبات دفعات المحاولة');
   if(created.workshopRetrievals.length||created.supersededPeriodicTaskIds.length||created.followUpTaskIds.length)
     issues.push('توجد عملية ورشة أو مهمة مرتبطة تحتاج معالجة مستقلة');
   if(!same(before.problems,after.problems)) issues.push('تغيّر سجل الأعطال ويحتاج معالجة مرتبطة');
 }
 if(reverting&&created.nextPeriodicTaskIds.length){
   const {rows:children}=await db.query(`SELECT id FROM open_tasks WHERE id=ANY($1::int[]) AND status='open'
     AND source_context_type='periodic_result' AND source_context_id=$2 AND assigned_team_key IS NULL
     AND NOT EXISTS(SELECT 1 FROM visit_tasks WHERE source_open_task_id=open_tasks.id)
     AND NOT EXISTS(SELECT 1 FROM contact_target_open_tasks WHERE open_task_id=open_tasks.id)`,[created.nextPeriodicTaskIds,id]);
   for(const task of created.nextPeriodicTaskIds) if(!children.some(c=>Number(c.id)===Number(task)))blocked('الصيانة الدورية التالية مرتبطة بإجراء','task',task);
 }
 if(issues.length) throw new MaintenanceReversalError(issues.join(' · '),refs);
 if(lock){
   // The task lock serializes wizard writes. Lock the existing projections before comparing their values.
   for(const [table,key] of [['device_technical_states','open_task_id'],['emergency_result_costs','open_task_id'],['emergency_result_parts','open_task_id'],['device_installed_parts','open_task_id'],['emergency_maintenance_actions','open_task_id'],['service_request_problems','open_task_id'],['open_task_periodic_payload','open_task_id']]){
     await db.query('SELECT 1 FROM '+table+' WHERE '+key+'=$1 FOR UPDATE',[id]);
   }
 }
 const now:any=await captureMaintenanceState(db,id,Number(row.attempt));
 for(const k of ['status','device_id','client_id','contract_id','em_pre_state_id','em_post_state_id','em_costs_id','em_action_id','expected_date','priority','last_waiting_status','cancellation_reason']){
   if(!same(after.task[k],now.task[k])) stop('تغيرت بيانات المهمة بعد اعتماد النتيجة');
 }
 for(const k of ['preState','postState','device','periodicPayload','action','costs','problems','parts','installedParts','visitTaskStatus',...(reverting?['paymentEntries','installments','movementIds']:[])]){
    if(!same(after[k],now[k])) stop('تغير أثر لاحق يمنع استعادة السجل ('+k+')');
 }
 return {before,after,detail,row,ownParts,due,ownPayments,created};
}

async function restore(db:Db,table:string,old:any,current:any,allowed?:string[]){
 if(!current || same(old,current)) return;
 const key=table==='open_task_periodic_payload'?'open_task_id':'id';
 if(!old) {
   await db.query('DELETE FROM '+table+' WHERE '+key+'=$1',[current[key]]);
   return;
 }
 if(old[key]!==current[key]) stop('تغير مرجع السجل');
 const cols=(await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema()
   AND table_name=$1 AND is_generated='NEVER' AND column_name<>'id'`,[table])).rows.map(r=>r.column_name)
   .filter(c=>(!allowed||allowed.includes(c))&&!same(old[c],current[c]));
 if(cols.length) await db.query(`UPDATE ${table} SET ${cols.map(c=>c+'=prior.'+c).join(',')}
   FROM jsonb_populate_record(NULL::${table},$1::jsonb) prior WHERE ${table}.${key}=$2`,[JSON.stringify(old),old[key]]);
}

export async function reverseMaintenance(db:PoolClient,id:number,target:ResultRevertTarget,reason:string,userId:number){
 const resultId=target.resultId;
 const {before,after,detail,row,ownParts,due,ownPayments,created}=await inspectMaintenance(db,id,resultId,true,true);
 if(Number(row.attempt)!==target.visitTaskId) stop('المحاولة غير متطابقة');
 const movementIds=after.movementIds.filter((m:number)=>!before.movementIds.includes(m));
 const {rows:moves}=await db.query(`SELECT * FROM financial_movements WHERE id=ANY($1::bigint[]) FOR UPDATE`,[movementIds]);
 const ofAttempt=(m:any)=>m.source_type===row.task_type&&Number(m.source_ref_id)===Number(detail.chargeRef);
 const sumOf=(kind:string)=>moves.filter(m=>m.kind===kind).reduce((s,m)=>s+Number(m.amount_syp),0);
 if(moves.length!==movementIds.length || moves.some(m=>Number(m.source_id)!==id||
    !(m.kind==='payment'&&ofAttempt(m)
      || m.kind==='charge'&&(ofAttempt(m)
        || m.source_type==='maintenance_installment'&&due.some(i=>Number(i.id)===Number(m.source_ref_id)))))
    ||sumOf('charge')!==Number(detail.total)||sumOf('payment')!==Number(detail.paid??0)) stop('تعذر إثبات ملكية الاستحقاقات');
 const {rows:[op]}=await db.query(`INSERT INTO task_result_effects(visit_task_result_id,effect_type,payload)
 VALUES($1,'maintenance_reversal',$2::jsonb) RETURNING id`,[resultId,JSON.stringify({applicationEffectId:row.effect,userId,reason,movementIds,reversedPaid:Number(detail.paid??0)})]);
 const operationId=Number(op.id);
 await db.query("SELECT set_config('app.change_context','result_revert',true),set_config('app.reference_id',$1,true),set_config('app.change_reason',$2,true)",[String(operationId),reason]);
 for(const task of created.nextPeriodicTaskIds){
   const child=await db.query(`UPDATE open_tasks SET status='cancelled',cancellation_reason=$2 WHERE id=$1 AND status='open' AND source_context_type='periodic_result' AND source_context_id=$3
     AND assigned_team_key IS NULL AND NOT EXISTS(SELECT 1 FROM visit_tasks WHERE source_open_task_id=$1)
     AND NOT EXISTS(SELECT 1 FROM contact_target_open_tasks WHERE open_task_id=$1)`,[task,reason,id]);
   if(!child.rowCount) throw new MaintenanceReversalError('الصيانة الدورية التالية مرتبطة بإجراء',[{kind:'task',id:Number(task)}]);
   await db.query("INSERT INTO task_activity_log(task_id,event_type,performed_by,old_value,new_value,reason,reference_id,context,created_at) VALUES($1,'status_change',$2,'open','cancelled',$3,$4,'result_revert',now())",[task,userId,reason,operationId]);
 }
 for(const m of moves){
    const reversed=await db.query(`INSERT INTO financial_movements(client_id,occurred_at,kind,amount_syp,currency,source_type,source_id,source_ref_id,
      contract_id,description,occurred_branch_id,recorded_by,reverses_id)
      SELECT client_id,now(),$4,amount_syp,currency,source_type,source_id,NULL,contract_id,$2,occurred_branch_id,$3,id
      FROM financial_movements WHERE id=$1 AND NOT EXISTS(SELECT 1 FROM financial_movements WHERE reverses_id=$1)`,
      [m.id,(m.kind==='payment'?'عكس دفعة صيانة · ':'عكس استحقاق صيانة · ')+reason,userId,m.kind==='payment'?'refund':'discount']);
    if(!reversed.rowCount) stop('سبق عكس الحركة المالية');
 }
 // The receipt entries stay; each one gets an opposite entry (same shape as a reversed collection).
 for(const p of ownPayments){
   const {id:entryId,created_at:_createdAt,...entry}=p;
   const mirror:Record<string,unknown>={...entry,entry_type:'refund',reverses_entry_id:entryId,notes:'عكس دفعة صيانة — السبب: '+reason};
   const cols=Object.keys(mirror);
   await db.query('INSERT INTO emergency_payment_entries('+cols.join(',')+') SELECT '+cols.map(c=>'r.'+c).join(',')
     +' FROM jsonb_populate_record(NULL::emergency_payment_entries,$1::jsonb) r',[JSON.stringify(mirror)]);
 }
 for(const i of due) await db.query('DELETE FROM emergency_installments WHERE id=$1 AND open_task_id=$2',[i.id,id]);
 for(const [table,rows] of [['device_installed_parts',added(before.installedParts,after.installedParts)],['emergency_result_parts',ownParts]] as const){
   for(const p of rows){
     if(Number(p.visit_task_id)!==Number(row.attempt)) stop('مرجع تركيب غير مثبت');
     await db.query('DELETE FROM '+table+' WHERE id=$1 AND visit_task_id=$2',[p.id,row.attempt]);
   }
 }
 for(const key of ['preState','postState']){
   if(after[key]&&after[key].id!==before[key]?.id){
     const voided=await db.query('UPDATE device_technical_states SET voided_at=NOW(),voided_by=$2,void_operation_id=$3 WHERE id=$1 AND open_task_id=$4 AND voided_at IS NULL',[after[key].id,userId,operationId,id]);
     if(!voided.rowCount) stop('تعذر إثبات القراءة');
   }
 }
 // The payment entries hang on the invoice row (ON DELETE CASCADE): when this attempt created it, empty it instead of deleting it.
 const keepInvoice=!before.costs&&ownPayments.length>0;
 await restore(db,'open_task_periodic_payload',before.periodicPayload,after.periodicPayload,['commitment_status','commitment_visit_date','commitment_grace_days','commitment_source','commitment_classified_at']);
 await restore(db,'open_tasks',before.task,after.task,['status','expected_date','priority','last_waiting_status','cancellation_reason','em_pre_state_id','em_post_state_id','em_action_id',...(keepInvoice?[]:['em_costs_id'])]);
 if(keepInvoice) await restore(db,'emergency_result_costs',{...Object.fromEntries(Object.keys(after.costs).map(k=>[k,null])),
   id:after.costs.id,open_task_id:id,final_decision:'needs_followup',created_at:after.costs.created_at,recorded_by:after.costs.recorded_by,
   labor_cost:0,parts_cost:0,total_cost:0,collected_amount:0,transport_fee:0,assembly_fee:0,discount_percentage:0,
   has_first_payment:false,installments_confirmed:false,updated_at:after.costs.updated_at},after.costs);
 else await restore(db,'emergency_result_costs',before.costs,after.costs);
 await restore(db,'emergency_maintenance_actions',before.action,after.action);
 await db.query('UPDATE visit_tasks SET status=$2,updated_at=now() WHERE id=$1',[row.attempt,before.visitTaskStatus]);
 await db.query(`INSERT INTO task_activity_log(task_id,event_type,performed_by,old_value,new_value,reason,reference_id,context,created_at)
 VALUES($1,'result_reverted',$2,$3,$4,$5,$6,'result_revert',now())`,[id,userId,row.final_decision,before.task.status,reason,operationId]);
 await db.query('UPDATE visit_task_results SET reverted_at=clock_timestamp(),reverted_by=$2,revert_reason=$3,revert_operation_id=$4 WHERE id=$1',[resultId,userId,reason,operationId]);
 return {visitTaskResultId:resultId,openTaskStatus:before.task.status,operationId};
}
