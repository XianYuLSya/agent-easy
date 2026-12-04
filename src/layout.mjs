import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const packageRoot = fileURLToPath(new URL('../', import.meta.url));
export const skillRoot = [join(packageRoot, 'skills', 'agent-easy'), packageRoot,
  resolve(packageRoot, '../../skills/工程/agent-easy')].find(root => existsSync(join(root, 'SKILL.md')));
export const linkContractUrl = skillRoot && pathToFileURL(join(skillRoot, 'scripts', 'link-contract.mjs')).href;
