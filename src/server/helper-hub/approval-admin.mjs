// On the M2: opens a registration code for adding Luke's phone as an approval passkey. Prints the code once.
//   node modules/dialogs/relay/approval-admin.mjs code [--file PATH]     (default: $HUB_DATA/approval-code.json, ./data if unset)
// The code works for 10 minutes and registers one passkey. Five wrong tries close it.
import path from 'node:path';
import { openRegistration } from './approval-broker.mjs';

const [cmd, ...rest] = process.argv.slice(2);
if (cmd !== 'code') { console.error('usage: approval-admin.mjs code [--file PATH]'); process.exit(2); }
const i = rest.indexOf('--file');
const file = i >= 0 ? rest[i + 1] : path.join(process.env.HUB_DATA || path.resolve('data'), 'approval-code.json');
console.log(openRegistration(file));
