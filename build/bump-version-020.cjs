const fs = require('fs');
const path = 'manifest.json';
let s = fs.readFileSync(path, 'utf8');
const before = s;
s = s.replace(/"versionName"\s*:\s*"0\.0\.19"/, '"versionName": "0.0.20"');
s = s.replace(/"versionCode"\s*:\s*"19"/, '"versionCode": "20"');
if (s === before) {
  console.log('NO_CHANGE');
  process.exit(2);
}
fs.writeFileSync(path, s, 'utf8');
console.log('BUMPED');
console.log(s.split('\n').slice(4, 7).join('\n'));
