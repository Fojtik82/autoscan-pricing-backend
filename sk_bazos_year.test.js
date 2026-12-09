import assert from 'node:assert/strict';
import test from 'node:test';
import { extractSkBazosYear } from './sk_bazos_year.js';
import { parseSkDetail } from './sk_sources.js';

const now = '2026-12-09T09:05:00Z';
const yearFor = (title, description = '', model = '') => extractSkBazosYear({ title, description, model, now });

test('SK Bazoš years use the stated model or production year', () => {
  assert.equal(yearFor('Tesla Model 3', 'R.v. 2020, najazdené 100 000 km.'), '2020');
  assert.equal(yearFor('Peugeot 508', 'Rok výroby: 2019/8. Prvá evidencia: 01/2020.'), '2019');
  assert.equal(yearFor('Hyundai Kona', 'Rok výroby 03/2019, platná STK do 2026.'), '2019');
  assert.equal(yearFor('Ducati Multistrada V4 S MY 2026', 'Záruka do 09/2027.'), '2026');
  assert.equal(yearFor('Jawa 350/354 - r.1959 TP/ŠPZ'), '1959');
  assert.equal(yearFor('Skoda Octavia', 'Rok výroby: 2020. R.v.: 2021.'), null);
});

test('SK Bazoš does not use dates lacking vehicle evidence, prices or numeric model names as years', () => {
  assert.equal(yearFor('Opel Movano', '8.12.2026 - Prodám havarovaný vůz Opel Movano, 3/2023, 184 560 km.'), null);
  assert.equal(yearFor('Renault Master 120 kW', '8.12.2026 - Prodám havarovaný vůz Renault Master, 2/2022, 51 719 km.'), null);
  assert.equal(yearFor('Opel Movano 8.12.2026'), null);
  assert.equal(yearFor('Peugeot 2008', 'Servis v roku 2024, STK do 2027.', '2008'), null);
  assert.equal(yearFor('Peugeot 2008 2019', '', '2008'), '2019');
  assert.equal(yearFor('Opel Movano 2026 EUR'), null);
});

test('SK Bazoš detail parser retains the confirmed first registration and leaves an unknown year empty', () => {
  const url = 'https://auto.bazos.sk/inzerat/123/car.php';
  const page = (title, description) => `<link rel="canonical" href="${url}">
    <a href="https://auto.bazos.sk/ostatni/">Kategória</a>
    <h1 class="nadpisdetail">${title}</h1><div class="popisdetail">${description}</div>
    <table><tr><td>Cena:</td><td><span>15 000 €</span></td></tr></table>`;
  const volvo = parseSkDetail(page('Volvo XC90 B5 AWD', 'Prvá evidencia: 11/2021 Najazdené: 151 400 km'), url, [], now);
  assert.equal(volvo.year, '2021');
  assert.equal(volvo.listing_status, 'priced');
  assert.equal(yearFor('Scania G450', 'Dátum prvej evidencie 20.7.2015, palubný počítač.'), '2015');
  const unknown = parseSkDetail(page('Opel Movano', '8.12.2026 - Predám Opel Movano, 3/2023.'), url, [], now);
  assert.equal(unknown.year, null);
  assert.equal(unknown.listing_status, 'missing_year');
});
