import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deviceDiscountPrice } from '@golden-crm/shared';
import { savedContractDiscount } from './deviceOfferPricing.js';

test('device price is calculated from the gross amount once', () => {
  assert.deepEqual(deviceDiscountPrice(1_000_000,20),{basePrice:1_000_000,percentage:20,netPrice:800_000,discountAmount:200_000});
  assert.equal(deviceDiscountPrice(1_000_000,10).netPrice,900_000);
  assert.equal(deviceDiscountPrice(1_000_000,0).netPrice,1_000_000);
  assert.throws(()=>deviceDiscountPrice(1_000_000,101),RangeError);
});

test('saved discount display uses only historical device price, excluding invoice fees', () => {
  const lines=[{itemType:'device',quantity:1,unitPrice:800000},{itemType:'service_fee',quantity:1,unitPrice:100000}];
  assert.deepEqual(savedContractDiscount(1000000,lines,20,true),{amount:200000,percentage:20});
  assert.deepEqual(savedContractDiscount(1000000,lines,10),{amount:200000,percentage:null});
  assert.deepEqual(savedContractDiscount(1000000,lines,10,true),{amount:null,percentage:null});
  assert.deepEqual(savedContractDiscount(1000000,[],20),{amount:null,percentage:null});
});