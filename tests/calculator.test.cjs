const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const page = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const script = page.match(/<script>([\s\S]*?)<\/script>/)?.[1];
assert.ok(script, 'The calculator must have an inline script');

// Load the calculator definitions before the browser-only initialization.
const initialization = script.indexOf('miners.forEach(');
assert.notEqual(initialization, -1, 'Calculator initialization marker is missing');
const { economics, solar, odds, summarizeSolarCsv, usedAsicOffer } = vm.runInNewContext(
  script.slice(0, initialization) + '\n({ economics, solar, odds, summarizeSolarCsv, usedAsicOffer });'
);

function calculatorDocument(elements) {
  const purchaseFields = {
    'used-condition': {value: 'unknown'},
    'used-price': {valueAsNumber: NaN, min: '0', max: ''},
    'used-delivery': {valueAsNumber: 0, min: '0', max: ''},
    'used-reserve': {valueAsNumber: 0, min: '0', max: ''},
    'used-new': {value: '', validity: {}},
    'used-results': {},
    'used-evidence-status': {}
  };
  return {
    getElementById: id => elements[id] ?? purchaseFields[id],
    querySelectorAll: () => []
  };
}

const scenario = {
  hash: 120, power: 3000, hp: 40, rate: 0.08, hours: 24, fee: 2, other: 0
};

function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-10, `Expected ${expected}, received ${actual}`);
}

test('electricity, pool fees and fixed costs determine margin and break-even', () => {
  const result = economics({ ...scenario, other: 0.24 });
  near(result.gross, 4.8);
  near(result.net, 4.704);
  near(result.energy, 72);
  near(result.margin, -1.296);
  near(result.breakEven, 0.062);
  near(result.breakEvenHashprice, 6 / 0.1176);
});

test('zero runtime has no energy or revenue and leaves fixed costs', () => {
  const result = economics({ ...scenario, hours: 0, other: 0.24 });
  assert.equal(result.energy, 0);
  assert.equal(result.net, 0);
  assert.equal(result.margin, -0.24);
  assert.equal(result.breakEven, null);
  assert.equal(result.breakEvenHashprice, null);
});

test('solar runtime uses the lower of the export window and energy budget', () => {
  const timeLimited = solar(scenario, 8, 0.08, 1.5);
  near(timeLimited.hours, 1.5);
  near(timeLimited.energy, 4.5);
  near(timeLimited.revenue, 0.294);
  near(timeLimited.exportValue, 0.36);
  near(timeLimited.delta, -0.066);
  near(solar(scenario, 3, 0.08, 1.5).hours, 1);
});

test('solo odds match the reference case of one expected block per day', () => {
  const result = odds(2 ** 32 / 86400, 1, 24, 1);
  near(result.probability, 0.6321205588285577);
  near(result.meanDays, 1);
  near(result.medianDays, 0.6931471805599453);
  near(result.p95Days, 2.995732273553991);
  const inactive = odds(200, 145, 0, 365);
  assert.equal(inactive.probability, 0);
  assert.equal(inactive.meanDays, Infinity);
});

test('solar CSV counts full intervals at or above the miner threshold', () => {
  const csv = ['export_w', 2999, 3000, 4000, ...Array(21).fill(0)].join('\r\n');
  const result = summarizeSolarCsv(csv, 60, 3000);
  near(result.surplus, 9.999);
  near(result.solarwindow, 2);
});

test('solar CSV rejects incomplete days, negative readings and other formats', () => {
  assert.throws(() => summarizeSolarCsv('export_w\n3000', 60, 3000), /24 readings/);
  const csv = ['export_w', -1, ...Array(23).fill(0)].join('\n');
  assert.throws(() => summarizeSolarCsv(csv, 60, 3000), /CSV line 2/);
  assert.throws(() => summarizeSolarCsv('timestamp,export_w\n12:00,3000', 60, 3000), /single column/);
});

test('solar CSV averages export energy and eligible runtime across complete days', () => {
  const csv = ['export_w', 3000, 4000, ...Array(22).fill(0), ...Array(24).fill(1000)].join('\n');
  const result = summarizeSolarCsv(csv, 60, 3000);
  assert.equal(result.days, 2);
  near(result.surplus, 15.5);
  near(result.solarwindow, 1);
  assert.throws(() => summarizeSolarCsv(csv + '\n0', 60, 3000), /complete days/);
  const tooManyDays = ['export_w', ...Array(32 * 24).fill(0)].join('\n');
  assert.throws(() => summarizeSolarCsv(tooManyDays, 60, 3000), /complete days/);
});

test('changing miner power recomputes imported runtime and preserves a manual surplus', async () => {
  const elements = new Proxy({}, {get(target, id) {
    return target[id] ??= {
      value: '', min: '', max: '', validity: {},
      get valueAsNumber() { return this.value === '' ? NaN : Number(this.value); }
    };
  }});
  Object.entries({hash: 84, power: 2478, hp: 40, rate: .08, hours: 24,
    fee: 2, cost: 0, other: 0, target: 12, export: .08,
    difficulty: 145, days: 30, 'solar-interval': 15}).forEach(([id, value]) => {
    elements[id].value = String(value);
  });
  const csv = ['export_w', ...Array(16).fill(2500), ...Array(80).fill(0)].join('\n');
  elements['solar-file'].files = [{size: csv.length, text: async () => csv}];
  const loc = {hash: '', href: 'https://bitgrower.com/'};
  let copiedUrl;
  const calc = vm.runInNewContext(script.slice(0, initialization)
    + '\n({ applySolarCsv, selectMiner, render, restoreScenario, useManualSolar, copyScenario, miners });', {
    document: calculatorDocument(elements), location: loc, URLSearchParams, URL,
    navigator: {clipboard: {writeText: async url => { copiedUrl = url; }}}
  });
  await calc.applySolarCsv();
  assert.equal(Number(elements.surplus.value), 10);
  assert.equal(Number(elements.solarwindow.value), 4);
  const checkIndependentSolar = () => {
    const baseline = elements.solarresults.innerHTML;
    assert.ok(baseline.includes('Modeled daily runtime'));
    for (const id of ['rate', 'hours', 'target']) {
      const previous = elements[id].value;
      elements[id].value = '';
      elements.solarresults.innerHTML = '';
      calc.render();
      assert.equal(elements.solarresults.innerHTML, baseline);
      if (id !== 'target') {
        elements[id].value = '0';
        calc.render();
        assert.equal(elements.solarresults.innerHTML, baseline);
      }
      elements[id].value = previous;
    }
    elements.export.value = '';
    calc.render();
    assert.match(elements.solarresults.textContent, /Enter valid solar values/);
    elements.export.value = '0';
    calc.render();
    assert.match(elements.solarresults.innerHTML, /Foregone export revenue<\/span><strong[^>]*>\$0\.00/);
    elements.export.value = '.08';
    calc.render();
  };
  checkIndependentSolar();
  const s21 = calc.miners.findIndex(m => m[2] === 3500);
  assert.notEqual(s21, -1);
  // CSV eligibility only needs wall power; financial outputs still need valid inputs.
  elements.hp.value = '';
  calc.selectMiner(s21);
  assert.equal(Number(elements.solarwindow.value), 0);
  assert.match(elements['solar-file-status'].textContent, /3,500 W miner/);
  assert.match(elements.solarresults.textContent, /valid miner, hashprice/);
  elements.power.value = '2478';
  calc.render();
  assert.equal(Number(elements.solarwindow.value), 4);
  elements.hp.value = '40';
  calc.render();
  elements.surplus.value = '11';
  calc.useManualSolar('surplus');
  calc.render();
  await calc.copyScenario();
  const csvParams = new URLSearchParams(new URL(copiedUrl).hash.slice(1));
  assert.equal(csvParams.get('surplus'), '11');
  assert.equal(csvParams.get('solarwindow'), '4');
  assert.equal(csvParams.get('solarMode'), 'csv');
  calc.selectMiner(s21);
  assert.equal(Number(elements.solarwindow.value), 0);
  assert.equal(Number(elements.surplus.value), 11);
  assert.match(elements.solarresults.innerHTML, /Modeled daily runtime<\/span><strong[^>]*>0 h/);
  elements.power.value = '2500';
  calc.render();
  assert.equal(Number(elements.solarwindow.value), 4);
  elements.solarwindow.value = '2';
  calc.useManualSolar('solarwindow');
  calc.selectMiner(s21);
  assert.equal(Number(elements.solarwindow.value), 2);
  await calc.copyScenario();
  const manualParams = new URLSearchParams(new URL(copiedUrl).hash.slice(1));
  assert.equal(manualParams.get('solarwindow'), '2');
  assert.equal(manualParams.get('solarMode'), 'manual');

  checkIndependentSolar();
  const params = csvParams;
  for (const id of ['hash','power','hp','rate','hours','fee','cost','other','target',
    'surplus','export','solarwindow','difficulty','days']) {
    elements[id].cloneNode = () => ({
      id, value: '', validity: {valid: true},
      get valueAsNumber() { return this.value === '' ? NaN : Number(this.value); }
    });
  }
  loc.hash = '#' + params.toString();
  calc.restoreScenario();
  calc.render();
  assert.match(elements.solarresults.innerHTML, />4 h</);
  calc.selectMiner(s21);
  assert.match(elements.solarresults.textContent, /saved for different wall power/);
  elements.surplus.value = '12';
  calc.useManualSolar('surplus');
  calc.render();
  assert.match(elements.solarresults.textContent, /saved for different wall power/);
  elements.solarwindow.value = '1';
  calc.useManualSolar('solarwindow');
  calc.render();
  assert.match(elements.solarresults.innerHTML, />1 h</);
  loc.hash = '#' + manualParams.toString();
  calc.restoreScenario();
  elements.power.value = '2500';
  calc.render();
  assert.match(elements.solarresults.innerHTML, />2 h</);
});

test('mathematical break-even shows zero margin and no payback despite floating-point noise', () => {
  const cases = [
    {hash:270, power:3645, hp:36.45, rate:.1125, hours:24, fee:0, cost:1000, other:0, target:24},
    {hash:200, power:3500, hp:30, rate:.07, hours:24, fee:2, cost:1000, other:0, target:24}
  ];
  const elements = new Proxy({}, {get(target, id) {
    return target[id] ??= {
      value: '', min: '', max: '', validity: {},
      get valueAsNumber() { return this.value === '' ? NaN : Number(this.value); }
    };
  }});
  const calculator = vm.runInNewContext(script.slice(0, initialization)
    + '\n({ economics, render });', {
    document: calculatorDocument(elements)
  });
  for (const input of cases) {
    const {net, energy, margin} = calculator.economics(input);
    assert.notEqual(net - energy * input.rate, 0, 'test needs actual binary subtraction residue');
    assert.equal(margin, 0);
    for (const [id, value] of Object.entries(input)) elements[id].value = String(value);
    calculator.render();
    assert.match(elements.results.innerHTML, /Daily operating margin<\/span><strong class="">\$0\.00<\/strong>/);
    assert.match(elements.results.innerHTML, /Simple hardware payback<\/span><strong class="">No positive margin<\/strong>/);
  }
  assert.ok(calculator.economics({...cases[0], hp:36.45 + 1e-10}).margin > 0);
  assert.ok(calculator.economics({...cases[0], hp:36.45 - 1e-10}).margin < 0);
});

test('hardware explorer actions identify each miner and focus its selected preset', () => {
  const actions = [];
  const elements = new Proxy({}, {get(target, id) {
    return target[id] ??= {
      value: '', min: '', max: '', validity: {},
      get valueAsNumber() { return this.value === '' ? NaN : Number(this.value); },
      focus: options => actions.push([id, 'focus', options.preventScroll]),
      scrollIntoView: () => actions.push([id, 'scroll'])
    };
  }});
  Object.entries({hash:200, power:3500, hp:20, rate:.04, hours:24, fee:2, cost:1000, other:0, target:24})
    .forEach(([id, value]) => { elements[id].value = String(value); });
  const calculator = vm.runInNewContext(script.slice(0, initialization)
    + '\n({ render, useMinerFromTable });', {
    document: calculatorDocument(elements)
  });
  calculator.render();
  assert.match(elements.rows.innerHTML, /aria-label="Use Antminer S21 XP in the calculator">Use<\/button>/);
  assert.match(elements.rows.innerHTML, /aria-label="Use Antminer S21 in the calculator">Use<\/button>/);
  calculator.useMinerFromTable({target: {closest: () => null}});
  assert.deepEqual(actions, []);
  calculator.useMinerFromTable({target: {closest: selector => {
    assert.equal(selector, 'button[data-miner]');
    return {dataset: {miner: '2'}};
  }}});
  assert.equal(Number(elements.hash.value), 270);
  assert.equal(Number(elements.power.value), 3645);
  assert.equal(elements.preset.value, '2');
  assert.deepEqual(actions, [['preset', 'focus', true], ['calculator', 'scroll']]);
});

test('unknown hardware cost does not hide unrelated results and shares as blank, not zero', async () => {
  const elements = new Proxy({}, {get(target, id) {
    return target[id] ??= {
      id, value: '', min: id === 'cost' ? '0' : '', max: '', validity: {valid: true},
      set textContent(value) { this.text = value; this.innerHTML = ''; },
      get textContent() { return this.text; },
      get valueAsNumber() { return this.value === '' ? NaN : Number(this.value); },
      cloneNode() {
        return {id, value: '', validity: {valid: true},
          get valueAsNumber() { return this.value === '' ? NaN : Number(this.value); }};
      }
    };
  }});
  Object.entries({hash:200, power:3500, hp:20, rate:.04, hours:24, fee:2, cost:1000, other:0, target:24,
    surplus:10, export:.08, difficulty:145, days:365}).forEach(([id, value]) => { elements[id].value = String(value); });
  let copiedUrl;
  const location = {href: 'https://bitgrower.com/', hash: ''};
  const calc = vm.runInNewContext(script.slice(0, initialization)
    + '\n({ render, copyScenario, restoreScenario });', {
    document: calculatorDocument(elements), URL, URLSearchParams, location,
    navigator: {clipboard: {writeText: async url => { copiedUrl = url; }}}
  });
  calc.render();
  const [hardware, solar, solo] = [elements.rows, elements.solarresults, elements.solores].map(el => el.innerHTML);
  elements.cost.value = '';
  calc.render();
  assert.deepEqual([elements.rows, elements.solarresults, elements.solores].map(el => el.innerHTML), [hardware, solar, solo]);
  assert.match(elements.results.innerHTML, /Max. hardware cost for target<\/span><strong[^>]*>\$409\.08/);
  assert.match(elements.results.innerHTML, /Simple hardware payback<\/span><strong[^>]*>Enter hardware cost/);
  assert.equal((elements.sensitivity.innerHTML.match(/Enter hardware cost/g) ?? []).length, 3);
  await calc.copyScenario();
  const params = new URLSearchParams(new URL(copiedUrl).hash.slice(1));
  assert.equal(params.get('cost'), '');
  elements.cost.value = '250';
  location.hash = '#' + params.toString();
  calc.restoreScenario();
  assert.equal(elements.cost.value, '');
  calc.render();
  assert.match(elements.results.innerHTML, /Enter hardware cost/);
  elements.cost.value = '0';
  calc.render();
  assert.match(elements.results.innerHTML, /Simple hardware payback<\/span><strong[^>]*>0 months/);
  await calc.copyScenario();
  assert.equal(new URLSearchParams(new URL(copiedUrl).hash.slice(1)).get('cost'), '0');
  elements.cost.value = '-1';
  await calc.copyScenario();
  assert.match(elements['scenario-status'].textContent, /Correct invalid/);
  elements.cost.value = '0';
  params.delete('cost');
  location.hash = '#' + params.toString();
  calc.restoreScenario();
  assert.equal(elements.cost.value, '0', 'incomplete links still rejected instead of inventing a value');
  assert.match(elements['scenario-status'].textContent, /incomplete or invalid/);
});

test('hardware presets can recover missing selected hash or power without inventing market margins', () => {
  const elements = new Proxy({}, {get(target, id) {
    return target[id] ??= {
      id, value: '', min: '', max: '', validity: {},
      get valueAsNumber() { return this.value === '' ? NaN : Number(this.value); },
      focus() {}, scrollIntoView() {},
      set textContent(value) { this.text = value; this.innerHTML = ''; },
      get textContent() { return this.text; }
    };
  }});
  Object.entries({hp:20, rate:.04, hours:24, fee:2, cost:1000, other:0, target:24,
    surplus:10, export:.08, difficulty:145, days:365}).forEach(([id, value]) => { elements[id].value = String(value); });
  const calc = vm.runInNewContext(script.slice(0, initialization)
    + '\n({ render, useMinerFromTable, miners });', {
    document: calculatorDocument(elements)
  });
  const rowAction = {target: {closest: () => ({dataset: {miner: '2'}})}};
  for (const [hash, power] of [['', '3500'], ['200', ''], ['', '']]) {
    elements.hash.value = hash;
    elements.power.value = power;
    calc.render();
    assert.match(elements.results.textContent, /Enter valid calculator values/);
    assert.equal((elements.rows.innerHTML.match(/<tr>/g) ?? []).length, calc.miners.length);
    assert.match(elements.rows.innerHTML, /Use Antminer S21 XP in the calculator/);
    calc.useMinerFromTable(rowAction);
    assert.equal(elements.hash.valueAsNumber, 270);
    assert.equal(elements.power.valueAsNumber, 3645);
    assert.match(elements.results.innerHTML, /Daily operating margin/);
  }
  const baselineRows = elements.rows.innerHTML;
  elements.target.min = '1';
  elements.target.max = '120';
  elements['used-price'].value = '100';
  elements['used-delivery'].value = '0';
  elements['used-reserve'].value = '0';
  elements['used-condition'].value = 'working';
  calc.render();
  assert.match(elements['used-results'].innerHTML, /Price assessment/);
  for (const target of ['', '0', '121']) {
    elements.target.value = target;
    calc.render();
    assert.equal(elements.rows.innerHTML, baselineRows, 'target does not affect the comparisons or ranking');
    assert.match(elements.results.textContent, /Enter valid calculator values/);
    assert.match(elements['used-results'].textContent, /Enter a valid asking price, costs and mining scenario/);
  }
  elements.power.value = '';
  elements.rate.value = '';
  calc.render();
  assert.equal(elements.rows.innerHTML, '', 'do not show stale or guessed financial comparisons when rate is also invalid');
});

test('valid same-tab scenario links replace calculator and async CSV/copy state', async () => {
  const events = {};
  const elements = new Proxy({}, {get(target, id) {
    return target[id] ??= {
      id, value: '', min: '', max: '', validity: {valid: true}, events: {},
      get valueAsNumber() { return this.value === '' ? NaN : Number(this.value); },
      addEventListener(name, callback) { this.events[name] = callback; },
      append() {}, select() {}, scrollIntoView() {},
      cloneNode() {
        return {id, value: '', validity: {valid: true},
          get valueAsNumber() { return this.value === '' ? NaN : Number(this.value); }};
      }
    };
  }});
  Object.entries({hash:84, power:2478, hp:40, rate:.08, hours:24, fee:2, cost:1000, other:0, target:24,
    surplus:10, export:.08, difficulty:145, days:365, 'solar-interval':15})
    .forEach(([id, value]) => { elements[id].value = String(value); });
  const location = {href: 'https://bitgrower.com/', hash: ''};
  const csv = ['export_w', ...Array(16).fill(2500), ...Array(80).fill(0)].join('\n');
  elements['solar-file'].files = [{size: csv.length, text: async () => csv}];
  let writeClipboard = async () => { throw new Error('test fallback'); };
  vm.runInNewContext(script, {
    document: {...calculatorDocument(elements), createElement: () => ({}),
      querySelectorAll: selector => selector === ".used-evidence" ? [] : [elements.surplus, elements.power]},
    window: {addEventListener: (name, callback) => { events[name] = callback; }},
    navigator: {clipboard: {writeText: url => writeClipboard(url)}},
    location, URL, URLSearchParams, requestAnimationFrame: callback => callback()
  });
  const changeHash = hash => { location.hash = hash; events.hashchange?.(); };
  await elements['apply-solar-file'].events.click();
  assert.equal(Number(elements.solarwindow.value), 4);
  elements.surplus.value = '12';
  elements.surplus.events.input();
  await elements['copy-scenario'].events.click();
  assert.equal(elements['scenario-fallback'].hidden, false);
  changeHash('#solar');
  assert.equal(elements.surplus.value, '12');
  changeHash('#scenario=1&power=3000');
  assert.equal(elements.surplus.value, '12');
  assert.match(elements['scenario-status'].textContent, /Current values were kept/);

  const params = new URLSearchParams({scenario:'1', section:'solar', solarMode:'manual',
    hash:120, power:3000, hp:40, rate:.08, hours:1.5, fee:2, cost:'', other:0, target:24,
    surplus:8, export:.08, solarwindow:1.5, difficulty:145, days:365});
  changeHash('#' + params.toString());
  assert.equal(elements.surplus.value, '8');
  assert.equal(elements.solarwindow.value, '1.5');
  assert.equal(elements.cost.value, '');
  assert.equal(elements['scenario-fallback'].hidden, true);
  assert.equal(elements['scenario-link'].value, '');
  assert.equal(elements['solar-file'].value, '');
  assert.equal(elements['solar-file-status'].textContent, '');
  elements.power.value = '3500';
  elements.power.events.input();
  assert.match(elements.solarresults.innerHTML, />1\.5 h</, 'manual snapshot must not reuse prior CSV samples');

  let finishFileRead, rejectCopy;
  elements['solar-file'].files = [{size: csv.length, text: () => new Promise(resolve => { finishFileRead = resolve; })}];
  writeClipboard = () => new Promise((_, reject) => { rejectCopy = reject; });
  const inFlightImport = elements['apply-solar-file'].events.click();
  const inFlightCopy = elements['copy-scenario'].events.click();
  params.set('solarMode', 'csv');
  changeHash('#' + params.toString());
  finishFileRead(csv);
  rejectCopy(new Error('late fallback must stay hidden'));
  await Promise.all([inFlightImport, inFlightCopy]);
  assert.equal(elements['apply-solar-file'].disabled, false);
  assert.equal(elements['scenario-fallback'].hidden, true);
  assert.match(elements['scenario-status'].textContent, /Scenario loaded from link/);
  assert.equal(elements.surplus.value, '8');
  assert.equal(elements.solarwindow.value, '1.5');
  elements.power.value = '3500';
  elements.power.events.input();
  assert.match(elements.solarresults.textContent, /saved for different wall power/, 'shared CSV window remains tied to saved watts');
});

test('MicroBT M60S preset uses official nominal specs without renumbering existing models', () => {
  const elements = new Proxy({}, {get(target, id) {
    return target[id] ??= {
      id, value: '', min: '', max: '', validity: {valid: true},
      get valueAsNumber() { return this.value === '' ? NaN : Number(this.value); },
      cloneNode() {
        return {id, value: '', validity: {valid: true},
          get valueAsNumber() { return this.value === '' ? NaN : Number(this.value); }};
      }
    };
  }});
  const settings = {hash:200, power:3500, hp:20, rate:.04, hours:24, fee:2, cost:1000, other:0, target:24,
    surplus:10, export:.08, solarwindow:'', difficulty:145, days:365};
  Object.entries(settings).forEach(([id, value]) => { elements[id].value = String(value); });
  const location = {hash: ''};
  const calc = vm.runInNewContext(script.slice(0, initialization)
    + '\n({ miners, selectMiner, restoreScenario });', {
    document: calculatorDocument(elements), URLSearchParams, location
  });
  assert.equal(calc.miners[0][0], 'Antminer S21');
  assert.match(calc.miners[10][0], /Bitaxe Gamma 601/);
  const m60 = calc.miners.findIndex(model => model[0] === 'MicroBT WhatsMiner M60S 188T');
  assert.equal(m60, 11);
  calc.selectMiner(m60);
  assert.equal(elements.hash.valueAsNumber, 188);
  assert.equal(elements.power.valueAsNumber, 3478);
  const row = elements.rows.innerHTML.split('</tr>').find(row => row.includes('M60S 188T'));
  assert.match(row, /href="https:\/\/shop\.whatsminer\.com\/products\/details\/66"/);
  assert.match(row, /<td>188<\/td><td>3478<\/td><td>18\.5<\/td>/);
  for (const [hash, power, index] of [[188, 3478, 11], [84, 2478, 9]]) {
    location.hash = '#' + new URLSearchParams({...settings, scenario:'1', hash, power}).toString();
    assert.equal(calc.restoreScenario(), true);
    assert.equal(elements.preset.value, String(index));
  }
});


test('used ASIC offers include landed costs and reserve and account for a cheaper new unit', () => {
  const offer = usedAsicOffer(2, 24, 700, 50, 100, 800);
  assert.equal(offer.total, 850);
  assert.equal(offer.ceiling, 650);
  assert.equal(offer.newSavings, -50);
  assert.equal(offer.withinBudget, false);
  assert.equal(usedAsicOffer(2, 24, 700, 50, 100, null).withinBudget, true);
  assert.equal(usedAsicOffer(0, 24, 0, 0, 0, null).withinBudget, false);
  assert.equal(usedAsicOffer(1, 1, 0, 50, 100, null).ceiling, null);
});

test('used ASIC check distinguishes no qualifying price, exact zero and a strict new-price limit', () => {
  const numberField = value => ({value, valueAsNumber: value, min: '0', max: '', validity: {}});
  const fields = {
    'used-price': numberField(0),
    'used-delivery': numberField(365.25),
    'used-new': {value: '', validity: {}},
    'used-results': {}
  };
  const run = vm.runInNewContext(script.slice(0, initialization) + '\nrenderUsedAsic;', {
    document: calculatorDocument(fields)
  });
  const mining = {...scenario, hash: 200, hp: 5, rate: 0, fee: 0, target: 12};
  run(mining, true);
  assert.match(fields['used-results'].innerHTML, /Modeled ceiling for asking price<\/span><strong class="">\$0\.00/);
  assert.match(fields['used-results'].innerHTML, /Within modeled budget/);
  fields['used-delivery'] = numberField(366);
  run(mining, true);
  assert.match(fields['used-results'].innerHTML, /No qualifying price/);
  assert.match(fields['used-results'].innerHTML, /Outside modeled budget/);
  fields['used-delivery'] = numberField(50);
  fields['used-new'] = numberField(50);
  run(mining, true);
  assert.match(fields['used-results'].innerHTML, /No qualifying price/);
  fields['used-new'] = numberField(100);
  fields['used-price'] = numberField(50);
  run(mining, true);
  assert.match(fields['used-results'].innerHTML, /Asking price must be below<\/span><strong class="">\$50\.00/);
  assert.match(fields['used-results'].innerHTML, /Outside modeled budget/);
  fields['used-price'] = numberField(49.99);
  run(mining, true);
  assert.match(fields['used-results'].innerHTML, /Within modeled budget/);
});

test('solo odds depend on mining activity and network inputs, not financial inputs', () => {
  const elements = new Proxy({}, {get(target, id) {
    return target[id] ??= {value: '', min: '', max: '', validity: {},
      get valueAsNumber() { return this.value === '' ? NaN : Number(this.value); }};
  }});
  Object.entries({hash:200, power:3500, hp:20, rate:.04, hours:24, fee:2, cost:1000, other:0,
    target:24, surplus:10, export:.08, difficulty:145, days:365}).forEach(([id, value]) => {
    elements[id].value = String(value);
  });
  const render = vm.runInNewContext(script.slice(0, initialization) + '\nrender;', {
    document: calculatorDocument(elements)
  });
  render();
  const baseline = elements.solores.innerHTML;
  assert.match(baseline, /Chance of ≥1 block/);
  for (const id of ['rate', 'hp']) {
    elements[id].value = '';
    elements.solores.innerHTML = '';
    render();
    assert.match(elements.results.textContent, /Enter valid calculator values/);
    assert.equal(elements.solores.innerHTML, baseline);
    elements[id].value = '0';
    render();
    assert.match(elements.results.innerHTML, /Daily operating margin/);
    assert.equal(elements.solores.innerHTML, baseline);
  }
  for (const id of ['hash', 'hours', 'difficulty', 'days']) {
    const saved = elements[id].value;
    elements[id].value = '';
    render();
    assert.match(elements.solores.textContent, /Enter valid hashrate, operating hours, difficulty and horizon/);
    elements[id].value = saved;
  }
});

test('solar CSV totals qualifying intervals regardless of whether they are consecutive', () => {
  const steady = [...Array(16).fill(3200), ...Array(80).fill(0)];
  const intermittent = [...Array.from({length: 32}, (_, i) => i % 2 ? 0 : 3200), ...Array(64).fill(0)];
  for (const profile of [steady, intermittent]) {
    const {surplus, solarwindow} = summarizeSolarCsv(['export_w', ...profile].join('\n'), 15, 3000);
    near(surplus, 12.8);
    near(solarwindow, 4);
  }
  assert.match(page, /The total is not a guaranteed uninterrupted run/);
});

test('ASIC Explorer accepts pasted whitespace without changing results', () => {
  const elements = {search: {value: ''}, sort: {value: 'profit'}, rows: {}};
  const render = vm.runInNewContext(script.slice(0, initialization) + '\nrenderHardwareComparison;',
    {document: calculatorDocument(elements)});
  const run = value => {
    elements.search.value = value;
    render(scenario);
    return elements.rows.innerHTML;
  };
  assert.equal(run('    '), run(''));
  for (const [pasted, clean, expected] of [[' S21 ', 'S21', 'Antminer S21'], ['  s19j\t pro  ', 'S19j Pro', 'Antminer S19j Pro']]) {
    const rows = run(clean);
    assert.ok(rows.includes(expected));
    assert.equal(run(pasted), rows);
  }
  assert.match(run(' no-such-miner '), /No matching miners/);
});

test('solar CSV uses the interval selected when the import was started', async () => {
  const elements = new Proxy({}, {get(target, id) {
    return target[id] ??= {
      value: '', min: '', max: '', validity: {},
      get valueAsNumber() { return this.value === '' ? NaN : Number(this.value); }
    };
  }});
  Object.entries({hash:84, power:2478, hp:40, rate:.08, hours:24, fee:2, cost:0,
    other:0, target:24, export:.08, difficulty:145, days:365, 'solar-interval':15})
    .forEach(([id, value]) => { elements[id].value = String(value); });
  const csv = ['export_w', ...Array(16).fill(2500), ...Array(80).fill(0)].join('\n');
  let finishRead;
  elements['solar-file'].files = [{size: csv.length, text: () => new Promise(resolve => { finishRead = resolve; })}];
  const apply = vm.runInNewContext(script.slice(0, initialization) + '\napplySolarCsv', {
    document: calculatorDocument(elements)
  });
  const pending = apply();
  elements['solar-interval'].value = '60';
  finishRead(csv);
  await pending;
  assert.equal(Number(elements.solarwindow.value), 4);
  assert.equal(Number(elements.surplus.value), 10);
  assert.match(elements['solar-file-status'].textContent, /1 day of 15-minute intervals/);
  assert.equal(elements['apply-solar-file'].disabled, false);
});

test('editing solar inputs during a pending CSV read preserves the newer manual edits', async () => {
  const elements = new Proxy({}, {get(target, id) {
    return target[id] ??= {
      value: '', min: '', max: '', validity: {},
      get valueAsNumber() { return this.value === '' ? NaN : Number(this.value); }
    };
  }});
  Object.entries({hash:84, power:2478, hp:40, rate:.08, hours:24, fee:2, cost:0,
    other:0, target:24, export:.08, difficulty:145, days:365, surplus:6, solarwindow:3, 'solar-interval':15})
    .forEach(([id, value]) => { elements[id].value = String(value); });
  const csv = ['export_w', ...Array(16).fill(2500), ...Array(80).fill(0)].join('\n');
  let finishRead, rejectRead;
  elements['solar-file'].files = [{size: csv.length, text: () => new Promise((resolve, reject) => {
    finishRead = resolve; rejectRead = reject;
  })}];
  const calc = vm.runInNewContext(script.slice(0, initialization) +
    '\n({ applySolarCsv, useManualSolar, render })', {document: calculatorDocument(elements)});
  const first = calc.applySolarCsv();
  elements.surplus.value = '8';
  calc.useManualSolar('surplus');
  calc.render();
  finishRead(csv);
  await first;
  assert.equal(Number(elements.surplus.value), 8);
  assert.equal(Number(elements.solarwindow.value), 3);
  assert.match(elements['solar-file-status'].textContent, /canceled.*kept/i);
  assert.equal(elements['apply-solar-file'].disabled, false);

  const second = calc.applySolarCsv();
  elements.solarwindow.value = '2';
  calc.useManualSolar('solarwindow');
  calc.render();
  rejectRead(new Error('old read failed'));
  await second;
  assert.equal(Number(elements.solarwindow.value), 2);
  assert.match(elements['solar-file-status'].textContent, /canceled.*kept/i);

  const third = calc.applySolarCsv();
  finishRead(csv);
  await third;
  assert.equal(Number(elements.surplus.value), 10);
  assert.equal(Number(elements.solarwindow.value), 4);
  assert.match(elements['solar-file-status'].textContent, /1 day of 15-minute intervals/);
});

test('replacing the selected file cancels a stale read without changing current solar data', async () => {
  const elements = new Proxy({}, {get(target, id) {
    return target[id] ??= {
      value: '', min: '', max: '', validity: {},
      get valueAsNumber() { return this.value === '' ? NaN : Number(this.value); }
    };
  }});
  Object.entries({hash:84, power:2478, hp:40, rate:.08, hours:24, fee:2, cost:0,
    other:0, target:24, export:.08, difficulty:145, days:365, surplus:6, solarwindow:3, 'solar-interval':15})
    .forEach(([id, value]) => { elements[id].value = String(value); });
  const csv = ['export_w', ...Array(16).fill(2500), ...Array(80).fill(0)].join('\n');
  let finishRead, rejectRead;
  elements['solar-file'].files = [{size: csv.length, text: () => new Promise((resolve, reject) => {
    finishRead = resolve; rejectRead = reject;
  })}];
  const calc = vm.runInNewContext(script.slice(0, initialization) +
    '\n({ applySolarCsv, invalidatePendingSolarRead, render })', {document: calculatorDocument(elements)});
  const first = calc.applySolarCsv();
  const newer = ['export_w', ...Array(8).fill(4000), ...Array(88).fill(0)].join('\n');
  const next = {size: newer.length, text: async () => newer};
  elements['solar-file'].files = [next];
  calc.invalidatePendingSolarRead();
  finishRead(csv);
  await first;
  assert.equal(Number(elements.surplus.value), 6);
  assert.equal(Number(elements.solarwindow.value), 3);
  assert.match(elements['solar-file-status'].textContent, /canceled.*kept/i);
  assert.equal(elements['apply-solar-file'].disabled, false);
  await calc.applySolarCsv();
  assert.equal(Number(elements.surplus.value), 8);
  assert.equal(Number(elements.solarwindow.value), 2);

  elements['solar-file'].files = [{size: csv.length, text: () => new Promise((resolve, reject) => {
    finishRead = resolve; rejectRead = reject;
  })}];
  const pending = calc.applySolarCsv();
  elements['solar-file'].files = [];
  calc.invalidatePendingSolarRead();
  rejectRead(new Error('old read failed'));
  await pending;
  assert.equal(Number(elements.surplus.value), 8);
  assert.equal(Number(elements.solarwindow.value), 2);
  assert.match(elements['solar-file-status'].textContent, /canceled.*kept/i);
  assert.match(page, /solar-file'\)\.addEventListener\('change', invalidatePendingSolarRead\)/);
});
