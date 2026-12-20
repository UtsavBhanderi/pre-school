'use strict';

const path = require('path');
const { spawn } = require('child_process');
const dotenv = require('dotenv');

const backendRoot = path.resolve(__dirname, '..');
dotenv.config({ path: path.join(backendRoot, '.env') });

const commands = {
  backup: 'backup-production.sh',
  restore: 'restore-production.sh',
  migrate: 'migrate-storage-to-volume.sh',
};

const action = String(process.argv[2] || '').trim().toLowerCase();
if (!Object.prototype.hasOwnProperty.call(commands, action)) {
  console.error('Choose "backup", "restore" or "migrate".');
  process.exitCode = 2;
} else {
  const scriptPath = path.join(__dirname, commands[action]);
  const child = spawn(process.env.BASH_BIN || 'bash', [scriptPath], {
    cwd: backendRoot,
    env: process.env,
    stdio: 'inherit',
  });

  child.once('error', (error) => {
    console.error('Unable to start the production storage command:', error.message);
    process.exitCode = 1;
  });
  child.once('exit', (code, signal) => {
    if (signal) {
      console.error('Production storage command stopped by signal:', signal);
      process.exitCode = 1;
    } else {
      process.exitCode = Number.isInteger(code) ? code : 1;
    }
  });
}
