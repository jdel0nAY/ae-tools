// Stand-in for jd_exrc in the tests: `node fake_exrc.js run job.json --frames A-B --json-log --check [--log-file f]`.
// FAKE_EXRC_EXIT = exit code to end with; FAKE_EXRC_HANG = keep running (to test Cancel); FAKE_EXRC_ARGS = file
// that receives the arguments as JSON.
'use strict';
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
if (process.env.FAKE_EXRC_ARGS) fs.writeFileSync(process.env.FAKE_EXRC_ARGS, JSON.stringify(args));
const job = JSON.parse(fs.readFileSync(args[1], 'utf8'));
const [a, b] = args[args.indexOf('--frames') + 1].split('-').map(Number);
const code = Number(process.env.FAKE_EXRC_EXIT || 0);
const say = o => process.stdout.write(JSON.stringify(o) + '\n');
say({ event: 'start', file: job.output, msg: (b - a + 1) + ' frame(s), 0 layer(s), 1 cryptomatte(s)' });
if (process.env.FAKE_EXRC_HANG) { setInterval(() => {}, 1000); return; }
if (code === 3) { say({ event: 'error', msg: 'cannot open ' + job.cryptomattes[0].objects[0].src }); process.exit(3); }
for (let f = a; f <= b; f++) {
  const out = job.output.replace('####', String(f).padStart(4, '0'));
  if (code === 0) { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, 'exr'); }
  say({ event: 'frame', frame: f, file: out, msg: 'ok' });
}
if (code) process.stderr.write('check failed on frame ' + a + '\n');
say({ event: 'done' });
process.exit(code);
