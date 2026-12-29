// Prints what an environment gets: node scripts/show-settings.ts production
import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { loadSettings } from '../src/index.ts';

const root = path.join(import.meta.dirname, '..');
const environment = process.argv[2] ?? 'development';
const file = path.join(root, 'deploy', `${environment}.env`);
const deployed = fs.existsSync(file) ? parseEnv(fs.readFileSync(file, 'utf8')) : {};

// Secrets are not in this repository. To see their settings, set them in your shell to any text.
const env = { ...process.env, APP_ENV: environment, ...deployed };
console.log(loadSettings({ dir: path.join(root, 'config'), env }).describe());
