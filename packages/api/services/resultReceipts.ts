import type { PoolClient } from 'pg';
import { taskTypeLabel } from '@golden-crm/shared';
import { describeTeamSnapshots } from './teamDisplay.js';

type Db = Pick<PoolClient, 'query'>;
type Row = Record<string, any>;
type ReceiptLine = {name:string; quantity:number; action:'تسليم'|'تركيب'|'تركيب من مخزون الزبون'; amount:number|null; code?:string|null};
type ReceiptPayment = {amount:number; method:string|null; currency:string|null; originalAmount:number|null; exchangeRate:number|null};
type ReceiptInstallment = {number:number|null; dueDate:string|null; amount:number; sourceKind?:string; sourceId?:number|null};
/** A USD-linked installment is owed in USD: SYP cash and the SYP balance do not subtract. */
type ReceiptUsd = {before:number; settled:number; remaining:number; dayRate:number; dueTodaySyp:number|null};
type ReceiptFinancial = {usd?:ReceiptUsd|null; parts:number|null; transport:number|null; assembly:number|null; discount:number|null; due:number|null; paid:number; remaining:number|null; remainingBefore?:number|null; installmentRef?:string|null};
type ReceiptBody = {parts:ReceiptLine[];payments:ReceiptPayment[];installments:ReceiptInstallment[];financial:ReceiptFinancial|null};
export interface ReceiptContent extends ReceiptBody {
  title:string; customer:string|null; contract:string|null; device:string|null; branch:string|null; taskLabel:string|null;
  taskId:number|null; visitId:number|null; resultId:number|null; executedTeam:string|null; recordedBy:string|null;
  closingEmployee:string|null; date:string; originReceiptNumber?:string|null; deviceSerialNumbers?:string[];
}
const money=(x:unknown):number=>{const n=typeof x==='number'||typeof x==='string'?Number(x):0;return Number.isFinite(n)&&n>=0?Math.round(n*100)/100:0};
const positiveId=(x:unknown)=>Number.isSafeInteger(Number(x))&&Number(x)>0?Number(x):null;
const idList=(x:unknown)=>Array.isArray(x)?[...new Set(x.map(positiveId).filter((v):v is number=>v!==null))]:[];
const str=(x:unknown)=>typeof x==='string'&&x.trim()?x.trim():null;
const rows=(x:unknown):Row[]=>Array.isArray(x)?x.filter(y=>y&&typeof y==='object'):[];
const sum=(xs:number[])=>Math.round(xs.reduce((a,b)=>a+b,0)*100)/100;
const date=(x:unknown)=>x instanceof Date?x.toISOString():str(x);
const remaining=(due:number,paid:number)=>Math.max(0,Math.round((due-paid)*100)/100);
const empty=():ReceiptBody=>({parts:[],payments:[],installments:[],financial:null});
function payment(p:Row):ReceiptPayment{
 return {amount:money(p.collected_syp??p.amount_syp),method:str(p.method),currency:str(p.currency),
 originalAmount:p.amount_value==null?null:money(p.amount_value),exchangeRate:p.exchange_rate==null?null:money(p.exchange_rate)};
}
function installment(i:Row,sourceKind?:string):ReceiptInstallment{
 return {number:positiveId(i.installment_number),dueDate:date(i.due_date),amount:money(i.amount_syp),sourceKind,sourceId:positiveId(i.id)};
}
/** Cumulative task journal: include only this exact attempt's effects. */
export function projectMaintenance(payload:Row,visitTaskId:number,resultId:number):ReceiptBody{
 const detail=payload.detail??{},after=payload.after??{};
 const links=new Map(rows(detail.links).map(x=>[Number(x.id),x.stock===true||positiveId(x.source)!=null]));
 const parts:ReceiptLine[]=rows(after.parts).filter(p=>Number(p.visit_task_id)===visitTaskId&&
 ['replaced','delivered_to_customer_stock'].includes(p.execution_status)).map(p=>{
 const wasDelivered=links.get(Number(p.id))===true;
 return {name:str(p.part_name_snapshot)??'قطعة غيار',code:str(p.part_code_snapshot),quantity:money(p.quantity),
 action:p.execution_status==='delivered_to_customer_stock'?'تسليم':wasDelivered?'تركيب من مخزون الزبون':'تركيب',
 amount:wasDelivered?0:money(p.line_total)};
 });
 const payments=rows(after.paymentEntries).filter(p=>Number(p.visit_task_result_id)===resultId&&p.reverses_entry_id==null).map(payment).filter(p=>p.amount>0);
 const installmentKeys=new Set(idList(detail.installmentIds));
 const installments=rows(after.installments).filter(i=>installmentKeys.has(Number(i.id))&&i.confirmed===true).map(i=>installment(i,'maintenance'));
 const due=money(detail.total),paid=money(detail.paid);
 return {parts,payments,installments,financial:due||paid||installments.length?{parts:money(detail.parts),transport:money(detail.transport),assembly:money(detail.assembly),discount:money(detail.discount),due,paid,remaining:remaining(due,paid)}:null};
}
export function projectInstallation(side:Row):ReceiptBody{
 if(side.outcome!=='installed_successfully')return empty();
 const source=side.installation_payment??{};
 const parts:ReceiptLine[]=rows(side.installation_parts).filter(p=>!(p.source==='customer_stock'&&p.placement_state==='customer_stock')).map(p=>({
 name:str(p.part_name)??'قطعة غيار',code:str(p.part_code),quantity:money(p.quantity),
 action:p.placement_state==='customer_stock'?'تسليم':p.source==='customer_stock'?'تركيب من مخزون الزبون':'تركيب',
 amount:p.source==='customer_stock'?0:money(p.unit_price)*money(p.quantity)}));
 const payments=rows(source.payment_entries).map(payment).filter(p=>p.amount>0);
 const due=money(source.total_parts_amount),paid=money(source.total_paid_syp);
 return {parts,payments,installments:[],financial:due||paid?{parts:due,transport:null,assembly:null,discount:null,due,paid,remaining:remaining(due,paid)}:null};
}
export const installmentLabel=(number:unknown)=>{const n=positiveId(number);return n?'القسط رقم '+n:null};
function usdSettlement(side:Row,paymentRows:Row[]):ReceiptUsd|null{
 // The ledger stores USD at six decimal places. Sum at that precision,
 // not rounded cents per payment (two 0.335 USD payments settle 0.67 USD).
 const micros=(x:unknown)=>{const n=Number(x);return Number.isFinite(n)&&n>=0?Math.round(n*1e6):0};
 const beforeMicros=micros(side.remaining_usd_before),dayRate=money(side.day_rate);
 if(!beforeMicros||!dayRate)return null;
 const settledMicros=paymentRows.reduce((total,p)=>total+micros(p.usd_settled),0);
 return {before:beforeMicros/1e6,settled:settledMicros/1e6,remaining:money(side.remaining_after_syp)===0?0:Math.max(0,beforeMicros-settledMicros)/1e6,dayRate,
 dueTodaySyp:side.due_today_syp==null?null:money(side.due_today_syp)};
}
export function projectCollection(side:Row,paymentRows:Row[],installmentNo:unknown=null):ReceiptBody{
 // USD-linked: amount_syp may be credited value; collected_syp is actual cash.
 const payments=paymentRows.map(payment).filter(p=>p.amount>0),paid=sum(payments.map(p=>p.amount));
 return {parts:[],payments,installments:[],financial:paid>0?{parts:null,transport:null,assembly:null,discount:null,
 due:money(side.amount_before_syp),paid,remaining:money(side.remaining_after_syp),remainingBefore:money(side.amount_before_syp),installmentRef:installmentLabel(installmentNo),usd:usdSettlement(side,paymentRows)}:null};
}
export function shouldIssue(content:Pick<ReceiptContent,'parts'|'financial'>):boolean{
 return content.parts.some(p=>p.quantity>0)||!!content.financial&&(content.financial.paid>0||(content.financial.due??0)>0);
}
async function employeeName(db:Db,id:unknown){const key=positiveId(id);if(!key)return null;return str((await db.query('SELECT name FROM employees WHERE id=$1',[key])).rows[0]?.name)}
async function executionTeam(db:Db,snapshot:unknown){
 if(!snapshot||typeof snapshot!=='object')return null;
 const [view]=await describeTeamSnapshots([snapshot],db);
 const leadName=str(view?.lead?.name);
 const lead=leadName&& !leadName.startsWith('#')?leadName:null;
 const names=(view?.slots??[]).filter(slot=>slot.slotFunction!=='caller').flatMap(slot=>slot.members.map(m=>str(m.name))).filter((x):x is string=>x!==null&&!x.startsWith('#'));
 if(!lead&&!names.length)return null;
 const uniq=[...new Set(names)];
 return [view?.typeName??'فريق',lead??uniq[0],...uniq.filter(x=>x!==(lead??uniq[0]))].filter(Boolean).join(' - ');
}
async function loadMeta(db:Db,id:number){
 return (await db.query(`SELECT r.id,r.open_task_id,r.visit_task_id,r.execution_channel,r.closed_at,r.created_at,r.reverted_at,
 t.task_type,t.client_id,t.contract_id,t.device_id,COALESCE(fv.branch_id,t.branch_id) branch_id,fv.id visit_id,
 COALESCE(fv.reassigned_team_snapshot,fv.team_snapshot) team_snapshot,c.name customer,b.name branch,ct.contract_number contract,
 COALESCE(d.device_model_name,m.name_ar,m.name) device,d.serial_number device_serial,u.name recorder
 FROM visit_task_results r JOIN open_tasks t ON t.id=r.open_task_id
 LEFT JOIN visit_tasks vt ON vt.id=r.visit_task_id LEFT JOIN field_visits fv ON fv.id=vt.field_visit_id
 LEFT JOIN clients c ON c.id=t.client_id LEFT JOIN branches b ON b.id=COALESCE(fv.branch_id,t.branch_id)
 LEFT JOIN contracts ct ON ct.id=t.contract_id LEFT JOIN installed_devices d ON d.id=t.device_id
 LEFT JOIN device_models m ON m.id=d.device_model_id LEFT JOIN hr_users u ON u.id=r.closed_by
 WHERE r.id=$1 AND r.created_at>=result_receipts_since() AND r.closed_at IS NOT NULL AND r.reverted_at IS NULL
 FOR UPDATE OF r`,[id])).rows[0] as Row|undefined;
}
async function effect(db:Db,id:number){
 return (await db.query(`SELECT effect_type,payload FROM task_result_effects WHERE visit_task_result_id=$1 AND effect_type IN
 ('emergency_maintenance','periodic_maintenance','device_delivery','device_installation','device_return','gift_delivery','golden_warranty_offer','golden_warranty_card_delivery','installment_collection')
 ORDER BY id DESC LIMIT 1`,[id])).rows[0] as Row|undefined;
}
const INSTALLMENT_TABLES:Record<string,string>={contract:'contract_installments',maintenance:'emergency_installments',warranty:'device_warranty_installments'};
async function installmentNumber(db:Db,kind:unknown,id:unknown):Promise<number|null>{
 const key=positiveId(id),table=INSTALLMENT_TABLES[String(kind)];if(!key||!table)return null;
 return positiveId((await db.query('SELECT installment_number FROM '+table+' WHERE id=$1',[key])).rows[0]?.installment_number);
}
async function sourceReceiptNumber(db:Db,kind:unknown,id:unknown,branch:number):Promise<string|null>{
 const key=positiveId(id);if(!key||!['maintenance','warranty'].includes(String(kind)))return null;
 const {rows:[r]}=await db.query(`SELECT receipt_number FROM result_receipts WHERE branch_id=$1 AND voided_at IS NULL
  AND snapshot->'installments' @> $2::jsonb ORDER BY id DESC LIMIT 1`,[branch,JSON.stringify([{sourceKind:kind,sourceId:key}])]);
 return str(r?.receipt_number);
}
const serialNumbers=(values:unknown[]):string[]=>[...new Set(values.map(str).filter((value):value is string=>value!==null))];
async function warrantySerialNumbers(db:Db,ids:number[]):Promise<string[]>{
 if(!ids.length)return [];
 const {rows:items}=await db.query('SELECT d.serial_number FROM device_warranties w JOIN installed_devices d ON d.id=w.device_id WHERE w.id=ANY($1::int[]) ORDER BY w.id',[ids]);
 return serialNumbers(items.map(x=>x.serial_number));
}
async function collectionSerialNumbers(db:Db,kind:unknown,id:unknown):Promise<string[]>{
 const key=positiveId(id);if(!key)return [];
 const sql=kind==='maintenance'
   ? 'SELECT d.serial_number FROM emergency_installments i JOIN emergency_result_costs c ON c.id=i.costs_id JOIN open_tasks t ON t.id=c.open_task_id JOIN installed_devices d ON d.id=t.device_id WHERE i.id=$1'
   : kind==='warranty'
   ? 'SELECT d.serial_number FROM device_warranty_installments i JOIN device_warranties w ON w.id=i.warranty_id JOIN installed_devices d ON d.id=w.device_id WHERE i.id=$1'
   : kind==='contract'
   ? 'SELECT d.serial_number FROM contract_installments i JOIN installed_devices d ON d.contract_id=i.contract_id WHERE i.id=$1 ORDER BY d.id'
   : null;
 if(!sql)return [];
 return serialNumbers((await db.query(sql,[key])).rows.map(x=>x.serial_number));
}
async function buildResultContent(db:Db,m:Row,j:Row):Promise<ReceiptContent>{
 const p=j.payload??{};let body=empty();let closer:unknown=null;let originReceiptNumber:string|null=null;let deviceSerialNumbers=serialNumbers([m.device_serial]);
 switch(j.effect_type){
 case 'emergency_maintenance':case 'periodic_maintenance':
  body=projectMaintenance(p,Number(m.visit_task_id),Number(m.id));closer=p.after?.costs?.closing_employee_id;break;
 case 'device_installation':{
  const side=(await db.query('SELECT outcome,installation_parts,installation_payment FROM visit_task_device_installation_results WHERE visit_task_result_id=$1',[m.id])).rows[0];
  if(side)body=projectInstallation(side);break;
 }
 case 'device_delivery':{
  const side=(await db.query('SELECT outcome,serial_number FROM visit_task_device_delivery_results WHERE visit_task_result_id=$1',[m.id])).rows[0];
  if(side?.outcome==='delivered_successfully'){deviceSerialNumbers=serialNumbers([str(side.serial_number)??m.device_serial]);body.parts=[{name:str(m.device)??'جهاز',code:str(side.serial_number),quantity:1,action:'تسليم',amount:null}];}break;
 }
 case 'device_return':{
  const side=(await db.query('SELECT final_decision AS outcome FROM visit_task_device_return_results WHERE visit_task_result_id=$1',[m.id])).rows[0];
  if(side?.outcome==='returned_successfully')body.parts=[{name:str(m.device)??'جهاز',quantity:1,action:'تسليم',amount:null}];break;
 }
 case 'gift_delivery':{
  const keys=idList(rows(p.giftRecords).filter(x=>x.after==='delivered'||x.after==='delivered_manually').map(x=>x.id));
  if(keys.length){const {rows:items}=await db.query(`SELECT g.approved_quantity,gd.name FROM gift_records g
  JOIN gift_definitions gd ON gd.id=g.gift_definition_id WHERE g.id=ANY($1::int[]) ORDER BY g.id`,[keys]);
  body.parts=items.map(x=>({name:str(x.name)??'هدية',quantity:money(x.approved_quantity),action:'تسليم',amount:0}));}break;
 }
 case 'golden_warranty_card_delivery':{
  const delivered=rows(p.cards).filter(x=>x.before?.linkStatus!=='delivered'&&x.after?.linkStatus==='delivered');
  deviceSerialNumbers=serialNumbers([...deviceSerialNumbers,...await warrantySerialNumbers(db,idList(delivered.map(x=>x.warrantyId)))]);
  body.parts=delivered.map(x=>({name:'بطاقة الكفالة الذهبية',code:String(x.warrantyId),quantity:1,action:'تسليم',amount:0}));break;
 } case 'golden_warranty_offer':{
  const warranties=rows(p.warranties);deviceSerialNumbers=serialNumbers([...deviceSerialNumbers,...await warrantySerialNumbers(db,idList(warranties.map(w=>w.warrantyId)))]);const movementKeys=idList(warranties.flatMap(w=>rows(w.movements).map(x=>x.id))),
   installmentKeys=idList(warranties.flatMap(w=>idList(w.installmentIds))),paymentKeys=idList(warranties.flatMap(w=>idList(w.paymentIds)));
  const movements=movementKeys.length?(await db.query('SELECT kind,amount_syp FROM financial_movements WHERE id=ANY($1::int[])',[movementKeys])).rows:[];
  body.installments=installmentKeys.length?(await db.query('SELECT id,installment_number,due_date,amount_syp FROM device_warranty_installments WHERE id=ANY($1::int[]) ORDER BY id',[installmentKeys])).rows.map(i=>installment(i,'warranty')):[];
  body.payments=paymentKeys.length?(await db.query("SELECT * FROM device_warranty_payments WHERE id=ANY($1::int[]) AND entry_type='collection' ORDER BY id",[paymentKeys])).rows.map(payment):[];
  const due=sum(movements.filter(x=>x.kind==='charge').map(x=>money(x.amount_syp))),paid=sum(body.payments.map(x=>x.amount));
  if(due||paid)body.financial={parts:null,transport:null,assembly:null,discount:null,due,paid,remaining:remaining(due,paid)};break;
 }
 case 'installment_collection':{
  const side=(await db.query('SELECT * FROM visit_task_installment_collection_results WHERE visit_task_result_id=$1',[m.id])).rows[0],keys=idList(rows(p.payments).map(x=>x.entryId));
  const table=p.installment?.kind==='maintenance'?'emergency_payment_entries':p.installment?.kind==='warranty'?'device_warranty_payments':p.installment?.kind==='contract'?'contract_payment_entries':null;
  const paymentRows=table&&keys.length?(await db.query('SELECT * FROM '+table+' WHERE id=ANY($1::int[]) ORDER BY id',[keys])).rows:[];
    if(side){
    body=projectCollection(side,paymentRows,await installmentNumber(db,p.installment?.kind,p.installment?.id));if(!deviceSerialNumbers.length&&shouldIssue(body))deviceSerialNumbers=await collectionSerialNumbers(db,p.installment?.kind,p.installment?.id);
    originReceiptNumber=await sourceReceiptNumber(db, p.installment?.kind, p.installment?.id, Number(m.branch_id));
  }break;
 }
 }
 return {title:j.effect_type==='installment_collection'&&m.execution_channel==='office'?'وصل قبض مكتبي':'وصل نتيجة مهمة',
 customer:str(m.customer),contract:str(m.contract),device:str(m.device),branch:str(m.branch),taskLabel:taskTypeLabel(String(m.task_type)),
 taskId:positiveId(m.open_task_id),visitId:positiveId(m.visit_id),resultId:positiveId(m.id),date:date(m.closed_at)??'',
 executedTeam:m.execution_channel==='field_visit'?await executionTeam(db,m.team_snapshot):null,recordedBy:str(m.recorder),closingEmployee:await employeeName(db,closer),originReceiptNumber,deviceSerialNumbers,...body};
}
/** Called within the existing result transaction after journaling. Receipt
 * creation does not change domain writes. A replay returns the same ID. */
export async function issueTaskResultReceipt(db:Db,resultId:number):Promise<number|null>{
 const m=await loadMeta(db,resultId);if(!m)return null;
 const existing=(await db.query('SELECT id FROM result_receipts WHERE visit_task_result_id=$1 AND voided_at IS NULL',[resultId])).rows[0];
 if(existing)return Number(existing.id);
 const j=await effect(db,resultId);if(!j)return null;
 const content=await buildResultContent(db,m,j);if(!shouldIssue(content))return null;
 const previous=(await db.query(`SELECT rr.id FROM result_receipts rr JOIN visit_task_results r ON r.id=rr.visit_task_result_id
 WHERE rr.open_task_id=$1 AND rr.voided_at IS NOT NULL
 AND ((r.visit_task_id=$2) OR ($2::bigint IS NULL AND r.execution_channel='office' AND r.visit_task_id IS NULL))
 AND NOT EXISTS(SELECT 1 FROM result_receipts n WHERE n.replaces_receipt_id=rr.id)
 ORDER BY rr.id DESC LIMIT 1`,[m.open_task_id,m.visit_task_id])).rows[0];
 const {rows:inserted}=await db.query(`INSERT INTO result_receipts(visit_task_result_id,open_task_id,branch_id,client_id,snapshot,replaces_receipt_id)
 VALUES($1,$2,$3,$4,$5::jsonb,$6) ON CONFLICT(visit_task_result_id) WHERE visit_task_result_id IS NOT NULL AND voided_at IS NULL DO NOTHING RETURNING id`,
 [resultId,m.open_task_id,m.branch_id,m.client_id,JSON.stringify(content),previous?.id??null]);
 return inserted[0]?Number(inserted[0].id):null;
}
/** Only explicit direct office-payment endpoints invoke this function; not
 * the generic ledger writer, which also handles task results/backfills. */
export async function issueOfficeMovementReceipt(db:Db,movementId:number|null,paymentMethod?:unknown):Promise<number|null>{
 if(!movementId)return null;
 const existing=(await db.query('SELECT id FROM result_receipts WHERE office_movement_id=$1',[movementId])).rows[0];
 if(existing)return Number(existing.id);
 const {rows:[m]}=await db.query(`SELECT f.*,c.name customer,b.name branch,u.name recorder,ct.contract_number contract FROM financial_movements f
 LEFT JOIN clients c ON c.id=f.client_id LEFT JOIN branches b ON b.id=f.occurred_branch_id
 LEFT JOIN hr_users u ON u.id=f.recorded_by LEFT JOIN contracts ct ON ct.id=f.contract_id
 WHERE f.id=$1 AND f.kind='payment' AND f.reverses_id IS NULL AND f.source_type IN ('golden_warranty_payment','service_agreement_payment') AND f.created_at>=result_receipts_since()`,[movementId]);
 if(!m||!m.occurred_branch_id||!(money(m.amount_syp)>0))return null;
 let officeBefore:number|null=null, officeAfter:number|null=null, originReceiptNumber:string|null=null, installmentRef:string|null=null;let deviceSerialNumbers:string[]=[];
 if(m.source_type==='golden_warranty_payment'){
   deviceSerialNumbers=await warrantySerialNumbers(db,idList([m.source_id]));
   const {rows:[pay]}=await db.query(`SELECT p.installment_id,i.installment_number,i.remaining_balance,i.amount_syp,i.paid_amount
     FROM device_warranty_payments p LEFT JOIN device_warranty_installments i ON i.id=p.installment_id
     WHERE p.id=$1`, [m.source_ref_id]);
   if(pay?.installment_id!=null){
     officeAfter=money(pay.remaining_balance);
     officeBefore=remaining(money(pay.amount_syp),Math.max(0,money(pay.paid_amount)-money(m.amount_syp)));
     installmentRef=installmentLabel(pay.installment_number);
     originReceiptNumber=await sourceReceiptNumber(db,'warranty',pay.installment_id,Number(m.occurred_branch_id));
   }else{
     const {rows:[w]}=await db.query(`SELECT w.total_value,COALESCE(sum(CASE WHEN p.entry_type='refund' THEN -p.amount_syp ELSE p.amount_syp END),0) paid
       FROM device_warranties w LEFT JOIN device_warranty_payments p ON p.warranty_id=w.id AND p.id<=$2 WHERE w.id=$1 GROUP BY w.id`, [m.source_id,m.source_ref_id]);
     if(w&&w.total_value!=null){officeAfter=remaining(money(w.total_value),money(w.paid));officeBefore=remaining(money(w.total_value),Math.max(0,money(w.paid)-money(m.amount_syp)));}
   }
 }else if(m.source_type==='service_agreement_payment'){
   const {rows:[device]}=await db.query(`SELECT COALESCE(NULLIF(BTRIM(d.serial_number), ''), a.external_device_serial) serial_number FROM service_agreements a LEFT JOIN installed_devices d ON d.id=a.installed_device_id WHERE a.id=$1`,[m.source_id]);
   deviceSerialNumbers=serialNumbers([device?.serial_number]);
   const {rows:[a]}=await db.query(`SELECT a.fee_syp,COALESCE(sum(CASE WHEN p.entry_type='refund' THEN -p.amount_syp ELSE p.amount_syp END),0) paid
     FROM service_agreements a LEFT JOIN service_agreement_payments p ON p.agreement_id=a.id AND p.id<=$2 WHERE a.id=$1 GROUP BY a.id`, [m.source_id,m.source_ref_id]);
   if(a&&a.fee_syp!=null){officeAfter=remaining(money(a.fee_syp),money(a.paid));officeBefore=remaining(money(a.fee_syp),Math.max(0,money(a.paid)-money(m.amount_syp)));}
 }

 const content:ReceiptContent={title:'وصل قبض مكتبي',customer:str(m.customer),contract:str(m.contract),device:null,
 branch:str(m.branch),taskLabel:str(m.description),taskId:null,visitId:null,resultId:null,executedTeam:null,
 recordedBy:str(m.recorder),closingEmployee:null,originReceiptNumber,deviceSerialNumbers,date:date(m.occurred_at)??'',...empty(),
 payments:[{amount:money(m.amount_syp),method:str(paymentMethod),currency:str(m.currency),originalAmount:m.amount_original==null?null:money(m.amount_original),exchangeRate:m.exchange_rate==null?null:money(m.exchange_rate)}],
 financial:{parts:null,transport:null,assembly:null,discount:null,due:officeBefore,paid:money(m.amount_syp),remaining:officeAfter,remainingBefore:officeBefore,installmentRef}};
 const {rows:inserted}=await db.query(`INSERT INTO result_receipts(office_movement_id,branch_id,client_id,snapshot)
 VALUES($1,$2,$3,$4::jsonb) ON CONFLICT(office_movement_id) WHERE office_movement_id IS NOT NULL DO NOTHING RETURNING id`,
 [movementId,m.occurred_branch_id,m.client_id,JSON.stringify(content)]);
 return inserted[0]?Number(inserted[0].id):null;
}
/** Payments taken at signing or while the agreement was a draft reach the ledger
 * only on activation: each one gets its own receipt then. */
const OFFICE_PAYMENT_TABLES={service_agreement_payment:'service_agreement_payments',golden_warranty_payment:'device_warranty_payments'} as const;
export async function issueActivationPaymentReceipts(db:Db,sourceType:keyof typeof OFFICE_PAYMENT_TABLES,sourceId:number):Promise<number[]>{
 const {rows:movements}=await db.query(`SELECT f.id,p.method FROM financial_movements f JOIN ${OFFICE_PAYMENT_TABLES[sourceType]} p ON p.id=f.source_ref_id
 WHERE f.source_type=$1 AND f.source_id=$2 AND f.kind='payment' AND f.reverses_id IS NULL ORDER BY p.id`,[sourceType,sourceId]);
 const issued:number[]=[];
 for(const m of movements){const id=await issueOfficeMovementReceipt(db,Number(m.id),m.method);if(id)issued.push(id);}
 return issued;
}
