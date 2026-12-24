// Local browser regression. All API traffic is answered with synthetic fixtures.
const fs=require('fs'),path=require('path'),assert=require('node:assert/strict');
(async()=>{const {createServer}=await import('vite');const {chromium}=require(process.env.PW || 'playwright');
const root=path.resolve('packages/web'),name='offer-fixture-'+process.pid+'.jsx',entry=path.join(root,name);
const source=`import React from 'react';import {createRoot} from 'react-dom/client';import {MemoryRouter,Routes,Route} from 'react-router-dom';import Offer from '/src/components/clients/StandaloneDeviceOffersModal.tsx';import Demo from '/src/taskTypes/device_demo/DeviceDemoResultModal.tsx';import ContractForm from '/src/pages/contracts/ContractForm.tsx';import ContractDetail from '/src/pages/contracts/ContractDetail.tsx';
const p=new URLSearchParams(location.search),type=p.get('type')||'cash',amount=Number(p.get('amount')||1000000),discountId=p.get('id')==='no'?null:91;
const pre={id:501,deviceModelId:45,offerType:type,quantity:1,totalAmount:amount,firstPaymentAmount:type==='installment'?200000:null,installmentMonths:type==='installment'?6:null,discountPercentage:20,appliedDeviceDiscountId:discountId,closedByEmployeeId:11,sourceCustomerPreOfferId:601};
createRoot(document.getElementById('root')).render(<MemoryRouter initialEntries={[p.get('mode')==='detail'?'/contracts/700':p.get('mode')==='edit'?'/contracts/700/edit':'/contracts/new?visitId=100&visitTaskId=200']} >{p.get('mode')==='pre'?<Offer isOpen client={{id:1,name:'Synthetic',branchId:1}} onClose={()=>{}} onCreated={()=>{}}/>:p.get('mode')==='demo'?<Demo visitId={100} taskId={200} visit={{client_id:1,branch_id:1,status:'in_progress',client_name:'Synthetic'}} task={{id:300,status:'in_progress',sourceOpenTaskId:300,activeVisit:{id:100}}} preOffers={[pre]} onClose={()=>{}} onSaved={()=>{}}/>:p.get('mode')==='detail'?<Routes><Route path='/contracts/:id' element={<ContractDetail/>}/></Routes>:p.get('mode')==='edit'?<Routes><Route path='/contracts/:id/edit' element={<ContractForm/>}/><Route path='*' element={<div>Saved fixture</div>}/></Routes>:<ContractForm/>}</MemoryRouter>);`;
fs.writeFileSync(entry,source,{flag:'wx'});
let vite,browser,page;try{
vite=await createServer({root,configFile:false,envFile:false,cacheDir:path.resolve('../vite-offer-diagnosis'),esbuild:{jsx:'automatic'},resolve:{alias:{'@golden-crm/shared':path.resolve('packages/shared/index.ts')}},server:{host:'127.0.0.1',port:56448,strictPort:true,hmr:false,fs:{allow:[root,path.resolve('packages/shared'),fs.realpathSync('node_modules'),fs.realpathSync('packages/web/node_modules')]}},plugins:[{name:'fixture',configureServer(server){server.middlewares.use((req,res,next)=>{if(req.url.startsWith('/fixture')){res.setHeader('content-type','text/html;charset=utf-8');res.end('<div id="root"></div><script type=module src="/'+name+'"></script>');return}next()})}}]});await vite.listen();
browser=await chromium.launch({channel:'chrome',headless:true});page=await browser.newPage();page.setDefaultTimeout(10000);page.on('pageerror',e=>console.log('PAGE ERROR',e.message));
let mode='pre',kind='cash',amount=1000000,discountId=91,captured=[];
await page.route('**/*',async r=>{const u=new URL(r.request().url());if(u.origin!=='http://127.0.0.1:56448')return r.abort();if(!u.pathname.startsWith('/api/'))return r.continue();
if(r.request().method()!=='GET'){let data;try{data=r.request().postDataJSON()}catch{} captured.push({path:u.pathname,data});return r.fulfill({json:{ok:true,id:700}})}
let json=[];
if(u.pathname==='/api/exchange-rates/current')json={current:{id:1,rate:10000,effectiveFrom:'2026-12-01'},roundingUnit:1,usdLinkEnabled:true};
if(u.pathname==='/api/geo-units')json=[{id:1,name:'Gov',level:1,parentId:null},{id:2,name:'Region',level:2,parentId:1},{id:3,name:'Sub',level:3,parentId:2},{id:4,name:'Leaf',level:4,parentId:3}];
if(u.pathname==='/api/geo-units/4/covering-branches')json=[{id:1,name:'Branch fixture'}];
if(u.pathname==='/api/contracts/700')json={id:700,status:'draft',branchId:1,serviceBranchId:1,contractType:'sale_contract',saleSubtype:'definitive',saleType:'direct',customerId:1,customerName:'Synthetic',deviceModelId:45,deviceModelName:'Fixture Device',installationGeoUnitId:4,warrantyMonths:0,warrantyVisits:0,sourceVisit:'100',sourceVisitId:100,sourceOpenTaskId:300,sourceTaskOfferId:501,saleReferenceNumber:'SYNTH-01',saleSource:'device_demo_task',saleOwnerId:11,closingEmployeeId:11,discountId:91,appliedDeviceDiscountId:91,basePrice:1000000,finalPrice:800000,discount:{id:91,label:'Fixture discount',percentage:20,amount:200000},paymentType:'cash',downPayment:800000,lineItems:[{itemType:'device',description:'Fixture Device',quantity:1,unitPrice:800000}],paymentEntries:[{method:'cash',currency:'SYP',amountValue:800000,amountSyp:800000}],installments:[],client:{id:1,name:'Synthetic',referrers:[]}};
if(u.pathname==='/api/device-models')json=[{id:45,name:'Synthetic device',nameAr:'Fixture Device',basePrice:1000000,brand:'Fixture',warrantyPeriods:[]}];
if(u.pathname==='/api/device-models/45/discounts')json=[{id:91,label:'Fixture discount',percentage:20,isActive:true},{id:92,label:'Other discount',percentage:10,isActive:true}];
if(u.pathname.startsWith('/api/employees'))json=[{id:11,name:'Fixture Closer'}];
if(u.pathname.startsWith('/api/contracts/creation-context/visit/'))json={visitId:100,branchId:1,visitStatus:'completed',saleOwnerId:11,customer:{id:1,name:'Synthetic',mobile:'',referrers:[]},deviceDemoTask:{visitTaskId:200,sourceOpenTaskId:300,status:'completed',finalDecision:'offer_presented'},acceptedOfferCount:1,eligibleOffers:[{id:501,deviceModelId:45,deviceName:'Fixture Device',offerType:kind,quantity:1,totalAmount:amount,basePrice:amount===800000?1000000:null,discountAmount:amount===800000?200000:null,firstPaymentAmount:kind==='installment'?200000:null,installmentMonths:kind==='installment'?6:null,discountPercentage:20,appliedDeviceDiscountId:discountId,closedByEmployeeId:11,saleReferenceNumber:'SYNTH-01',contractId:null}],contractDemoTaskIds:[200]};
return r.fulfill({json})});
const open=async m=>{mode=m;await page.goto('http://127.0.0.1:56448/fixture?mode='+m+'&type='+kind+'&amount='+amount+'&id='+(discountId?'yes':'no'),{waitUntil:'domcontentloaded',timeout:45000})};
const select=async(label,option)=>{await page.getByLabel(label,{exact:true}).click();await page.getByRole('option',{name:option,exact:true}).click()};
const numeric=label=>page.getByText(label,{exact:true}).locator('..').locator('input');
for(const t of ['cash','installment']){kind=t;await open('pre');await select('الجهاز','Fixture Device');await select('نوع العرض',t==='cash'?'كاش':'تقسيط');await select('حسم الجهاز','Fixture discount (20%)');assert.equal(await numeric('قيمة العرض بعد الحسم').inputValue(),'800000'); await select('حسم الجهاز','Other discount (10%)');assert.equal(await numeric('قيمة العرض بعد الحسم').inputValue(),'900000');await select('حسم الجهاز','بدون حسم');assert.equal(await numeric('قيمة العرض بعد الحسم').inputValue(),'1000000');await select('حسم الجهاز','Fixture discount (20%)');await select('موظف التسكير','Fixture Closer');if(t==='installment'){await numeric('الدفعة الأولى').fill('200000');await numeric('عدد الأشهر').fill('6')}
console.log('PRE',t,'amount after selecting discount',await numeric('قيمة العرض بعد الحسم').inputValue());await page.getByText('تثبيت العرض',{exact:true}).click();await page.getByText('حفظ العروض',{exact:true}).click();await page.waitForTimeout(300);assert.equal(captured.at(-1).data.offers[0].totalAmount,800000);assert.equal(captured.at(-1).data.offers[0].appliedDeviceDiscountId,91);console.log('PASS pre-offer',kind)
}
for(const t of ['cash','installment']){
kind=t;amount=800000;discountId=91;
await open('demo');await page.getByText('تقديم عرض',{exact:true}).click();await page.getByText('التالي «',{exact:true}).click();
await page.getByRole('button',{name:'تعديل',exact:true}).first().click();console.log('DEMO editor',kind,await page.getByLabel('نسبة الحسم',{exact:true}).innerText());assert.match(await page.getByLabel('نسبة الحسم',{exact:true}).innerText(),/Fixture discount/);
await select('نسبة الحسم','Other discount (10%)');await select('نسبة الحسم','بدون حسم');await select('نسبة الحسم','Fixture discount (20%)');

await page.getByText('تثبيت العرض',{exact:true}).click();
await page.getByText('التالي «',{exact:true}).click();
await page.getByText('تأكيد وتابع لردود الزبون «',{exact:true}).click();await page.getByRole('button',{name:'✅ تم البيع',exact:true}).click();
await page.getByText('التالي «',{exact:true}).click();
assert.match(await page.locator('body').innerText(),/800,000/);
await page.getByText('حفظ النتيجة ✅',{exact:true}).click();await page.waitForTimeout(300);
assert.equal(captured.at(-1).data.offers[0].total_amount,800000);assert.equal(captured.at(-1).data.offers[0].applied_device_discount_id,91);console.log('PASS accepted offer',kind);
}
for(const t of ['cash','installment']){
  kind=t;for(const id of [null,91]){
    discountId=id;amount=800000;await open('contract');
    await page.waitForTimeout(700);if(await page.getByText('متابعة لإدخال التفاصيل',{exact:true}).isVisible()){await page.getByText('بيع قطعي',{exact:true}).click();await page.getByText('متابعة لإدخال التفاصيل',{exact:true}).click();}
    const summary=page.getByText('الإجمالي النهائي',{exact:true}).locator('..');
    await summary.waitFor();await page.waitForTimeout(500);
    assert.match(await summary.innerText(),/800000/);console.log('CONTRACT',kind,'discountId',id,'total',await summary.innerText(),'table',(await page.locator('table').allTextContents()).slice(0,3));if(kind==='installment'){assert.match(await page.locator('body').innerText(),/الباقي: 600000/);assert.match((await page.locator('table').allTextContents()).join(' '),/المجموع600000/);}
    if(id===91){
      await page.getByPlaceholder('ابحث: المنصور، الكرادة، حي العدل...').fill('Leaf');
      await page.getByRole('button',{name:/Leaf/}).first().click();
      await select('مدة الكفالة','بدون كفالة');
      const save=page.getByRole('button',{name:'حفظ كمسودة',exact:true});
      assert.equal(await save.isEnabled(),true,await save.getAttribute('title'));
      await save.click(); await page.waitForTimeout(300);
      const req=captured.filter(x=>x.path==='/api/contracts').at(-1);
      assert.ok(req,'create submitted');assert.equal(req.data.sourceTaskOfferId,501);assert.equal(req.data.sourceOpenTaskId,300);
      assert.equal(req.data.appliedDeviceDiscountId,91);assert.equal(req.data.basePrice,1000000);assert.equal(req.data.finalPrice,800000);
      assert.equal(req.data.lineItems[0].unitPrice,800000);assert.equal(req.data.paymentType,kind);
      assert.equal(req.data.paymentEntries.reduce((sum,e)=>sum+Number(e.amountSyp),0),kind==='cash'?800000:200000);
      assert.equal(req.data.installments.reduce((sum,e)=>sum+Number(e.amountSyp),0),kind==='cash'?0:600000);
      console.log('PASS linked contract creation request',kind);
    }
  }
}
await open('edit');await page.getByText('الإجمالي النهائي',{exact:true}).waitFor();await page.waitForTimeout(500);
assert.match(await page.getByText('الإجمالي النهائي',{exact:true}).locator('..').innerText(),/800000/);
await select('مدة الكفالة','بدون كفالة');await page.getByText('ملاحظات الفاتورة',{exact:true}).click();await page.getByPlaceholder('ملاحظات اختيارية...').fill('Synthetic edit');
const save=page.getByRole('button',{name:'حفظ كمسودة',exact:true});console.log('SAVE enabled',await save.isEnabled(),await save.getAttribute('title'));await save.click();await page.waitForTimeout(400);
const request=captured.find(x=>x.path==='/api/contracts/700');console.log('PASS linked draft edit request');
assert.equal(request.data.sourceTaskOfferId,501);assert.equal(request.data.sourceOpenTaskId,300);assert.equal(request.data.appliedDeviceDiscountId,91);assert.equal(request.data.finalPrice,800000);assert.equal(request.data.lineItems[0].unitPrice,800000);
await open('detail');const discountLine=page.getByText('الخصم (20%)',{exact:true}).locator('..');await discountLine.waitFor();assert.match(await discountLine.innerText(),/200,?000/);console.log('PASS contract detail discount amount');
}catch(e){console.log('FAIL',e.message);if(page)console.log('BODY',(await page.locator('body').innerText()).slice(0,1800));process.exitCode=1}finally{await browser?.close();await vite?.close();fs.unlinkSync(entry)}})()
