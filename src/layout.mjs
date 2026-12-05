import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const packageRoot = fileURLToPath(new URL('../', import.meta.url));
export const skillRoot = [join(packageRoot, 'skills', 'agent-easy'), packageRoot,
  resolve(packageRoot, '../../skills/工程/agent-easy')].find(root => existsSync(join(root, 'SKILL.md')));
export const linkContractUrl = skillRoot && pathToFileURL(join(skillRoot, 'scripts', 'link-contract.mjs')).href;

export const guardEventFlag = '--event';
export const guardHostFlag = '--host';
export const readRulesFlag = '--read-rules';
export const guardEvents = Object.freeze(['turn', 'pre-tool']);

// The sequence directory travels with the inbox. Locks and unpublished files do not.
export const sequenceDirectory = '.agent-easy-seq';
export const feedbackLockDirectory = '.agent-easy-locks';
export const feedbackTempPrefix = '.agent-easy-tmp-';
