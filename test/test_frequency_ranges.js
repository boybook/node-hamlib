const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { test } = require('node:test');
const { HamLib } = require('../index.js');

// Protocol 0 dump_state. NET rigctl's static caps cannot represent these
// two distinct TX bands. Check both, including the power limit in mW.
const dumpState = [
  '0', '1', '2',
  '150000 60000000 0x1ff -1 -1 0x3 0x0',
  '0 0 0 0 0 0 0',
  '7000000 7200000 0x1ff 1000 100000 0x3 0x0',
  '14000000 14350000 0x1ff 1000 10000 0x3 0x0',
  '0 0 0 0 0 0 0',
  '0x1ff 1', '0 0', // tuning steps
  '0x1ff 2400', '0 0', // filters
  '0', '0', '0', '0', '0', '0', // RIT, XIT, IF shift, announces, preamps, attenuators
  '0', '0', '0', '0', '0', '0', // get/set masks for functions, levels and parameters
].join('\n');

test('NET rigctl returns the RX and TX ranges reported on open', { timeout: 15000 }, async (t) => {
  const server = net.createServer((socket) => {
    createInterface({ input: socket }).on('line', (line) => {
      switch (line.trim()) {
        case '\\chk_vfo': socket.write('0\n'); break;
        case '\\dump_state': socket.write(dumpState + '\n'); break;
        case 'q': socket.end(); break;
        default: socket.write('RPRT -4\n');
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const rig = new HamLib(2, '127.0.0.1:' + server.address().port);
  try {
    await rig.open();
    const { rx, tx } = await rig.getFrequencyRanges();
    assert.deepEqual(rx.map(r => [r.startFreq, r.endFreq]), [[150000, 60000000]]);
    assert.deepEqual(tx.map(r => [r.startFreq, r.endFreq, r.highPower]), [
      [7000000, 7200000, 100000],
      [14000000, 14350000, 10000],
    ]);
  } finally {
    await rig.destroy();
  }
});
