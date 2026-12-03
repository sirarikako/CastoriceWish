import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';

const read = path => JSON.parse(readFileSync(path, 'utf8'));
const [input, output] = process.argv.slice(2).map(read);
const schema = read(new URL('./fixtures/uigf-v4.2.schema.json', import.meta.url));
const validate = new Ajv2020({ strict: false }).compile(schema);
for (const document of [input, output]) assert.ok(validate(document), JSON.stringify(validate.errors));
assert.deepEqual(Object.keys(output).sort(), ['hk4e', 'hkrpg', 'info']);
assert.equal(output.info.export_app, 'CastoriceWish');
assert.equal(output.info.version, 'v4.2');
for (const game of ['hk4e', 'hkrpg']) {
  const expected = input[game].map(account => ({
    ...account, lang: 'zh-cn', list: account.list.map(row => ({ ...row, count: '1' })),
  }));
  assert.deepEqual(output[game], expected);
}
console.log('Validated actual Windows export against UIGF v4.2 and both synthetic source records.');
