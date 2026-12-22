const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'utils', 'gwork-link.ts'), 'utf8');
const required = [
  'fetchIceCredentials',
  'createRtcAfterReady',
  'sendRtcSignal',
  'flushRemoteRtcSignals',
  'rtcFailure',
  'nativeRtcCreate',
  'nativeRtcSignal',
  'nativeRtcSend',
  'nativeRtcClose',
  "kind === 'rtc'",
  "kind === 'ready'",
];
for (const token of required) {
  if (!source.includes(token)) throw new Error(`missing RTC contract token: ${token}`);
}
if (!source.includes("type: 'rtc'")) throw new Error('RTC envelope is missing');
if (!source.includes('iceServers')) throw new Error('ICE configuration is missing');
console.log(`gwork RTC static contract OK (${required.length} checks)`);
