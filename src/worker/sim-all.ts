import os from 'node:os';
import { startWorker } from './cli.js';

const hubUrl = process.env.HUB_URL || 'http://127.0.0.1:4200';
const token = process.env.WORKER_TOKEN || '';

const stoppers = ['adam', 'bob', 'cami'].map((agentId) =>
  startWorker({
    agentId,
    hubUrl,
    workingDir: `${os.homedir()}/agents/${agentId}`,
    sharedRepoDir: `${os.homedir()}/clients`,
    skillsDir: `${os.homedir()}/skills`,
    cliCommand: 'claude -p "{{prompt}}"',
    runnerMode: 'simulated',
    token,
    machineName: `${agentId}-sim.local`,
  })
);

console.log('Started simulated remote workers for adam, bob, and cami.');

process.on('SIGINT', () => {
  stoppers.forEach((s) => s());
  process.exit(0);
});
