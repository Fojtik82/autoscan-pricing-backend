import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateSpec, generationYears, isGL450Request, matchesEstimateEngine, matchesGL450 } from './estimate_matching.js';

test('estimate engines accept joined family codes on either side while preserving actual size and family', () => {
  const ad = '461 ccm / 81 kW / Diesel Renault Scénic Intens 1.5DCi KLIMA PŮVOD ČR manuál 81 kw';
  assert.equal(matchesEstimateEngine('1.5 dCi', ad), true);
  assert.equal(matchesEstimateEngine('1,5dCi', 'Renault 1.5 dCi'), true);
  assert.equal(matchesEstimateEngine('1,5dCi', '1.5DCI'), true);
  assert.equal(matchesEstimateEngine('2.0 TDI', 'Škoda 2,0TDI 110 kW'), true);
  for (const other of ['1.6dCi', '1.5TCe', '15dCi', '1.5', '81 kW / Diesel', '11.5dCi', '1.5dCix']) {
    assert.equal(matchesEstimateEngine('1.5dCi', other), false, other);
  }
  assert.equal(matchesEstimateEngine('K9K', 'K9K 636'), true);
  assert.equal(matchesEstimateEngine('K9K', 'K9'), false);
  assert.equal(matchesEstimateEngine('', null), true);
});

test('strict estimates accept equivalent structured drive and gearbox labels', () => {
  assert.equal(estimateSpec('drive', 'Přední', 'Pohon předních kol', 'fwd', 'Scénic'), true);
  assert.equal(estimateSpec('drive', 'Přední', null, 'fwd', null), true);
  assert.equal(estimateSpec('drive', 'Pohon zadních kol', 'Zadní', '', ''), true);
  assert.equal(estimateSpec('drive', '4x4', '4MATIC', 'AWD', 'GL 450'), true);
  assert.equal(estimateSpec('transmission', 'Manuál', 'Manuální', 'manual', ''), true);
  assert.equal(estimateSpec('transmission', 'automat', 'DSG', 'automatic', ''), true);
});

test('strict estimates reject missing, vague or contradictory drive and gearbox', () => {
  for (const [raw, norm, title] of [
    ['', '', 'FWD'], ['4x2', '', ''], ['neznámé', '', ''], ['Přední', 'rwd', ''],
    ['Přední', 'fwd', '4MATIC'], ['Pohon zadních kol', 'fwd', ''], ['4WD', '', ''],
  ]) {
    assert.equal(estimateSpec('drive', 'Přední', raw, norm, title), false);
  }
  assert.equal(estimateSpec('transmission', 'automat', 'poloautomatická', '', ''), false);
  assert.equal(estimateSpec('transmission', 'manuál', '', '', 'Manuální'), false);
  assert.equal(estimateSpec('transmission', 'manuál', 'manual', '', 'DSG'), false);
});

test('only explicit Mercedes-Benz GL 450 requests qualify for gasoline variant matching', () => {
  assert.equal(isGL450Request('Mercedes-Benz', 'GL 450'), true);
  assert.equal(isGL450Request('Mercedes', 'GL450'), true);
  assert.equal(isGL450Request('Mercedes Benz', 'GL 450 4MATIC'), true);
  assert.equal(isGL450Request('Renault', 'GL 450'), false);
  for (const other of ['GL', 'GL 500', 'GL 450 CDI', 'GLK450', 'GLE 450', 'GLS 450']) {
    assert.equal(isGL450Request('Mercedes-Benz', other), false);
  }
});

test('GL 450 requires variant evidence and vetoes conflicting model and fuel evidence', () => {
  for (const fields of [
    ['GL', 'GL450, nové rozvody', 'Mercedes-Benz GL'], ['GL', '450', ''],
    ['GL 450', '', '4matic'], ['Mercedes', '', 'Mercedes-Benz GL, 450 4-Matic'],
  ]) assert.equal(matchesGL450(...fields), true, fields.join('/'));
  for (const fields of [
    ['GL', '250 kW', 'Mercedes GL'], ['GL', '450 kW', 'GL 450 000 Kč'],
    ['GL', '450 CDI', 'Mercedes GL450'], ['GL450', '', 'Mercedes GL450CDI'],
    ['GL450', 'LPG', 'Mercedes GL450'], ['GL 450', 'Nafta', '4MATIC'],
    ['GL', '', 'GLK 450'], ['GLE 450', '', 'GL 450'], ['GL500', '', 'GL 450'],
    ['GL 450', '', 'Mercedes GL 320'], ['GL 450', 'GL 500', ''],
    ['GLS450', '', ''], ['GL', '', 'GL 4500'], ['GL', '', 'GL 450 d'],
  ]) assert.equal(matchesGL450(...fields), false, fields.join('/'));
});

test('generation windows exclude transition years and unrelated models', () => {
  for (const alias of ['Scénic', 'Mégane Scénic', 'Grand Scénic', 'GrandScenic', 'Mégane Grand Scenic']) {
    assert.deepEqual(generationYears('Renault', alias, 2018), [2017, 2021]);
  }
  assert.deepEqual(generationYears('Mercedes-Benz', 'GL450', 2008), [2007, 2011]);
  for (const args of [
    ['Renault', 'Scénic', 2016], ['Renault', 'Grand Scénic', 2022], ['Renault', 'Mégane', 2018],
    ['Renault', 'Scénic III', 2018], ['Mercedes', 'GL 450', 2006], ['Mercedes', 'GL 450', 2012],
    ['Mercedes', 'GL 450 CDI', 2008], ['Mercedes', 'GL 450', null], ['Mercedes', 'GL 500', 2008],
  ]) assert.equal(generationYears(...args), null);
});
